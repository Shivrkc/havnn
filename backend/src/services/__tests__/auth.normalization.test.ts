import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { register, login, forgotPassword, resetPassword, changePassword, normalizeEmail } from "../auth.service";
import { authenticate } from "../../middleware/auth.middleware";
import { validateJwtSecret } from "../../utils/jwt";
import jwt from "jsonwebtoken";
import { AUTH_MESSAGES } from "../../constants/messages";

async function runTest() {
  console.log("Starting Auth Email Normalization Regression Tests...\n");

  const originalFetch = globalThis.fetch;
  (globalThis as any).fetch = async (input: any, init: any) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("api.resend.com")) {
      return new Response(JSON.stringify({ id: "mock-email-id" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return originalFetch(input, init);
  };

  const baseId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const rawEmailWithMixedCaseAndSpaces = `  User.${baseId}@Example.COM  `;
  const expectedNormalizedEmail = `user.${baseId}@example.com`;
  const rawLoginDifferentCasing = `USER.${baseId}@EXAMPLE.COM`;
  const rawLoginWithSpaces = `   user.${baseId}@example.com   `;
  const password = "Password123!";

  let createdUserId: string | null = null;

  try {
    await verifyTestDatabaseIdentity(prisma);
    // 1. Test normalizeEmail utility function directly
    console.log("1. Testing normalizeEmail utility...");
    assert.strictEqual(
      normalizeEmail("  Test.User@Domain.COM  "),
      "test.user@domain.com",
      "normalizeEmail must trim and lowercase"
    );
    console.log("   ✓ normalizeEmail trims and lowercases correctly");

    // 2. Test registration with mixed-case and surrounding whitespace
    console.log("2. Testing registration with mixed-case and whitespace...");
    const regResult = await register({
      name: "Normalized User",
      email: rawEmailWithMixedCaseAndSpaces,
      password,
    });

    assert.strictEqual(regResult.success, true);
    assert.strictEqual(
      regResult.user.email,
      expectedNormalizedEmail,
      "User email returned from registration must be normalized"
    );

    createdUserId = regResult.user.id;

    // Verify stored email in database
    const userInDb = await prisma.user.findUnique({
      where: { email: expectedNormalizedEmail },
    });
    assert.ok(userInDb, "User must be found by normalized email in database");
    assert.strictEqual(
      userInDb.email,
      expectedNormalizedEmail,
      "User email stored in database must be strictly normalized"
    );
    console.log("   ✓ Registration normalized email and saved properly in DB");

    // 3. Test duplicate registration with different casing and whitespace
    console.log("3. Testing duplicate registration rejection with different casing...");
    await assert.rejects(
      async () => {
        await register({
          name: "Duplicate User",
          email: `   USER.${baseId}@EXAMPLE.COM   `,
          password: "AnotherPassword123!",
        });
      },
      (err: any) => {
        assert.strictEqual(err.message, AUTH_MESSAGES.USER_EXISTS);
        return true;
      },
      "Duplicate registration with different casing/whitespace must be rejected"
    );
    console.log("   ✓ Duplicate registration correctly rejected with USER_EXISTS");

    // 4. Test login before verification throws verification error
    console.log("4. Testing login before email verification...");
    await assert.rejects(
      async () => {
        await login({
          email: rawLoginDifferentCasing,
          password,
        });
      },
      /Please verify your email before logging in/,
      "Unverified user login must be rejected even with different casing"
    );
    console.log("   ✓ Unverified user recognized across casing differences");

    // Verify email manually in database for login tests
    await prisma.user.update({
      where: { id: createdUserId },
      data: { emailVerified: true },
    });

    // 5. Test login with different casing
    console.log("5. Testing login with different casing...");
    const loginResultCase = await login({
      email: rawLoginDifferentCasing,
      password,
    });
    assert.strictEqual(loginResultCase.success, true);
    assert.strictEqual(
      loginResultCase.user.email,
      expectedNormalizedEmail,
      "Logged in user email must be normalized"
    );
    assert.strictEqual(loginResultCase.user.id, createdUserId);
    console.log("   ✓ Login succeeded with different casing");

    // 6. Test login with leading and trailing whitespace
    console.log("6. Testing login with surrounding whitespace...");
    const loginResultSpace = await login({
      email: rawLoginWithSpaces,
      password,
    });
    assert.strictEqual(loginResultSpace.success, true);
    assert.strictEqual(loginResultSpace.user.id, createdUserId);
    console.log("   ✓ Login succeeded with surrounding whitespace");

    // 7. Test login with invalid password preserves invalid credentials error
    console.log("7. Testing login with wrong password...");
    await assert.rejects(
      async () => {
        await login({
          email: rawLoginDifferentCasing,
          password: "WrongPassword!",
        });
      },
      (err: any) => {
        assert.strictEqual(err.message, AUTH_MESSAGES.INVALID_CREDENTIALS);
        return true;
      }
    );
    console.log("   ✓ Invalid credentials error preserved");

    // 8. Test forgot-password with different casing and whitespace
    console.log("8. Testing forgotPassword with casing and whitespace...");
    const forgotResult = await forgotPassword(`   USER.${baseId}@EXAMPLE.COM   `);
    assert.strictEqual(forgotResult.success, true);

    // Verify reset token was generated for the user
    const resetToken = await prisma.passwordResetToken.findFirst({
      where: { userId: createdUserId },
    });
    assert.ok(
      resetToken,
      "Password reset token must be created for user looked up with mixed-case/whitespace email"
    );
    console.log("   ✓ forgotPassword generated reset token for user via normalized lookup");

    // 9. Test changePassword validation, identical-password check, and bcrypt 72-byte behavior
    console.log("9. Testing changePassword edge cases and bcrypt 72-byte safety...");
    await assert.rejects(
      () => changePassword(createdUserId!, "WrongPassword!", "short"),
      /Incorrect current password/,
      "Wrong current password must take precedence over short newPassword"
    );

    await assert.rejects(
      () => changePassword(createdUserId!, password, "short"),
      /at least 8 characters/
    );

    await assert.rejects(
      () => changePassword(createdUserId!, password, "a".repeat(129)),
      /must not exceed 128 characters/
    );

    await assert.rejects(
      () => changePassword(createdUserId!, password, password),
      /cannot be the same as your current password/
    );

    const longPrefix = "A".repeat(72);
    const longPasswordA = `${longPrefix}-first-suffix`;
    const longPasswordB = `${longPrefix}-second-suffix`;
    const changedToLong = await changePassword(createdUserId!, password, longPasswordA);
    assert.strictEqual(changedToLong.success, true);

    // Bcrypt-equivalent >72-byte input must still be rejected as same password
    await assert.rejects(
      () => changePassword(createdUserId!, longPasswordA, longPasswordB),
      /cannot be the same as your current password/
    );

    const changedToFinal = await changePassword(createdUserId!, longPasswordA, "FinalValidPass99!");
    assert.strictEqual(changedToFinal.success, true);
    const loginFinal = await login({ email: expectedNormalizedEmail, password: "FinalValidPass99!" });
    assert.strictEqual(loginFinal.success, true);
    console.log("   ✓ changePassword edge cases and bcrypt 72-byte protection verified");

    // 10. Test F-04: JWT tokenVersion invalidation across changePassword, resetPassword, and legacy tokens
    console.log("10. Testing F-04 JWT session invalidation across password change/reset...");
    const callAuthenticate = async (bearerToken: string) => {
      let status = 200;
      let body: any = null;
      let nextCalled = false;
      const req: any = { headers: { authorization: `Bearer ${bearerToken}` } };
      const res: any = {
        status(code: number) {
          status = code;
          return res;
        },
        json(payload: any) {
          body = payload;
          return res;
        },
      };
      await authenticate(req, res, () => {
        nextCalled = true;
      });
      return { status, body, nextCalled, user: req.user };
    };

    const preChangeToken = loginFinal.token;
    const preDecoded = jwt.decode(preChangeToken) as any;
    assert.strictEqual(typeof preDecoded?.tokenVersion, "number", "Issued JWT must include tokenVersion");
    const preAuth = await callAuthenticate(preChangeToken);
    assert.strictEqual(preAuth.nextCalled, true, "Valid token must authenticate before password change");

    // Failed password change must NOT invalidate existing session
    await assert.rejects(() => changePassword(createdUserId!, "WrongCurrentPass!", "AnotherValidPass1!"));
    const afterFailedAuth = await callAuthenticate(preChangeToken);
    assert.strictEqual(afterFailedAuth.nextCalled, true, "Failed password change must not invalidate existing JWT");

    // Successful password change invalidates old JWT
    await changePassword(createdUserId!, "FinalValidPass99!", "RotatedPass123!");
    const afterChangeOldAuth = await callAuthenticate(preChangeToken);
    assert.strictEqual(afterChangeOldAuth.nextCalled, false);
    assert.strictEqual(afterChangeOldAuth.status, 401, "Old JWT must be rejected after changePassword");

    const postChangeLogin = await login({ email: expectedNormalizedEmail, password: "RotatedPass123!" });
    const postChangeAuth = await callAuthenticate(postChangeLogin.token);
    assert.strictEqual(postChangeAuth.nextCalled, true, "Newly issued JWT must work after changePassword");

    // Successful password reset invalidates postChangeLogin JWT
    const rawResetToken = crypto.randomBytes(32).toString("hex");
    const resetTokenHash = crypto.createHash("sha256").update(rawResetToken).digest("hex");
    await prisma.passwordResetToken.create({
      data: {
        userId: createdUserId!,
        tokenHash: resetTokenHash,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      },
    });
    await resetPassword(rawResetToken, "ResetPass999!");
    const afterResetOldAuth = await callAuthenticate(postChangeLogin.token);
    assert.strictEqual(afterResetOldAuth.nextCalled, false);
    assert.strictEqual(afterResetOldAuth.status, 401, "Old JWT must be rejected after resetPassword");

    const postResetLogin = await login({ email: expectedNormalizedEmail, password: "ResetPass999!" });
    assert.strictEqual((await callAuthenticate(postResetLogin.token)).nextCalled, true);

    // Legacy JWT without tokenVersion claim must be rejected
    const legacyToken = jwt.sign(
      { id: createdUserId!, email: expectedNormalizedEmail },
      process.env.JWT_SECRET!,
      { expiresIn: "1h" }
    );
    const legacyAuth = await callAuthenticate(legacyToken);
    assert.strictEqual(legacyAuth.nextCalled, false);
    assert.strictEqual(legacyAuth.status, 401, "Legacy JWT without tokenVersion must be rejected");
    console.log("   ✓ F-04 JWT session invalidation & legacy token rejection verified");

    // 11. Test F-10: JWT secret strength validation (UTF-8 bytes, placeholders, prod vs dev)
    console.log("11. Testing F-10 JWT secret strength validation...");
    assert.throws(() => validateJwtSecret(undefined, "production"), /FATAL: JWT_SECRET/);
    assert.throws(() => validateJwtSecret("   ", "production"), /FATAL: JWT_SECRET/);
    assert.throws(() => validateJwtSecret("too-short", "production"), /32 UTF-8 bytes/);
    assert.throws(() => validateJwtSecret("a".repeat(32), "production"), /32 UTF-8 bytes/);
    assert.throws(() => validateJwtSecret("your-secret-key-at-least-32-bytes", "production"), /32 UTF-8 bytes/);
    assert.throws(() => validateJwtSecret("havn-isolated-test-jwt-secret-not-for-production", "production"), /32 UTF-8 bytes/);
    assert.throws(() => validateJwtSecret("🚀".repeat(7) + "abc", "production"), /32 UTF-8 bytes/); // 31 UTF-8 bytes
    assert.strictEqual(validateJwtSecret("🚀".repeat(8), "production"), "🚀".repeat(8)); // 32 UTF-8 bytes
    assert.strictEqual(
      validateJwtSecret("xK9#mP2$vL5!qR8@wZ4^nT7&bY1*cF6%", "production"),
      "xK9#mP2$vL5!qR8@wZ4^nT7&bY1*cF6%"
    );
    assert.strictEqual(validateJwtSecret("short", "development"), "short");
    console.log("   ✓ F-10 JWT secret UTF-8 byte & placeholder checks verified");

    console.log("\n==================================================================");
    console.log("  ALL AUTH EMAIL NORMALIZATION TESTS PASSED SUCCESSFULLY!         ");
    console.log("==================================================================");
  } finally {
    try {
      if (createdUserId) {
        await prisma.emailVerificationToken.deleteMany({
          where: { userId: createdUserId },
        });
        await prisma.passwordResetToken.deleteMany({
          where: { userId: createdUserId },
        });
        await prisma.user.deleteMany({
          where: { id: createdUserId },
        });
      }
      await prisma.user.deleteMany({
        where: { email: expectedNormalizedEmail },
      });
    } catch (cleanupErr) {
      console.error("Cleanup error:", cleanupErr);
    }
    globalThis.fetch = originalFetch;
    await prisma.$disconnect().catch(() => {});
  }
}

runTest().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
