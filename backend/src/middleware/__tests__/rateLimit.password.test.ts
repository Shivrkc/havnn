import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import http from "http";
import app from "../../app";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { rateLimiterStore } from "../rateLimit.middleware";

async function makeRequest(options: http.RequestOptions, body?: any): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        let parsed: any = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch {
          parsed = data;
        }
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          body: parsed,
        });
      });
    });

    req.on("error", reject);

    if (body) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function runTest() {
  console.log("Starting Password Endpoints Rate Limiting Regression Tests...\n");

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as any;
  const port = address.port;

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const originalTrustProxy = app.get("trust proxy");
  const originalFetch = globalThis.fetch;
  app.set("trust proxy", 1);

  (globalThis as any).fetch = async (input: any, init: any) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("api.resend.com")) {
      return new Response(JSON.stringify({ id: "mock-rate-limit-email" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return originalFetch(input, init);
  };

  try {
    await verifyTestDatabaseIdentity(prisma);

    // Clean slate for rate limiter
    rateLimiterStore.reset();

    // 1. Test POST /api/auth/forgot-password Account-Aware Rate Limiting
    console.log("1. Testing account-aware rate limiting for /api/auth/forgot-password (limit = 3)...");
    const testEmail = `rl-victim-${runId}@example.com`;

    for (let i = 1; i <= 3; i++) {
      const res = await makeRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/auth/forgot-password",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": `192.168.1.${i}`, // Different IPs, same account
          },
        },
        { email: `  RL-VICTIM-${runId}@example.com  ` } // Mixed case/spaces to verify normalization in limiter
      );

      assert.strictEqual(
        res.statusCode,
        200,
        `Request ${i} for victim account should succeed with 200`
      );
      assert.strictEqual(
        res.body.success,
        true,
        "Response must preserve generic success message"
      );
    }

    // 4th request for the same account should trigger 429 Too Many Requests
    const resBlockedAccount = await makeRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/forgot-password",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "192.168.1.99",
        },
      },
      { email: testEmail }
    );

    assert.strictEqual(
      resBlockedAccount.statusCode,
      429,
      "4th forgot-password request for same account must return 429"
    );
    assert.match(
      resBlockedAccount.body.message,
      /Too many password reset requests for this account/,
      "Must return account-specific rate limit message"
    );
    assert.ok(resBlockedAccount.headers["retry-after"], "Retry-After header must be present");
    console.log("   ✓ Account-aware rate limiting blocked excess requests across different IPs");

    // 2. Test POST /api/auth/forgot-password IP-based Rate Limiting
    console.log("\n2. Testing IP-based rate limiting for /api/auth/forgot-password (limit = 5)...");
    rateLimiterStore.reset();
    const spammerIp = "203.0.113.50";

    for (let i = 1; i <= 5; i++) {
      const res = await makeRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/auth/forgot-password",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": spammerIp,
          },
        },
        { email: `rl-target-${i}-${runId}@example.com` } // Different accounts, same IP
      );

      assert.strictEqual(
        res.statusCode,
        200,
        `Request ${i} from IP should succeed`
      );
    }

    // 6th request from the same IP should trigger 429
    const resBlockedIp = await makeRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/forgot-password",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": spammerIp,
        },
      },
      { email: `rl-target-6-${runId}@example.com` }
    );

    assert.strictEqual(
      resBlockedIp.statusCode,
      429,
      "6th forgot-password request from same IP must return 429"
    );
    assert.match(
      resBlockedIp.body.message,
      /Too many password reset requests from this IP/,
      "Must return IP rate limit message"
    );
    console.log("   ✓ IP-based rate limiting blocked excess requests from single IP");

    // 3. Test POST /api/auth/reset-password Rate Limiting
    console.log("\n3. Testing rate limiting for /api/auth/reset-password (limit = 10)...");
    rateLimiterStore.reset();
    const bruteForceIp = "203.0.113.60";

    for (let i = 1; i <= 10; i++) {
      const res = await makeRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/auth/reset-password",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": bruteForceIp,
          },
        },
        { token: `invalid-token-${i}`, newPassword: "ValidPassword123!" }
      );

      // Token is invalid, so status is 400, but rate limiter allowed it through (not 429)
      assert.strictEqual(
        res.statusCode,
        400,
        `Request ${i} should be evaluated by controller (returning 400 for bad token)`
      );
    }

    // 11th request from same IP should be blocked with 429
    const resBlockedReset = await makeRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/reset-password",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": bruteForceIp,
        },
      },
      { token: "another-token", newPassword: "ValidPassword123!" }
    );

    assert.strictEqual(
      resBlockedReset.statusCode,
      429,
      "11th reset-password request must return 429"
    );
    assert.match(
      resBlockedReset.body.message,
      /Too many password reset attempts/,
      "Must return reset password rate limit message"
    );
    console.log("   ✓ Reset password rate limiting blocked brute-force attempts with 429");

    // 4. Test PUT /api/auth/change-password Rate Limiting
    // 4. Testing rate limiting for /api/auth/change-password (limit = 5)...
    console.log("\n4. Testing rate limiting for /api/auth/change-password (limit = 5)...");
    rateLimiterStore.reset();
    const changePasswordIp = "203.0.113.70";

    const rlUser = await prisma.user.create({
      data: {
        name: "RateLimit Test User",
        email: `rl-user-${runId}@example.com`,
        password: "$2b$10$fakeHashedPasswordForRateLimitTestOnly1234567890",
        provider: "credentials",
        emailVerified: true,
      },
    });

    try {
      const jwt = await import("../../utils/jwt");
      const mockToken = jwt.generateToken({
        id: rlUser.id,
        email: rlUser.email,
        tokenVersion: rlUser.tokenVersion,
      });

      for (let i = 1; i <= 5; i++) {
        const res = await makeRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/auth/change-password",
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${mockToken}`,
              "X-Forwarded-For": changePasswordIp,
            },
          },
          { currentPassword: "wrong", newPassword: "NewPassword123!" }
        );

        assert.strictEqual(
          res.statusCode,
          400,
          `Attempt ${i} should reach controller (400 for wrong current password)`
        );
      }

      // 6th attempt should return 429
      const resBlockedChange = await makeRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/auth/change-password",
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${mockToken}`,
            "X-Forwarded-For": changePasswordIp,
          },
        },
        { currentPassword: "wrong", newPassword: "NewPassword123!" }
      );

      assert.strictEqual(
        resBlockedChange.statusCode,
        429,
        "6th change-password request must return 429"
      );
      assert.match(
        resBlockedChange.body.message,
        /Too many password change attempts/,
        "Must return change password rate limit message"
      );
      console.log("   ✓ Change password rate limiting blocked excess attempts with 429");
    } finally {
      await prisma.user.deleteMany({ where: { id: rlUser.id } }).catch(() => {});
    }

    console.log("\n5. Testing TRUST_PROXY validation, spoofed X-Forwarded-For & multi-hop proxies...");
    const { resolveTrustProxySetting, validateApiEnvironment } = await import("../../utils/envValidation");
    const { configureTrustProxy } = await import("../../app");

    assert.strictEqual(resolveTrustProxySetting(undefined).value, false);
    assert.strictEqual(resolveTrustProxySetting("false").value, false);
    assert.strictEqual(resolveTrustProxySetting("0").value, false);
    assert.strictEqual(resolveTrustProxySetting("true").value, 1);
    assert.strictEqual(resolveTrustProxySetting("1").value, 1);
    assert.strictEqual(resolveTrustProxySetting("2").value, 2);
    assert.strictEqual(resolveTrustProxySetting("loopback").value, "loopback");
    assert.strictEqual(resolveTrustProxySetting("all").valid, false);
    assert.strictEqual(resolveTrustProxySetting("0").valid, true);
    assert.strictEqual(resolveTrustProxySetting("99").valid, false);

    const invalidProdEnv = validateApiEnvironment({
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://user:pass@localhost:5432/db",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      JWT_SECRET: "a-very-strong-production-jwt-secret-with-high-entropy-64-chars-1234",
      FRONTEND_URL: "https://app.havn.cloud",
      TRUST_PROXY: "all",
    });
    assert.strictEqual(invalidProdEnv.valid, false);
    assert.ok(invalidProdEnv.errors.some((e) => e.includes("TRUST_PROXY")));

    // Verify spoofed X-Forwarded-For is ignored when TRUST_PROXY=1 (single proxy hop like Render)
    configureTrustProxy(app, "1");
    try {
      const ipProbeRes = await makeRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/verify-email",
        method: "GET",
        headers: {
          "X-Forwarded-For": "1.2.3.4, 203.0.113.77",
        },
      });
      // Request reaches handler (400 missing token, not 429) and rate limiter uses rightmost proxy hop
      assert.strictEqual(ipProbeRes.statusCode, 400);
      assert.ok(
        (rateLimiterStore as any).hits.has("verify-email:ip:203.0.113.77"),
        "TRUST_PROXY=1 must extract rightmost Render hop (203.0.113.77), ignoring spoofed 1.2.3.4"
      );
      assert.strictEqual(
        (rateLimiterStore as any).hits.has("verify-email:ip:1.2.3.4"),
        false,
        "Spoofed leftmost X-Forwarded-For IP must not be trusted"
      );

      // With TRUST_PROXY=2 (two trusted proxies), 2nd-from-right is extracted while leftmost spoofed IP is still ignored
      configureTrustProxy(app, "2");
      await makeRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/verify-email",
        method: "GET",
        headers: {
          "X-Forwarded-For": "9.9.9.9, 198.51.100.12, 203.0.113.77",
        },
      });
      assert.ok(
        (rateLimiterStore as any).hits.has("verify-email:ip:198.51.100.12"),
        "TRUST_PROXY=2 must extract 2nd hop from right (198.51.100.12)"
      );
      assert.strictEqual(
        (rateLimiterStore as any).hits.has("verify-email:ip:9.9.9.9"),
        false,
        "Spoofed leftmost IP must remain untrusted under TRUST_PROXY=2"
      );
    } finally {
      configureTrustProxy(app, process.env.TRUST_PROXY);
    }
    console.log("   ✓ TRUST_PROXY validation & spoofed X-Forwarded-For resistance verified");

    console.log("\n6. Testing rate limiting for /api/auth/verify-email (limit = 20)...");
    rateLimiterStore.reset();
    for (let i = 1; i <= 20; i++) {
      const res = await makeRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/verify-email",
        method: "GET",
      });
      assert.strictEqual(res.statusCode, 400, `Attempt ${i} should pass limiter`);
    }
    const verifyBlocked = await makeRequest({
      hostname: "127.0.0.1",
      port,
      path: "/api/auth/verify-email",
      method: "GET",
    });
    assert.strictEqual(verifyBlocked.statusCode, 429);
    console.log("   ✓ /api/auth/verify-email rate limiting blocked 21st request with 429");

    console.log("\n7. Testing rate limiting for OAuth initiation /api/auth/google (limit = 30)...");
    rateLimiterStore.reset();
    const prevGoogleClientId = process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    try {
      for (let i = 1; i <= 30; i++) {
        const res = await makeRequest({
          hostname: "127.0.0.1",
          port,
          path: "/api/auth/google",
          method: "GET",
        });
        assert.strictEqual(res.statusCode, 500, `Attempt ${i} should reach handler (500 unconfigured)`);
      }
      const oauthBlocked = await makeRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/auth/google",
        method: "GET",
      });
      assert.strictEqual(oauthBlocked.statusCode, 429);
    } finally {
      if (prevGoogleClientId !== undefined) process.env.GOOGLE_CLIENT_ID = prevGoogleClientId;
    }
    console.log("   ✓ OAuth initiation rate limiting blocked 31st request with 429");

    console.log("\n8. Testing rate limiting for /api/deployments/:id/restart (limit = 10)...");
    rateLimiterStore.reset();
    const restartUser = await prisma.user.create({
      data: {
        name: "Restart RL User",
        email: `restart-rl-${Date.now()}@example.com`,
        password: "HashedPassword123!",
        provider: "credentials",
        emailVerified: true,
      },
    });
    try {
      const jwt = await import("../../utils/jwt");
      const restartToken = jwt.generateToken({
        id: restartUser.id,
        email: restartUser.email,
        tokenVersion: restartUser.tokenVersion,
      });
      for (let i = 1; i <= 10; i++) {
        const res = await makeRequest({
          hostname: "127.0.0.1",
          port,
          path: "/api/deployments/nonexistent-dep-id/restart",
          method: "POST",
          headers: { Authorization: `Bearer ${restartToken}` },
        });
        assert.strictEqual(res.statusCode, 404, `Attempt ${i} should pass limiter and return 404`);
      }
      const restartBlocked = await makeRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/deployments/nonexistent-dep-id/restart",
        method: "POST",
        headers: { Authorization: `Bearer ${restartToken}` },
      });
      assert.strictEqual(restartBlocked.statusCode, 429);
    } finally {
      await prisma.user.deleteMany({ where: { id: restartUser.id } }).catch(() => {});
    }
    console.log("   ✓ Deployment restart rate limiting blocked 11th request with 429");

    console.log("\n9. Testing production CORS origin rejection...");
    const prevNodeEnv = process.env.NODE_ENV;
    const prevFrontendUrl = process.env.FRONTEND_URL;
    process.env.NODE_ENV = "production";
    process.env.FRONTEND_URL = "https://havn.vercel.app";
    try {
      const badCors = await makeRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/health",
        method: "GET",
        headers: { Origin: "http://localhost:3000" },
      });
      assert.strictEqual(badCors.statusCode, 403);

      const goodCors = await makeRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/health",
        method: "GET",
        headers: { Origin: "https://havn.vercel.app" },
      });
      assert.strictEqual(goodCors.statusCode, 200);
    } finally {
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
      else delete process.env.NODE_ENV;
      if (prevFrontendUrl !== undefined) process.env.FRONTEND_URL = prevFrontendUrl;
      else delete process.env.FRONTEND_URL;
    }
    console.log("   ✓ Production CORS rejected localhost origin (403) and accepted exact FRONTEND_URL (200)");

    console.log("\n==================================================================");
    console.log("  ALL RATE LIMITING, PROXY & CORS SECURITY TESTS PASSED!          ");
    console.log("==================================================================");
  } finally {
    globalThis.fetch = originalFetch;
    app.set("trust proxy", originalTrustProxy);
    rateLimiterStore.reset();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect().catch(() => {});
  }
}

runTest().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
