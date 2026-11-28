import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import axios from "axios";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { register } from "../auth.service";
import {
  getFromEmail,
  getFrontendUrl,
  sendVerificationEmail,
  sendPasswordResetEmail,
} from "../email.service";
import {
  getGithubConnectRedirectUri,
  generateConnectUrl,
  handleCallback,
} from "../github.service";
import { validateApiEnvironment } from "../../utils/envValidation";
import { startApiServer } from "../../server";
import { getHealth, getReadiness, createReadinessHandler } from "../../controllers/health.controller";
import app from "../../app";
import http from "http";

async function runPhaseATests() {
  console.log("==================================================================");
  console.log("  PHASE A: DEPLOYMENT PREP REGRESSION TEST SUITE                  ");
  console.log("==================================================================\n");

  const repoRoot = path.resolve(__dirname, "../../../..");
  const backendRoot = path.resolve(__dirname, "../../..");

  // --------------------------------------------------------------------------
  // 1. Backend Dependency Isolation & Vercel Config Verification
  // --------------------------------------------------------------------------
  console.log("[TEST 1/5] Backend dependency isolation & Vercel SPA rewrite config...");
  {
    const backendPkg = JSON.parse(
      fs.readFileSync(path.join(backendRoot, "package.json"), "utf8")
    );
    assert.ok(
      backendPkg.dependencies?.["@google/genai"],
      "backend/package.json must declare @google/genai in dependencies"
    );
    assert.strictEqual(
      backendPkg.scripts?.postinstall,
      "prisma generate",
      "backend/package.json must run prisma generate on postinstall"
    );
    assert.ok(
      backendPkg.engines?.node,
      "backend/package.json must specify Node engine constraint"
    );
    assert.strictEqual(
      fs.existsSync(path.join(backendRoot, "node_modules/@google/genai")),
      true,
      "@google/genai must be installed directly inside backend/node_modules"
    );

    const vercelConfigPath = path.join(repoRoot, "vercel.json");
    assert.strictEqual(fs.existsSync(vercelConfigPath), true, "vercel.json must exist");
    const vercelConfig = JSON.parse(fs.readFileSync(vercelConfigPath, "utf8"));
    const hasSpaRewrite =
      Array.isArray(vercelConfig.rewrites) &&
      vercelConfig.rewrites.some(
        (r: any) => r.source === "/(.*)" && r.destination === "/index.html"
      );
    assert.strictEqual(hasSpaRewrite, true, "vercel.json must contain /(.*) -> /index.html rewrite");
    console.log("   ✓ Backend dependencies isolated and vercel.json SPA rewrite valid\n");
  }

  // --------------------------------------------------------------------------
  // 2. Resend Safe Lazy Initialization (Does Not Crash Import Without API Key)
  // --------------------------------------------------------------------------
  console.log("[TEST 2/5] Lazy Resend initialization without RESEND_API_KEY at import...");
  {
    const cleanEnv = { ...process.env };
    delete cleanEnv.RESEND_API_KEY;

    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `import("./src/services/email.service.ts").then(() => console.log("IMPORT_OK"))`,
      ],
      {
        cwd: backendRoot,
        env: cleanEnv,
        encoding: "utf8",
      }
    );

    assert.strictEqual(
      child.status,
      0,
      `Importing email.service without RESEND_API_KEY must not crash (stderr: ${child.stderr})`
    );
    assert.ok(
      child.stdout.includes("IMPORT_OK"),
      "Subprocess must import email.service cleanly without RESEND_API_KEY"
    );
    console.log("   ✓ Importing email.service without RESEND_API_KEY does not throw\n");
  }

  // --------------------------------------------------------------------------
  // 3. Resend Production Sender & Normalized FRONTEND_URL Verification
  // --------------------------------------------------------------------------
  console.log("[TEST 3/5] Production sender configuration & normalized FRONTEND_URL...");
  {
    const savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      EMAIL_FROM: process.env.EMAIL_FROM,
      RESEND_FROM_EMAIL: process.env.RESEND_FROM_EMAIL,
      FRONTEND_URL: process.env.FRONTEND_URL,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
    };
    const originalFetch = globalThis.fetch;

    try {
      // Missing RESEND_API_KEY fails gracefully at send time
      delete process.env.RESEND_API_KEY;
      await assert.rejects(
        () => sendVerificationEmail("user@example.com", "tok123"),
        /RESEND_API_KEY environment variable is not configured/
      );

      // Development defaults
      process.env.NODE_ENV = "development";
      delete process.env.EMAIL_FROM;
      delete process.env.RESEND_FROM_EMAIL;
      delete process.env.FRONTEND_URL;
      assert.strictEqual(getFromEmail(), "HAVN <onboarding@resend.dev>");
      assert.strictEqual(getFrontendUrl(), "http://localhost:3000");

      // Production defaults (havn.co.in) + trailing slash stripping
      process.env.NODE_ENV = "production";
      process.env.FRONTEND_URL = "https://havn.co.in///";
      assert.strictEqual(getFromEmail(), "HAVN <noreply@havn.co.in>");
      assert.strictEqual(getFrontendUrl(), "https://havn.co.in");

      // Explicit EMAIL_FROM override
      process.env.EMAIL_FROM = "HAVN <noreply@mail.havn.co.in>";
      assert.strictEqual(getFromEmail(), "HAVN <noreply@mail.havn.co.in>");

      // Verify payload sent to Resend fetch API
      const capturedBodies: any[] = [];
      process.env.RESEND_API_KEY = "re_test_mock_key";
      delete process.env.EMAIL_FROM;
      (globalThis as any).fetch = async (_url: any, init: any) => {
        capturedBodies.push(JSON.parse(init?.body || "{}"));
        return new Response(JSON.stringify({ id: "mock-id" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await sendVerificationEmail("user@example.com", "verify-tok");
      await sendPasswordResetEmail("user@example.com", "reset-tok");

      assert.strictEqual(capturedBodies.length, 2);
      assert.strictEqual(capturedBodies[0].from, "HAVN <noreply@havn.co.in>");
      assert.ok(
        capturedBodies[0].html.includes("https://havn.co.in/verify-email?token=verify-tok"),
        "Verification email link must use normalized FRONTEND_URL without double slash"
      );
      assert.strictEqual(capturedBodies[1].from, "HAVN <noreply@havn.co.in>");
      assert.ok(
        capturedBodies[1].html.includes("https://havn.co.in/reset-password?token=reset-tok"),
        "Reset email link must use normalized FRONTEND_URL without double slash"
      );
      console.log("   ✓ Production sender, FRONTEND_URL normalization, and Resend payloads verified\n");
    } finally {
      globalThis.fetch = originalFetch;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 4. Registration Compensating Rollback When Email Delivery Fails
  // --------------------------------------------------------------------------
  console.log("[TEST 4/5] Registration rolls back unverified user if email send fails...");
  await verifyTestDatabaseIdentity(prisma);
  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  {
    const savedEnv = {
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      FRONTEND_URL: process.env.FRONTEND_URL,
      NODE_ENV: process.env.NODE_ENV,
    };
    const originalFetch = globalThis.fetch;
    const rollbackEmail = `rollback-phaseA-${runId}@example.com`;

    try {
      process.env.RESEND_API_KEY = "re_test_mock_key";
      process.env.FRONTEND_URL = "https://havn.co.in";
      process.env.NODE_ENV = "production";

      (globalThis as any).fetch = async () => {
        return new Response(
          JSON.stringify({ message: "Domain not verified", name: "validation_error" }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        );
      };

      await assert.rejects(
        () =>
          register({
            name: "Rollback Test",
            email: rollbackEmail,
            password: "StrongPassword123!",
          }),
        /Domain not verified/
      );

      const userInDb = await prisma.user.findUnique({ where: { email: rollbackEmail } });
      assert.strictEqual(
        userInDb,
        null,
        "Unverified user must be rolled back when email delivery fails"
      );
      console.log("   ✓ Orphaned user cleaned up when Resend returns error\n");
    } finally {
      await prisma.user.deleteMany({ where: { email: rollbackEmail } }).catch(() => {});
      globalThis.fetch = originalFetch;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 5. GitHub OAuth Connect Callback Separation
  // --------------------------------------------------------------------------
  console.log("[TEST 5/5] GitHub OAuth connect callback separation & token exchange...");
  {
    const savedEnv = {
      GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET,
      GITHUB_CALLBACK_URL: process.env.GITHUB_CALLBACK_URL,
      GITHUB_CONNECT_CLIENT_ID: process.env.GITHUB_CONNECT_CLIENT_ID,
      GITHUB_CONNECT_CLIENT_SECRET: process.env.GITHUB_CONNECT_CLIENT_SECRET,
      GITHUB_CONNECT_CALLBACK_URL: process.env.GITHUB_CONNECT_CALLBACK_URL,
      ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    };
    const originalPost = axios.post;
    const originalGet = axios.get;

    let testUser: any;

    try {
      process.env.GITHUB_CLIENT_ID = "login-client-id";
      process.env.GITHUB_CLIENT_SECRET = "login-client-secret";
      process.env.GITHUB_CALLBACK_URL = "https://api.havn.co.in/api/auth/github/callback";
      delete process.env.GITHUB_CONNECT_CLIENT_ID;
      delete process.env.GITHUB_CONNECT_CLIENT_SECRET;
      delete process.env.GITHUB_CONNECT_CALLBACK_URL;

      if (!process.env.ENCRYPTION_KEY) {
        process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      }

      // Default connect callback remains separate from login callback
      assert.strictEqual(
        getGithubConnectRedirectUri(),
        "http://localhost:5000/api/github/callback"
      );

      // Configured production connect callback & optional separate app credentials
      process.env.GITHUB_CONNECT_CALLBACK_URL = "https://api.havn.co.in/api/github/callback";
      process.env.GITHUB_CONNECT_CLIENT_ID = "connect-client-id";
      process.env.GITHUB_CONNECT_CLIENT_SECRET = "connect-client-secret";

      testUser = await prisma.user.create({
        data: {
          name: "Phase A GitHub User",
          email: `gh-phaseA-${runId}@example.com`,
        },
      });

      const authUrl = await generateConnectUrl(testUser.id);
      const parsedUrl = new URL(authUrl);
      assert.strictEqual(parsedUrl.searchParams.get("client_id"), "connect-client-id");
      assert.strictEqual(
        parsedUrl.searchParams.get("redirect_uri"),
        "https://api.havn.co.in/api/github/callback"
      );
      assert.strictEqual(parsedUrl.searchParams.get("scope"), "repo");

      const state = parsedUrl.searchParams.get("state");
      assert.ok(state, "OAuth state must be present in connect URL");

      let capturedTokenBody: any = null;
      (axios as any).post = async (url: string, body: any) => {
        if (url === "https://github.com/login/oauth/access_token") {
          capturedTokenBody = body;
          return { data: { access_token: "gho_mockAccessToken123456", scope: "repo" } };
        }
        return originalPost(url, body);
      };
      (axios as any).get = async (url: string) => {
        if (url === "https://api.github.com/user") {
          return { data: { id: 888880000 + (Date.now() % 10000), login: "phaseA-gh-user" } };
        }
        return originalGet(url);
      };

      await handleCallback("mock-gh-code", state);

      assert.strictEqual(capturedTokenBody?.client_id, "connect-client-id");
      assert.strictEqual(capturedTokenBody?.client_secret, "connect-client-secret");
      assert.strictEqual(
        capturedTokenBody?.redirect_uri,
        "https://api.havn.co.in/api/github/callback",
        "Token exchange must send exact connect redirect_uri"
      );

      console.log("   ✓ GitHub connect authorize & token exchange redirect_uri separated cleanly\n");
    } finally {
      axios.post = originalPost;
      axios.get = originalGet;
      if (testUser?.id) {
        await prisma.githubAccount.deleteMany({ where: { userId: testUser.id } }).catch(() => {});
        await prisma.githubOauthState.deleteMany({ where: { userId: testUser.id } }).catch(() => {});
        await prisma.user.deleteMany({ where: { id: testUser.id } }).catch(() => {});
      }
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 6. F-05 API Startup Validation, Graceful Shutdown & Global JSON Error Handler
  // --------------------------------------------------------------------------
  console.log("[TEST 6/6] API startup validation, graceful shutdown & global JSON error handler...");
  {
    const invalidProd = validateApiEnvironment({ NODE_ENV: "production" });
    assert.strictEqual(invalidProd.valid, false, "Production env missing required vars must fail");
    assert.ok(invalidProd.errors.length >= 4, "Must report missing DATABASE_URL, ENCRYPTION_KEY, JWT_SECRET, FRONTEND_URL");

    const validProd = validateApiEnvironment({
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://user:pass@localhost:5432/havn",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      JWT_SECRET: "xK9#mP2$vL5!qR8@wZ4^nT7&bY1*cF6%",
      FRONTEND_URL: "https://app.havn.co.in",
    });
    assert.strictEqual(validProd.valid, true, `Valid prod env must pass: ${validProd.errors.join(", ")}`);

    // Verify startApiServer refuses invalid production startup before binding
    await assert.rejects(
      () => startApiServer({ port: 0, env: { NODE_ENV: "production" }, registerSignalHandlers: false }),
      /API startup configuration invalid/
    );

    // Verify idempotent graceful shutdown & global JSON error handler (malformed JSON + CORS)
    const savedNodeEnv = process.env.NODE_ENV;
    const savedFrontendUrl = process.env.FRONTEND_URL;
    try {
      process.env.NODE_ENV = "production";
      process.env.FRONTEND_URL = "https://app.havn.co.in";
      const srv = http.createServer(app);
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const port = (srv.address() as any).port;

      try {
        const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{bad-json",
        });
        assert.strictEqual(badJsonRes.status, 400);
        const badJsonBody = (await badJsonRes.json()) as any;
        assert.strictEqual(badJsonBody.success, false);
        assert.strictEqual(badJsonBody.message, "Malformed JSON request body.");

        const corsRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
          headers: { Origin: "https://evil.example.com" },
        });
        assert.strictEqual(corsRes.status, 403);
        const corsBody = (await corsRes.json()) as any;
        assert.strictEqual(corsBody.success, false);
        assert.match(corsBody.message, /CORS policy violation/);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }

      const apiHandle = await startApiServer({
        port: 0,
        env: { NODE_ENV: "test", ENABLE_DEPLOYMENT_WORKER: "false" },
        registerSignalHandlers: false,
      });
      await Promise.all([apiHandle.shutdown("test-1"), apiHandle.shutdown("test-2")]);
      assert.strictEqual(apiHandle.server.listening, false, "Server must close cleanly on shutdown");
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      if (savedFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = savedFrontendUrl;
    }
    console.log("   ✓ API startup validation, graceful shutdown, and JSON error handler verified\n");
  }

  // --------------------------------------------------------------------------
  // 7. F-09 Liveness (/api/health) & Database Readiness (/api/health/ready)
  // --------------------------------------------------------------------------
  console.log("[TEST 7/7] Liveness & Database Readiness (/api/health/ready)...");
  {
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as any).port;

    const origQueryRaw = prisma.$queryRaw.bind(prisma);
    try {
      // 1. Liveness & readiness healthy against real isolated DB (shared prisma client)
      const liveRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.strictEqual(liveRes.status, 200);
      assert.deepStrictEqual(await liveRes.json(), {
        status: "ok",
        service: "HAVN Backend",
        version: "1.0.0",
      });

      const readyOkRes = await fetch(`http://127.0.0.1:${port}/api/health/ready`);
      assert.strictEqual(readyOkRes.status, 200);
      assert.deepStrictEqual(await readyOkRes.json(), {
        status: "ready",
        database: "connected",
      });

      // 2. When DB fails, liveness stays 200 and readiness returns 503 with zero secret/SQL leakage
      let queryRawCalls = 0;
      (prisma as any).$queryRaw = async () => {
        queryRawCalls++;
        throw new Error("postgresql://user:supersecret@db.internal:5432/neondb connection refused");
      };

      const liveDuringOutage = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.strictEqual(liveDuringOutage.status, 200);

      const readyFailRes = await fetch(`http://127.0.0.1:${port}/api/health/ready`);
      assert.strictEqual(readyFailRes.status, 503);
      const readyFailText = await readyFailRes.text();
      assert.deepStrictEqual(JSON.parse(readyFailText), {
        status: "not_ready",
        database: "unavailable",
      });
      assert.strictEqual(readyFailText.includes("supersecret"), false);
      assert.strictEqual(readyFailText.includes("postgresql://"), false);
      assert.strictEqual(queryRawCalls, 1, "Readiness must use shared prisma.$queryRaw");

      // 3. Timeout returns 503 without unhandled rejection when underlying query settles/rejects late
      const slowHandler = createReadinessHandler({
        timeoutMs: 50,
        checkDatabase: () =>
          new Promise((_, reject) => setTimeout(() => reject(new Error("late db error")), 120)),
      });
      let slowStatus = 0;
      let slowBody: any = null;
      await slowHandler({} as any, {
        status(c: number) {
          slowStatus = c;
          return this;
        },
        json(b: any) {
          slowBody = b;
          return this;
        },
      } as any);
      assert.strictEqual(slowStatus, 503);
      assert.deepStrictEqual(slowBody, { status: "not_ready", database: "unavailable" });
      await new Promise((r) => setTimeout(r, 150)); // allow late rejection to settle cleanly

      // 4. Graceful shutdown does not crash when readiness is requested
      const apiHandle = await startApiServer({
        port: 0,
        env: { NODE_ENV: "test", ENABLE_DEPLOYMENT_WORKER: "false" },
        registerSignalHandlers: false,
      });
      const apiPort = (apiHandle.server.address() as any).port;
      await Promise.all([
        fetch(`http://127.0.0.1:${apiPort}/api/health/ready`).catch(() => null),
        apiHandle.shutdown("readiness-test"),
      ]);
      assert.strictEqual(apiHandle.server.listening, false);
    } finally {
      (prisma as any).$queryRaw = origQueryRaw;
      await new Promise<void>((r) => srv.close(() => r()));
    }
    console.log("   ✓ Liveness, readiness 200/503, bounded timeout, and graceful shutdown verified\n");
  }

  console.log("==================================================================");
  console.log("  ALL PHASE A DEPLOYMENT PREP REGRESSION TESTS PASSED!            ");
  console.log("==================================================================");
}

runPhaseATests()
  .finally(() => prisma.$disconnect().catch(() => {}))
  .catch((err) => {
    console.error("Phase A test failed:", err);
    process.exit(1);
  });
