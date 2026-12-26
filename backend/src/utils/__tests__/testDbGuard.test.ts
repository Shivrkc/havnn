import assert from "assert";
import {
  resetTestDbGuardStateForUnitTests,
  validateTestDatabaseConfig,
  verifyTestDatabaseIdentity,
} from "../testDbGuard";

async function runGuardTests() {
  console.log("Starting Test Database Isolation Guard Unit Tests (offline, no Neon DB calls)...\n");

  const safeTestNeonUrl =
    "postgresql://testuser:testpass@ep-isolated-test-999999.us-east-2.aws.neon.tech/neondb?sslmode=require&connection_limit=5";
  const prodNeonDirectUrl =
    "postgresql://produser:prodpass@ep-shiny-breeze-111111.us-east-2.aws.neon.tech/neondb?sslmode=require&connection_limit=5";
  const prodNeonPoolerUrl =
    "postgresql://produser:prodpass@ep-shiny-breeze-111111-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&connection_limit=5";

  // 1. Missing TEST_DATABASE_URL fails closed and never falls back to DATABASE_URL
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl: undefined,
        ambientDatabaseUrl: prodNeonDirectUrl,
        backendEnvExists: true,
        backendEnvDatabaseUrl: prodNeonDirectUrl,
      }),
    /TEST_DATABASE_URL is missing or empty/
  );

  // 2. Placeholder values rejected
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl:
          "postgresql://USER:PASSWORD@ep-YOUR-NEON-TEST-BRANCH-ID.us-east-2.aws.neon.tech/neondb?sslmode=require",
        backendEnvExists: true,
        backendEnvDatabaseUrl: prodNeonDirectUrl,
      }),
    /placeholder values/
  );

  // 3. Matching backend/.env DATABASE_URL rejected
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl: prodNeonDirectUrl,
        backendEnvExists: true,
        backendEnvDatabaseUrl: prodNeonDirectUrl,
      }),
    /same host\/Neon endpoint/
  );

  // 4. Same Neon branch via -pooler vs direct rejected
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl: prodNeonPoolerUrl,
        backendEnvExists: true,
        backendEnvDatabaseUrl: prodNeonDirectUrl,
      }),
    /same host\/Neon endpoint/
  );

  // 5. Same ambient process.env.DATABASE_URL rejected
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl: prodNeonDirectUrl,
        ambientDatabaseUrl: prodNeonPoolerUrl,
      }),
    /same host\/Neon endpoint/
  );

  // 6. Production host/db/branch names rejected
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl:
          "postgresql://u:p@ep-prod-cluster-222222.us-east-2.aws.neon.tech/neondb?sslmode=require",
        backendEnvExists: true,
        backendEnvDatabaseUrl: prodNeonDirectUrl,
      }),
    /resembles a production target/
  );

  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl: safeTestNeonUrl,
        backendEnvExists: true,
        backendEnvDatabaseUrl: prodNeonDirectUrl,
        testDbBranch: "main",
      }),
    /Refusing TEST_DB_BRANCH/
  );

  // 7. Remote Neon URL without sslmode=require rejected
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl:
          "postgresql://testuser:testpass@ep-isolated-test-999999.us-east-2.aws.neon.tech/neondb",
        backendEnvExists: true,
        backendEnvDatabaseUrl: prodNeonDirectUrl,
      }),
    /must include sslmode=require/
  );

  // 8. Fails closed when Neon branch separation cannot be established
  assert.throws(
    () =>
      validateTestDatabaseConfig({
        testDatabaseUrl: safeTestNeonUrl,
        backendEnvExists: false,
      }),
    /Cannot establish isolated test branch identity/
  );

  // 9. Distinct isolated Neon test branch succeeds
  const valid = validateTestDatabaseConfig({
    testDatabaseUrl: safeTestNeonUrl,
    backendEnvExists: true,
    backendEnvDatabaseUrl: prodNeonDirectUrl,
    testDbBranch: "test",
  });
  assert.strictEqual(valid.databaseName, "neondb");
  assert.strictEqual(valid.isNeon, true);
  assert.strictEqual(valid.neonEndpointId, "ep-isolated-test-999999");

  // 10. Runtime DB identity verification fails closed on probe error / DB mismatch
  const savedTestDb = process.env.TEST_DATABASE_URL;
  const savedDb = process.env.DATABASE_URL;
  const savedBranch = process.env.TEST_DB_BRANCH;
  const savedProdHost = process.env.PROD_DATABASE_HOST;
  const savedHavnTest = process.env.HAVN_TEST_MODE;
  const savedNodeEnv = process.env.NODE_ENV;
  const savedJwtSecret = process.env.JWT_SECRET;
  const savedEncKey = process.env.ENCRYPTION_KEY;
  const savedFrontend = process.env.FRONTEND_URL;

  try {
    resetTestDbGuardStateForUnitTests();
    delete process.env.DATABASE_URL;
    process.env.TEST_DATABASE_URL = safeTestNeonUrl;
    process.env.TEST_DB_BRANCH = "test";
    process.env.PROD_DATABASE_HOST = "ep-shiny-breeze-111111.us-east-2.aws.neon.tech";

    await assert.rejects(
      () =>
        verifyTestDatabaseIdentity({
          $queryRawUnsafe: async () => {
            throw new Error("connection refused");
          },
        }),
      /Unable to verify test database identity/
    );

    await assert.rejects(
      () =>
        verifyTestDatabaseIdentity({
          $queryRawUnsafe: async () => [
            { database_name: "wrong_db", server_version: "16.0" },
          ],
        }),
      /does not match expected TEST_DATABASE_URL database/
    );

    const verified = await verifyTestDatabaseIdentity({
      $queryRawUnsafe: async () => [{ database_name: "neondb", server_version: "16.4" }],
    });
    assert.strictEqual(verified.connectedDatabase, "neondb");
  } finally {
    resetTestDbGuardStateForUnitTests();
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore("TEST_DATABASE_URL", savedTestDb);
    restore("DATABASE_URL", savedDb);
    restore("TEST_DB_BRANCH", savedBranch);
    restore("PROD_DATABASE_HOST", savedProdHost);
    restore("HAVN_TEST_MODE", savedHavnTest);
    restore("NODE_ENV", savedNodeEnv);
    restore("JWT_SECRET", savedJwtSecret);
    restore("ENCRYPTION_KEY", savedEncKey);
    restore("FRONTEND_URL", savedFrontend);
  }

  console.log("   ✓ All Test Database Isolation Guard checks passed!");
}

runGuardTests().catch((err) => {
  console.error("Test DB guard unit test failed:", err);
  process.exit(1);
});
