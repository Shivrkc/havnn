import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import crypto from "crypto";
import path from "path";

const BACKEND_DIR = path.resolve(process.cwd(), "backend");
const API_BASE = "http://localhost:5001/api";
const RUN_ID = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
const TEST_EMAIL = `e2e-browser-${RUN_ID}@example.com`;
const TEST_PASSWORD = "HavnE2ePass123!";
const REPO_NAME = `octocat/havn-e2e-${RUN_ID}`;

function runBackendTsx(script: string): string {
  return execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
    cwd: BACKEND_DIR,
    env: { ...process.env, NODE_ENV: "test" },
    encoding: "utf8",
  }).trim();
}

test.describe("HAVN Auth, Dashboard & Project E2E (GAP-F)", () => {
  let validToken = "";

  test.beforeAll(async () => {
    const seedScript = `
      require("./src/utils/setupTestEnv");
      const bcrypt = require("bcrypt");
      const prismaMod = require("./src/lib/prisma");
      const { encryptToken } = require("./src/utils/crypto");
      const prisma = prismaMod.default ?? prismaMod;
      (async () => {
        const hash = await bcrypt.hash(${JSON.stringify(TEST_PASSWORD)}, 10);
        const user = await prisma.user.create({
          data: {
            name: "E2E Browser User",
            email: ${JSON.stringify(TEST_EMAIL)},
            password: hash,
            provider: "credentials",
            emailVerified: true,
          },
        });
        await prisma.githubAccount.create({
          data: {
            userId: user.id,
            githubUserId: ${JSON.stringify(`gh-e2e-${RUN_ID}`)},
            githubUsername: ${JSON.stringify(`e2euser-${RUN_ID}`)},
            accessToken: encryptToken(${JSON.stringify(`ghp_e2e_${RUN_ID}`)}),
            scope: "repo",
          },
        });
        console.log(user.id);
        await prisma.$disconnect();
      })();
    `;
    runBackendTsx(seedScript);

    const loginRes = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    const loginData: any = await loginRes.json();
    validToken = loginData.token;
    expect(validToken).toBeTruthy();
  });

  test.afterAll(async () => {
    const cleanupScript = `
      require("./src/utils/setupTestEnv");
      const prismaMod = require("./src/lib/prisma");
      const prisma = prismaMod.default ?? prismaMod;
      (async () => {
        const user = await prisma.user.findUnique({ where: { email: ${JSON.stringify(TEST_EMAIL)} } });
        if (user) {
          const projects = await prisma.project.findMany({ where: { userId: user.id }, select: { id: true } });
          const projectIds = projects.map((p: any) => p.id);
          if (projectIds.length > 0) {
            await prisma.buildLog.deleteMany({ where: { deployment: { projectId: { in: projectIds } } } });
            await prisma.deployment.deleteMany({ where: { projectId: { in: projectIds } } });
            await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
          }
          await prisma.githubAccount.deleteMany({ where: { userId: user.id } });
          await prisma.user.delete({ where: { id: user.id } });
        }
        await prisma.$disconnect();
      })();
    `;
    runBackendTsx(cleanupScript);
  });

  test("1. Protected route without authentication & stale sessionStorage cleanup", async ({ page }) => {
    await page.goto("/login");
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.setItem("token", "invalid.stale.jwt");
    });

    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login$/);

    const tokensAfterReject = await page.evaluate(() => ({
      ls: localStorage.getItem("token"),
      ss: sessionStorage.getItem("token"),
    }));
    expect(tokensAfterReject.ls).toBeNull();
    expect(tokensAfterReject.ss).toBeNull();
  });

  test("2. Invalid login displays error alert and remains on /login", async ({ page }) => {
    await page.goto("/login");
    await page.locator("#login-email").fill(TEST_EMAIL);
    await page.locator("#login-password").fill("WrongPassword999!");
    await page.locator('button[type="submit"]').click();

    const alert = page.locator('[role="alert"]');
    await expect(alert).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
  });

  test("3. Valid login -> Dashboard navigation -> Reload persistence -> Logout", async ({ page }) => {
    await page.goto("/login");
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });

    const loginPromise = page.waitForResponse(
      (res) => res.url().includes("/api/auth/login") && res.request().method() === "POST"
    );
    const mePromise = page.waitForResponse(
      (res) => res.url().includes("/api/auth/me") && res.request().method() === "GET"
    );

    await page.locator("#login-email").fill(TEST_EMAIL);
    await page.locator("#login-password").fill(TEST_PASSWORD);
    await page.locator('button[type="submit"]').click();

    const loginRes = await loginPromise;
    expect(loginRes.status()).toBe(200);
    const meRes = await mePromise;
    expect(meRes.status()).toBe(200);

    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByRole("heading", { name: "Active Projects" })).toBeVisible();

    // Verify token persisted in sessionStorage (rememberMe default=false)
    const storageBeforeReload = await page.evaluate(() => ({
      ls: localStorage.getItem("token"),
      ss: sessionStorage.getItem("token"),
    }));
    expect(storageBeforeReload.ls).toBeNull();
    expect(storageBeforeReload.ss).toBeTruthy();

    // Reload dashboard and confirm session persists
    const meReloadPromise = page.waitForResponse(
      (res) => res.url().includes("/api/auth/me") && res.request().method() === "GET"
    );
    await page.reload();
    const meReloadRes = await meReloadPromise;
    expect(meReloadRes.status()).toBe(200);
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByRole("heading", { name: "Active Projects" })).toBeVisible();

    // Logout via Account Profile -> Sign Out
    await page.getByRole("button", { name: /Account Profile/i }).click();
    await page.getByRole("button", { name: /Sign Out/i }).click();
    await expect(page).toHaveURL(/\/login$/);

    const storageAfterLogout = await page.evaluate(() => ({
      ls: localStorage.getItem("token"),
      ss: sessionStorage.getItem("token"),
    }));
    expect(storageAfterLogout.ls).toBeNull();
    expect(storageAfterLogout.ss).toBeNull();

    // Revisiting /dashboard after logout redirects to /login
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login$/);
  });

  test("4. OAuth callback flow (mocked exchange) -> Dashboard", async ({ page }) => {
    await page.goto("/login");
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.setItem("token", "stale-session-token");
    });

    await page.route("**/api/auth/oauth/exchange", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          token: validToken,
          user: { id: "e2e", name: "E2E Browser User", email: TEST_EMAIL },
        }),
      });
    });

    await page.goto("/oauth/callback?code=mock-e2e-oauth-code");
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByRole("heading", { name: "Active Projects" })).toBeVisible();

    const tokens = await page.evaluate(() => ({
      ls: localStorage.getItem("token"),
      ss: sessionStorage.getItem("token"),
    }));
    expect(tokens.ls).toBe(validToken);
    expect(tokens.ss).toBeNull();
  });

  test("5. Project creation and deployment status display/polling", async ({ page }) => {
    await page.goto("/login");
    await page.evaluate((tok) => {
      localStorage.setItem("token", tok);
      sessionStorage.removeItem("token");
    }, validToken);

    await page.route("**/api/github/repos", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          repositories: [
            {
              id: 777111,
              name: `havn-e2e-${RUN_ID}`,
              fullName: REPO_NAME,
              owner: "octocat",
              url: `https://github.com/${REPO_NAME}`,
              cloneUrl: `https://github.com/${REPO_NAME}.git`,
              defaultBranch: "main",
              private: false,
              description: "E2E test repository",
            },
          ],
        }),
      });
    });

    await page.route("**/api/github/repos/**/branches", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          branches: [{ name: "main", protected: true }],
        }),
      });
    });

    await page.goto("/dashboard");
    await expect(page.getByRole("heading", { name: "Active Projects" })).toBeVisible();

    await page.getByRole("button", { name: /New Project/i }).first().click();
    await expect(page.getByText(REPO_NAME)).toBeVisible();
    await page.getByRole("button", { name: /Select/i }).first().click();

    const createProjPromise = page.waitForResponse(
      (res) => res.url().endsWith("/api/projects") && res.request().method() === "POST"
    );
    const createDepPromise = page.waitForResponse(
      (res) => res.url().includes("/deployments") && res.request().method() === "POST"
    );
    const pollDepPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/projects/") &&
        res.url().includes("/deployments") &&
        res.request().method() === "GET"
    );

    await page.getByRole("button", { name: /Import & Deploy/i }).click();

    const projRes = await createProjPromise;
    expect(projRes.status()).toBe(201);
    const depRes = await createDepPromise;
    expect(depRes.status()).toBe(201);

    // Confirm deployment status polling fires and Queued/QUEUED state renders
    const pollRes = await pollDepPromise;
    expect(pollRes.status()).toBe(200);
    await expect(page.getByText(`havn-e2e-${RUN_ID}`).first()).toBeVisible();
    await expect(page.getByText(/Queued/i).first()).toBeVisible();
  });
});
