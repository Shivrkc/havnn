import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import http from "http";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import axios from "axios";
import app from "../../app";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { generateToken } from "../../utils/jwt";
import { encryptToken } from "../../utils/crypto";
import { deploymentWorker } from "../deployment.worker";
import { setAiClientOverride, resetAiClientOverride } from "../ai.service";
import { aiCacheService } from "../ai-cache.service";
import { aiRateLimiter } from "../../controllers/ai.controller";
import { rateLimiterStore } from "../../middleware/rateLimit.middleware";

async function runApiIntegrationTests() {
  console.log("==================================================================");
  console.log("  PHASE 6.2: REAL EXPRESS HTTP API INTEGRATION TEST SUITE         ");
  console.log("==================================================================\n");

  const savedWorkerFlag = process.env.ENABLE_DEPLOYMENT_WORKER;
  const savedNodeEnv = process.env.NODE_ENV;
  const savedFrontendUrl = process.env.FRONTEND_URL;
  const savedGoogleClientId = process.env.GOOGLE_CLIENT_ID;
  const savedGoogleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const savedGithubClientId = process.env.GITHUB_CLIENT_ID;
  const savedGithubClientSecret = process.env.GITHUB_CLIENT_SECRET;
  const originalAxiosGet = axios.get;
  const originalAxiosPost = axios.post;

  // Ensure API-only mode so no local Docker daemon or background worker runs
  process.env.ENABLE_DEPLOYMENT_WORKER = "false";
  deploymentWorker.stop();
  rateLimiterStore.reset();
  aiRateLimiter.reset();
  aiCacheService.clear();

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(
    path: string,
    options: {
      method?: string;
      token?: string;
      headers?: Record<string, string>;
      rawBody?: string;
      body?: unknown;
      redirect?: "manual" | "follow";
    } = {}
  ) {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    let bodyStr = options.rawBody;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    } else if (options.rawBody !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || "GET",
      headers,
      body: bodyStr,
      redirect: options.redirect || "follow",
    });
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      // keep raw text if non-JSON
    }
    return { status: res.status, headers: res.headers, body: data };
  }

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];

  try {
    await verifyTestDatabaseIdentity(prisma);

    const passwordA = "ApiIntegrationPass123!";
    const passwordHashA = await bcrypt.hash(passwordA, 10);

    const userA = await prisma.user.create({
      data: {
        name: "API Integration User A",
        email: `api-int-a-${runId}@example.com`,
        password: passwordHashA,
        provider: "credentials",
        emailVerified: true,
      },
    });
    createdUserIds.push(userA.id);

    await prisma.githubAccount.create({
      data: {
        userId: userA.id,
        githubUserId: `gh-int-${runId}`,
        githubUsername: `apiint-${runId}`,
        accessToken: encryptToken("ghp_apiIntegrationDummyToken1234567890"),
        scope: "repo",
      },
    });

    const userB = await prisma.user.create({
      data: {
        name: "API Integration User B",
        email: `api-int-b-${runId}@example.com`,
        password: passwordHashA,
        provider: "credentials",
        emailVerified: true,
      },
    });
    createdUserIds.push(userB.id);

    let tokenA = generateToken({
      id: userA.id,
      email: userA.email,
      tokenVersion: userA.tokenVersion,
    });
    const tokenB = generateToken({
      id: userB.id,
      email: userB.email,
      tokenVersion: userB.tokenVersion,
    });

    // ------------------------------------------------------------------------
    // A. PROJECT API HTTP TESTS
    // ------------------------------------------------------------------------
    console.log("[A] Testing Project API HTTP routes, DB persistence & tenant isolation...");

    const unauthCreate = await request("/api/projects", {
      method: "POST",
      body: { name: "Unauth Project" },
    });
    assert.strictEqual(unauthCreate.status, 401);

    const createRes = await request("/api/projects", {
      method: "POST",
      token: tokenA,
      body: {
        name: "  Phase 6.2 HTTP Project  ",
        description: "HTTP integration project",
        repositoryName: "owner/repo-int",
        repositoryUrl: "https://github.com/owner/repo-int",
        branch: "main",
        status: "deleting", // mass-assignment attempt must be stripped
      },
    });
    assert.strictEqual(createRes.status, 201, `Expected 201, got ${createRes.status}: ${JSON.stringify(createRes.body)}`);
    const projectId = createRes.body.project.id as string;
    createdProjectIds.push(projectId);
    assert.strictEqual(createRes.body.project.name, "Phase 6.2 HTTP Project");
    assert.strictEqual(createRes.body.project.status, "idle", "Client-supplied status must be ignored");

    const dbCreated = await prisma.project.findUnique({ where: { id: projectId } });
    assert.strictEqual(dbCreated?.status, "idle");

    const listRes = await request("/api/projects", { token: tokenA });
    assert.strictEqual(listRes.status, 200);
    assert.ok(listRes.body.projects.some((p: any) => p.id === projectId));

    const getARes = await request(`/api/projects/${projectId}`, { token: tokenA });
    assert.strictEqual(getARes.status, 200);
    assert.strictEqual(getARes.body.project.id, projectId);

    const getBRes = await request(`/api/projects/${projectId}`, { token: tokenB });
    assert.strictEqual(getBRes.status, 404, "User B must not retrieve User A project");

    const updateARes = await request(`/api/projects/${projectId}`, {
      method: "PATCH",
      token: tokenA,
      body: { name: "Renamed HTTP Project", status: "deleting" },
    });
    assert.strictEqual(updateARes.status, 200);
    assert.strictEqual(updateARes.body.project.name, "Renamed HTTP Project");
    assert.strictEqual(updateARes.body.project.status, "idle");

    const updateBRes = await request(`/api/projects/${projectId}`, {
      method: "PATCH",
      token: tokenB,
      body: { name: "Hijacked" },
    });
    assert.strictEqual(updateBRes.status, 404, "User B must not update User A project");

    const deleteBRes = await request(`/api/projects/${projectId}`, {
      method: "DELETE",
      token: tokenB,
    });
    assert.strictEqual(deleteBRes.status, 404, "User B must not delete User A project");
    assert.ok(await prisma.project.findUnique({ where: { id: projectId } }), "Project must still exist after User B delete attempt");

    // Create disposable project to test HTTP DELETE end-to-end
    const tempProjRes = await request("/api/projects", {
      method: "POST",
      token: tokenA,
      body: { name: "Disposable Project" },
    });
    assert.strictEqual(tempProjRes.status, 201);
    const tempProjId = tempProjRes.body.project.id as string;
    createdProjectIds.push(tempProjId);

    const deleteARes = await request(`/api/projects/${tempProjId}`, {
      method: "DELETE",
      token: tokenA,
    });
    assert.strictEqual(deleteARes.status, 200);
    assert.strictEqual(await prisma.project.findUnique({ where: { id: tempProjId } }), null);
    console.log("   ✓ Project API HTTP CRUD, status injection defense & IDOR verified\n");

    // ------------------------------------------------------------------------
    // B. AUTHENTICATION & JWT HTTP TESTS
    // ------------------------------------------------------------------------
    console.log("[B] Testing Authentication & JWT tokenVersion HTTP lifecycle...");

    assert.strictEqual((await request("/api/auth/me")).status, 401);
    assert.strictEqual((await request("/api/auth/me", { token: "not-a-jwt" })).status, 401);

    const expiredToken = jwt.sign(
      { id: userA.id, email: userA.email, tokenVersion: userA.tokenVersion },
      process.env.JWT_SECRET!,
      { expiresIn: -10 }
    );
    assert.strictEqual((await request("/api/auth/me", { token: expiredToken })).status, 401);

    const meBefore = await request("/api/auth/me", { token: tokenA });
    assert.strictEqual(meBefore.status, 200);
    assert.strictEqual(meBefore.body.user.id, userA.id);

    const newPasswordA = "ApiIntegrationNewPass456!";
    const changePassRes = await request("/api/auth/change-password", {
      method: "PUT",
      token: tokenA,
      body: { currentPassword: passwordA, newPassword: newPasswordA },
    });
    assert.strictEqual(changePassRes.status, 200);

    // Old token must now be rejected due to tokenVersion increment
    const meWithOldToken = await request("/api/auth/me", { token: tokenA });
    assert.strictEqual(meWithOldToken.status, 401);

    // Login issues fresh token with incremented tokenVersion
    const loginRes = await request("/api/auth/login", {
      method: "POST",
      body: { email: userA.email, password: newPasswordA },
    });
    assert.strictEqual(loginRes.status, 200);
    tokenA = loginRes.body.token;
    assert.strictEqual((await request("/api/auth/me", { token: tokenA })).status, 200);

    // Invalid credentials preserve domain 400 response
    const badLoginRes = await request("/api/auth/login", {
      method: "POST",
      body: { email: userA.email, password: "WrongPassword999!" },
    });
    assert.strictEqual(badLoginRes.status, 400);
    assert.strictEqual(badLoginRes.body.message, "Invalid email or password");

    // Unexpected Prisma/internal errors return sanitized 500 without leaking file paths or schema details
    const origFindUnique = prisma.user.findUnique.bind(prisma.user);
    (prisma.user as any).findUnique = async () => {
      throw new Error("Invalid prisma.user.findUnique() invocation in C:\\secret\\path: column User.tokenVersion does not exist");
    };
    try {
      const dbErrLoginRes = await request("/api/auth/login", {
        method: "POST",
        body: { email: userA.email, password: newPasswordA },
      });
      assert.strictEqual(dbErrLoginRes.status, 500);
      assert.strictEqual(dbErrLoginRes.body.success, false);
      assert.strictEqual(dbErrLoginRes.body.message, "Unable to complete login right now.");
    } finally {
      (prisma.user as any).findUnique = origFindUnique;
    }

    console.log("   ✓ Auth & JWT validation, expiry, error sanitization & tokenVersion invalidation verified\n");

    // ------------------------------------------------------------------------
    // C. DEPLOYMENT API HTTP TESTS
    // ------------------------------------------------------------------------
    console.log("[C] Testing Deployment API HTTP routes, transitions & IDOR...");

    const createDepRes = await request(`/api/projects/${projectId}/deployments`, {
      method: "POST",
      token: tokenA,
      body: {},
    });
    assert.strictEqual(createDepRes.status, 201, `Expected 201, got ${createDepRes.status}: ${JSON.stringify(createDepRes.body)}`);
    const depId = createDepRes.body.deployment.id as string;

    const getDepARes = await request(`/api/deployments/${depId}`, { token: tokenA });
    assert.strictEqual(getDepARes.status, 200);
    assert.strictEqual(getDepARes.body.deployment.status, "QUEUED");

    const logsARes = await request(`/api/deployments/${depId}/logs`, { token: tokenA });
    assert.strictEqual(logsARes.status, 200);
    assert.ok(logsARes.body.logs.length >= 1);

    // Invalid state transition: cannot stop QUEUED deployment
    const stopQueuedRes = await request(`/api/deployments/${depId}/stop`, {
      method: "POST",
      token: tokenA,
    });
    assert.strictEqual(stopQueuedRes.status, 400);

    // Controlled RUNNING state -> HTTP stop -> DB STOPPED + liveDeploymentId cleared
    await prisma.deployment.update({
      where: { id: depId },
      data: { status: "RUNNING" },
    });
    await prisma.project.update({
      where: { id: projectId },
      data: { status: "running", liveDeploymentId: depId },
    });

    const stopRunningRes = await request(`/api/deployments/${depId}/stop`, {
      method: "POST",
      token: tokenA,
    });
    assert.strictEqual(stopRunningRes.status, 200);
    assert.strictEqual((await prisma.deployment.findUnique({ where: { id: depId } }))?.status, "STOPPED");
    assert.strictEqual((await prisma.project.findUnique({ where: { id: projectId } }))?.liveDeploymentId, null);

    // Second stop -> 409 conflict
    assert.strictEqual(
      (await request(`/api/deployments/${depId}/stop`, { method: "POST", token: tokenA })).status,
      409
    );

    // Restart STOPPED deployment -> 202 QUEUED; duplicate restart -> 400
    const restartRes = await request(`/api/deployments/${depId}/restart`, {
      method: "POST",
      token: tokenA,
    });
    assert.strictEqual(restartRes.status, 202);
    assert.strictEqual((await prisma.deployment.findUnique({ where: { id: depId } }))?.status, "QUEUED");
    assert.strictEqual(
      (await request(`/api/deployments/${depId}/restart`, { method: "POST", token: tokenA })).status,
      400
    );

    // User B IDOR checks across deployment routes
    assert.strictEqual((await request(`/api/deployments/${depId}`, { token: tokenB })).status, 404);
    assert.strictEqual((await request(`/api/deployments/${depId}/logs`, { token: tokenB })).status, 404);
    assert.strictEqual((await request(`/api/deployments/${depId}/stop`, { method: "POST", token: tokenB })).status, 404);
    assert.strictEqual((await request(`/api/deployments/${depId}/restart`, { method: "POST", token: tokenB })).status, 404);
    assert.strictEqual((await request(`/api/deployments/${depId}/cancel`, { method: "POST", token: tokenB })).status, 404);

    // Cancel QUEUED deployment cleanly so no QUEUED/RUNNING deployment remains
    const cancelRes = await request(`/api/deployments/${depId}/cancel`, {
      method: "POST",
      token: tokenA,
    });
    assert.strictEqual(cancelRes.status, 200);
    assert.strictEqual((await prisma.deployment.findUnique({ where: { id: depId } }))?.status, "CANCELLED");
    console.log("   ✓ Deployment API HTTP lifecycle, state transitions & IDOR verified\n");

    // ------------------------------------------------------------------------
    // D. AI API HTTP TESTS
    // ------------------------------------------------------------------------
    console.log("[D] Testing AI API HTTP authorization, cache isolation & validation...");
    let aiProviderCalls = 0;
    setAiClientOverride({
      generateContent: async () => {
        aiProviderCalls++;
        return "### Summary\nDeployment cancelled after queue check.";
      },
    });

    const invalidAiRes = await request(`/api/deployments/${depId}/ai/query`, {
      method: "POST",
      token: tokenA,
      body: { mode: "expert", action: "custom", question: "   " },
    });
    assert.strictEqual(invalidAiRes.status, 400);

    const ownerAiMiss = await request(`/api/deployments/${depId}/ai/query`, {
      method: "POST",
      token: tokenA,
      body: { mode: "expert", action: "summary" },
    });
    assert.strictEqual(ownerAiMiss.status, 200);
    assert.strictEqual(ownerAiMiss.body.data.cached, false);
    assert.strictEqual(aiProviderCalls, 1);

    const ownerAiHit = await request(`/api/deployments/${depId}/ai/query`, {
      method: "POST",
      token: tokenA,
      body: { mode: "expert", action: "summary" },
    });
    assert.strictEqual(ownerAiHit.status, 200);
    assert.strictEqual(ownerAiHit.body.data.cached, true);
    assert.strictEqual(aiProviderCalls, 1);

    // User B unauthorized HTTP AI query must not probe cache or consume quota
    const origHas = aiCacheService.has.bind(aiCacheService);
    const origIsAllowed = aiRateLimiter.isAllowed.bind(aiRateLimiter);
    let cacheHasCalls = 0;
    let quotaCallsForB = 0;
    (aiCacheService as any).has = (...args: any[]) => {
      cacheHasCalls++;
      return (origHas as any)(...args);
    };
    (aiRateLimiter as any).isAllowed = (uid: string) => {
      if (uid === userB.id) quotaCallsForB++;
      return origIsAllowed(uid);
    };
    try {
      const unauthAiRes = await request(`/api/deployments/${depId}/ai/query`, {
        method: "POST",
        token: tokenB,
        body: { mode: "expert", action: "summary" },
      });
      assert.strictEqual(unauthAiRes.status, 404);
      assert.strictEqual(unauthAiRes.body.message, "Deployment not found or access denied.");
      assert.strictEqual(cacheHasCalls, 0);
      assert.strictEqual(quotaCallsForB, 0);
    } finally {
      (aiCacheService as any).has = origHas;
      (aiRateLimiter as any).isAllowed = origIsAllowed;
    }
    console.log("   ✓ AI API HTTP ownership, cache isolation & validation verified\n");

    // ------------------------------------------------------------------------
    // E. MIDDLEWARE, ERROR HANDLING, CORS & HEALTH HTTP TESTS
    // ------------------------------------------------------------------------
    console.log("[E] Testing Middleware, JSON error handler, CORS & Health/Readiness...");
    process.env.NODE_ENV = "production";
    process.env.FRONTEND_URL = "https://app.havn.co.in";

    const malformedJson = await request("/api/auth/login", {
      method: "POST",
      rawBody: "{invalid-json",
    });
    assert.strictEqual(malformedJson.status, 400);
    assert.strictEqual(malformedJson.body.success, false);
    assert.strictEqual(malformedJson.body.message, "Malformed JSON request body.");

    const invalidBody = await request("/api/projects", {
      method: "POST",
      token: tokenA,
      body: { name: "x" }, // too short (<2 chars)
    });
    assert.strictEqual(invalidBody.status, 400);
    assert.strictEqual(invalidBody.body.success, false);

    const corsReject = await request("/api/health", {
      headers: { Origin: "https://untrusted.example.com" },
    });
    assert.strictEqual(corsReject.status, 403);
    assert.strictEqual(corsReject.body.success, false);

    const liveRes = await request("/api/health");
    assert.strictEqual(liveRes.status, 200);
    assert.strictEqual(liveRes.body.status, "ok");

    const readyRes = await request("/api/health/ready");
    assert.strictEqual(readyRes.status, 200);
    assert.deepStrictEqual(readyRes.body, { status: "ready", database: "connected" });
    console.log("   ✓ Middleware, JSON error handler, CORS & health/readiness verified\n");

    // ------------------------------------------------------------------------
    // F. GITHUB ROUTES, PROJECT DEPLOYMENTS LIST, RAW LOGS & RUNTIME HTTP TESTS
    // ------------------------------------------------------------------------
    console.log("[F] Testing GitHub routes, deployments list, raw logs & runtime endpoints...");

    const ghStatusConnected = await request("/api/github/status", { token: tokenA });
    assert.strictEqual(ghStatusConnected.status, 200);
    assert.strictEqual(ghStatusConnected.body.connected, true);
    assert.strictEqual(ghStatusConnected.body.github.username, `apiint-${runId}`);

    (axios as any).get = async (url: string) => {
      if (url.startsWith("https://api.github.com/user/repos")) {
        return {
          data: [
            {
              id: 101,
              name: "havn-sample",
              full_name: "octocat/havn-sample",
              owner: { login: "octocat" },
              html_url: "https://github.com/octocat/havn-sample",
              clone_url: "https://github.com/octocat/havn-sample.git",
              default_branch: "main",
              private: false,
              description: "Sample repo",
            },
          ],
          headers: {},
        };
      }
      if (url.includes("/branches")) {
        return {
          data: [
            { name: "main", protected: true },
            { name: "develop", protected: false },
          ],
          headers: {},
        };
      }
      throw new Error(`Unexpected mocked axios.get URL in [F]: ${url}`);
    };

    const ghRepos = await request("/api/github/repos?page=1&per_page=10", { token: tokenA });
    assert.strictEqual(ghRepos.status, 200);
    assert.strictEqual(ghRepos.body.success, true);
    assert.strictEqual(ghRepos.body.repositories[0].fullName, "octocat/havn-sample");

    const ghBranches = await request("/api/github/repos/octocat/havn-sample/branches", {
      token: tokenA,
    });
    assert.strictEqual(ghBranches.status, 200);
    assert.strictEqual(ghBranches.body.success, true);
    assert.strictEqual(ghBranches.body.branches.length, 2);

    // 401 from GitHub API -> requiresReconnect: true
    (axios as any).get = async () => {
      const err: any = new Error("Bad credentials");
      err.response = { status: 401 };
      throw err;
    };
    const ghReposExpired = await request("/api/github/repos?page=1", { token: tokenA });
    assert.strictEqual(ghReposExpired.status, 401);
    assert.strictEqual(ghReposExpired.body.requiresReconnect, true);

    (axios as any).get = originalAxiosGet;

    const ghDisconnect = await request("/api/github/disconnect", {
      method: "DELETE",
      token: tokenA,
    });
    assert.strictEqual(ghDisconnect.status, 200);
    assert.strictEqual(ghDisconnect.body.success, true);

    const ghStatusAfter = await request("/api/github/status", { token: tokenA });
    assert.strictEqual(ghStatusAfter.status, 200);
    assert.strictEqual(ghStatusAfter.body.connected, false);

    // Project deployments list, raw logs & runtime routes (+ IDOR check for userB)
    const projFRes = await request("/api/projects", {
      method: "POST",
      token: tokenA,
      body: {
        name: `api-int-logs-${runId}`,
        repoUrl: "https://github.com/octocat/havn-sample",
        branch: "main",
        rootDirectory: ".",
      },
    });
    assert.strictEqual(projFRes.status, 201);
    const projFId = projFRes.body.project.id as string;
    createdProjectIds.push(projFId);

    const depF = await prisma.deployment.create({
      data: {
        projectId: projFId,
        repositoryName: "octocat/havn-sample",
        repositoryUrl: "https://github.com/octocat/havn-sample",
        branch: "main",
        status: "FAILED",
        commitSha: "abc123def",
      },
    });
    await prisma.buildLog.createMany({
      data: [
        { deploymentId: depF.id, sequence: 1, line: "Step 1: Cloning repo" },
        { deploymentId: depF.id, sequence: 2, line: "Step 2: Build failed" },
      ],
    });

    const listDepsA = await request(`/api/projects/${projFId}/deployments`, { token: tokenA });
    assert.strictEqual(listDepsA.status, 200);
    assert.ok(Array.isArray(listDepsA.body.deployments) && listDepsA.body.deployments.length >= 1);

    const listDepsB = await request(`/api/projects/${projFId}/deployments`, { token: tokenB });
    assert.strictEqual(listDepsB.status, 404);

    const rawLogsA = await request(`/api/deployments/${depF.id}/logs/raw`, { token: tokenA });
    assert.strictEqual(rawLogsA.status, 200);
    assert.ok(String(rawLogsA.body).includes("Step 1: Cloning repo"));

    const rawLogsB = await request(`/api/deployments/${depF.id}/logs/raw`, { token: tokenB });
    assert.strictEqual(rawLogsB.status, 404);

    const runtimeA = await request(`/api/deployments/${depF.id}/runtime`, { token: tokenA });
    assert.strictEqual(runtimeA.status, 200);
    assert.strictEqual(runtimeA.body.workerAvailable, false);
    assert.strictEqual(runtimeA.body.deployment.status, "FAILED");
    assert.strictEqual(runtimeA.body.deployment.containerRunning, false);

    const runtimeB = await request(`/api/deployments/${depF.id}/runtime`, { token: tokenB });
    assert.strictEqual(runtimeB.status, 404);

    const runtimeLogsA = await request(`/api/deployments/${depF.id}/runtime-logs`, { token: tokenA });
    assert.strictEqual(runtimeLogsA.status, 200);
    assert.strictEqual(runtimeLogsA.body.workerAvailable, false);
    assert.deepStrictEqual(runtimeLogsA.body.logs, []);

    const runtimeLogsB = await request(`/api/deployments/${depF.id}/runtime-logs`, { token: tokenB });
    assert.strictEqual(runtimeLogsB.status, 404);

    console.log("   ✓ GitHub routes, deployments list, raw logs & runtime isolation verified\n");

    // ------------------------------------------------------------------------
    // G. FULL HTTP OAUTH FLOWS (GOOGLE & GITHUB) + NEGATIVE STATE/CODE CASES
    // ------------------------------------------------------------------------
    console.log("[G] Testing full HTTP OAuth initiation, callback, exchange & negative cases...");
    process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-google-client-secret";
    process.env.GITHUB_CLIENT_ID = "test-github-client-id";
    process.env.GITHUB_CLIENT_SECRET = "test-github-client-secret";
    process.env.FRONTEND_URL = "http://localhost:3000";

    const googleEmail = `oauth-google-${runId}@example.com`;
    const githubEmail = `oauth-github-${runId}@example.com`;

    (axios as any).post = async (url: string) => {
      if (url === "https://oauth2.googleapis.com/token") {
        return { data: { access_token: "mock-google-access-token" } };
      }
      if (url === "https://github.com/login/oauth/access_token") {
        return { data: { access_token: "mock-github-access-token" } };
      }
      throw new Error(`Unexpected mocked axios.post URL in [G]: ${url}`);
    };

    (axios as any).get = async (url: string) => {
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") {
        return {
          data: {
            sub: `google-sub-${runId}`,
            email: googleEmail,
            name: "OAuth Google User",
            picture: null,
            email_verified: true,
          },
        };
      }
      if (url === "https://api.github.com/user") {
        return {
          data: {
            id: 998877,
            login: `gh-oauth-${runId}`,
            name: "OAuth GitHub User",
            avatar_url: null,
            email: githubEmail,
          },
        };
      }
      if (url === "https://api.github.com/user/emails") {
        return { data: [{ email: githubEmail, primary: true, verified: true }] };
      }
      throw new Error(`Unexpected mocked axios.get URL in [G]: ${url}`);
    };

    // 1. Google OAuth flow
    const googleInit = await request("/api/auth/google", { redirect: "manual" });
    assert.strictEqual(googleInit.status, 302);
    const googleRedirect = new URL(googleInit.headers.get("location")!);
    const googleState = googleRedirect.searchParams.get("state");
    assert.ok(googleState, "Google OAuth redirect must include state");

    const googleCb = await request(
      `/api/auth/google/callback?code=mock-google-code&state=${encodeURIComponent(googleState!)}`,
      { redirect: "manual" }
    );
    assert.strictEqual(googleCb.status, 302);
    const googleCbLoc = new URL(googleCb.headers.get("location")!);
    assert.strictEqual(googleCbLoc.pathname, "/oauth/callback");
    const googleExchangeCode = googleCbLoc.searchParams.get("code");
    assert.ok(googleExchangeCode, "Google callback redirect must include one-time exchange code");

    const googleExchange = await request("/api/auth/oauth/exchange", {
      method: "POST",
      body: { code: googleExchangeCode },
    });
    assert.strictEqual(googleExchange.status, 200);
    assert.strictEqual(googleExchange.body.success, true);
    assert.ok(googleExchange.body.token);
    assert.strictEqual(googleExchange.body.user.email, googleEmail);
    createdUserIds.push(googleExchange.body.user.id);

    const googleMe = await request("/api/auth/me", { token: googleExchange.body.token });
    assert.strictEqual(googleMe.status, 200);
    assert.strictEqual(googleMe.body.user.email, googleEmail);

    // Reused one-time exchange code must be rejected
    const reusedExchange = await request("/api/auth/oauth/exchange", {
      method: "POST",
      body: { code: googleExchangeCode },
    });
    assert.strictEqual(reusedExchange.status, 400);

    // Reused Google state must fail safely
    const reusedStateCb = await request(
      `/api/auth/google/callback?code=mock-google-code&state=${encodeURIComponent(googleState!)}`,
      { redirect: "manual" }
    );
    assert.strictEqual(reusedStateCb.status, 302);
    assert.ok(reusedStateCb.headers.get("location")!.includes("error=invalid_oauth_state"));

    // 2. GitHub OAuth flow
    const githubInit = await request("/api/auth/github", { redirect: "manual" });
    assert.strictEqual(githubInit.status, 302);
    const githubRedirect = new URL(githubInit.headers.get("location")!);
    const githubState = githubRedirect.searchParams.get("state");
    assert.ok(githubState, "GitHub OAuth redirect must include state");

    const githubCb = await request(
      `/api/auth/github/callback?code=mock-github-code&state=${encodeURIComponent(githubState!)}`,
      { redirect: "manual" }
    );
    assert.strictEqual(githubCb.status, 302);
    const githubCbLoc = new URL(githubCb.headers.get("location")!);
    const githubExchangeCode = githubCbLoc.searchParams.get("code");
    assert.ok(githubExchangeCode, "GitHub callback redirect must include one-time exchange code");

    const githubExchange = await request("/api/auth/oauth/exchange", {
      method: "POST",
      body: { code: githubExchangeCode },
    });
    assert.strictEqual(githubExchange.status, 200);
    assert.strictEqual(githubExchange.body.user.email, githubEmail);
    createdUserIds.push(githubExchange.body.user.id);

    const githubMe = await request("/api/auth/me", { token: githubExchange.body.token });
    assert.strictEqual(githubMe.status, 200);
    assert.strictEqual(githubMe.body.user.email, githubEmail);

    // 3. Negative OAuth cases: invalid state & malformed/missing exchange code
    const badStateCb = await request(
      "/api/auth/google/callback?code=mock-google-code&state=nonexistent-state",
      { redirect: "manual" }
    );
    assert.strictEqual(badStateCb.status, 302);
    assert.ok(badStateCb.headers.get("location")!.includes("error=invalid_oauth_state"));

    const emptyCodeExchange = await request("/api/auth/oauth/exchange", {
      method: "POST",
      body: { code: "   " },
    });
    assert.strictEqual(emptyCodeExchange.status, 400);

    const unknownCodeExchange = await request("/api/auth/oauth/exchange", {
      method: "POST",
      body: { code: "nonexistent-code" },
    });
    assert.strictEqual(unknownCodeExchange.status, 400);

    console.log("   ✓ Full HTTP OAuth flows & negative state/code cases verified\n");

    console.log("==================================================================");
    console.log("  ALL PHASE 6.2 + GAP D HTTP INTEGRATION TESTS PASSED!            ");
    console.log("==================================================================");
  } finally {
    (axios as any).get = originalAxiosGet;
    (axios as any).post = originalAxiosPost;
    resetAiClientOverride();
    aiCacheService.clear();
    aiRateLimiter.reset();
    rateLimiterStore.reset();
    deploymentWorker.stop();

    if (savedWorkerFlag === undefined) delete process.env.ENABLE_DEPLOYMENT_WORKER;
    else process.env.ENABLE_DEPLOYMENT_WORKER = savedWorkerFlag;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = savedFrontendUrl;
    if (savedGoogleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = savedGoogleClientId;
    if (savedGoogleClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = savedGoogleClientSecret;
    if (savedGithubClientId === undefined) delete process.env.GITHUB_CLIENT_ID;
    else process.env.GITHUB_CLIENT_ID = savedGithubClientId;
    if (savedGithubClientSecret === undefined) delete process.env.GITHUB_CLIENT_SECRET;
    else process.env.GITHUB_CLIENT_SECRET = savedGithubClientSecret;

    await new Promise<void>((resolve) => server.close(() => resolve()));

    try {
      if (createdProjectIds.length > 0) {
        await prisma.buildLog.deleteMany({ where: { deployment: { projectId: { in: createdProjectIds } } } });
        await prisma.deployment.deleteMany({ where: { projectId: { in: createdProjectIds } } });
        await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
      }
      if (createdUserIds.length > 0) {
        await prisma.githubAccount.deleteMany({ where: { userId: { in: createdUserIds } } });
        await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      }
    } catch (cleanupErr) {
      console.warn("Cleanup warning:", cleanupErr);
    }

    await prisma.$disconnect().catch(() => {});
  }
}

runApiIntegrationTests().catch((err) => {
  console.error("❌ Phase 6.2 API integration test failed:", err);
  process.exit(1);
});
