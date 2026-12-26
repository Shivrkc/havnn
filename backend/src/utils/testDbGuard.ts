import fs from "fs";
import path from "path";
import dotenv from "dotenv";

export interface ParsedPostgresTarget {
  raw: string;
  protocol: string;
  hostname: string;
  port: string;
  databaseName: string;
  isNeon: boolean;
  neonEndpointId: string | null;
  sslMode: string | null;
}

export interface TestDatabaseValidationOptions {
  testDatabaseUrl?: string;
  ambientDatabaseUrl?: string;
  prodDatabaseUrl?: string;
  prodDatabaseHost?: string;
  testDbBranch?: string;
  backendEnvExists?: boolean;
  backendEnvDatabaseUrl?: string;
  backendEnvParseError?: boolean;
}

export interface VerifiedTestDatabaseConfig {
  testDatabaseUrl: string;
  hostname: string;
  databaseName: string;
  isNeon: boolean;
  neonEndpointId: string | null;
  testDbBranch: string | null;
}

export interface VerifiedRuntimeDbIdentity extends VerifiedTestDatabaseConfig {
  connectedDatabase: string;
  serverVersion: string;
}

interface QueryablePrismaClient {
  $queryRawUnsafe(query: string): Promise<unknown>;
}

const FORBIDDEN_DB_NAMES = new Set(["main", "master", "prod", "production", "live"]);
const FORBIDDEN_NAME_TOKEN_REGEX = /(?:^|[._-])(prod|production|live)(?:[._-]|$)/i;
const PLACEHOLDER_VALUE_REGEX =
  /YOUR[-_]|CHANGE[-_]?ME|REPLACE[-_]?ME|username:password|<[^>]+>/i;

const DEFAULT_TEST_JWT_SECRET = "havn-isolated-test-jwt-secret-not-for-production";
const DEFAULT_TEST_ENCRYPTION_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

let initializedConfig: VerifiedTestDatabaseConfig | null = null;
let runtimeIdentityVerified = false;
let capturedAmbientDatabaseUrl: string | undefined;
let ambientCaptured = false;

export function resetTestDbGuardStateForUnitTests(): void {
  initializedConfig = null;
  runtimeIdentityVerified = false;
  capturedAmbientDatabaseUrl = undefined;
  ambientCaptured = false;
}

export function isTestExecution(): boolean {
  if (process.env.NODE_ENV === "test" || process.env.HAVN_TEST_MODE === "true") {
    return true;
  }

  const entryArgs = process.argv.slice(1);
  if (
    entryArgs.some((arg) =>
      /(?:^|[\\/])__tests__(?:[\\/]|$)|\.test\.(?:ts|js|mjs|cjs)$/i.test(arg)
    )
  ) {
    return true;
  }

  const stack = new Error().stack || "";
  return /(?:^|[\\/])__tests__[\\/]|\S+\.test\.(?:ts|js|mjs|cjs):/im.test(stack);
}

export function parsePostgresTarget(rawUrl: string, label: string): ParsedPostgresTarget {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`FATAL [TEST ISOLATION]: ${label} is empty.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`FATAL [TEST ISOLATION]: ${label} is not a valid connection URL.`);
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(
      `FATAL [TEST ISOLATION]: ${label} must use postgresql:// or postgres:// (received ${parsed.protocol}).`
    );
  }

  const hostname = parsed.hostname.trim().toLowerCase();
  if (!hostname) {
    throw new Error(`FATAL [TEST ISOLATION]: ${label} must specify a hostname.`);
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).trim();
  if (!databaseName) {
    throw new Error(`FATAL [TEST ISOLATION]: ${label} must specify a database name.`);
  }

  const isNeon = hostname === "neon.tech" || hostname.endsWith(".neon.tech");
  let neonEndpointId: string | null = null;
  if (isNeon) {
    const firstLabel = hostname.split(".")[0] || "";
    neonEndpointId = firstLabel.replace(/-pooler$/i, "") || null;
  }

  return {
    raw: trimmed,
    protocol: parsed.protocol,
    hostname,
    port: parsed.port || "5432",
    databaseName,
    isNeon,
    neonEndpointId,
    sslMode: parsed.searchParams.get("sslmode")?.trim().toLowerCase() || null,
  };
}

function isForbiddenDatabaseName(dbName: string): boolean {
  const lower = dbName.trim().toLowerCase();
  return FORBIDDEN_DB_NAMES.has(lower) || FORBIDDEN_NAME_TOKEN_REGEX.test(lower);
}

function isForbiddenBranchName(branch: string): boolean {
  const lower = branch.trim().toLowerCase();
  return (
    !lower ||
    FORBIDDEN_DB_NAMES.has(lower) ||
    FORBIDDEN_NAME_TOKEN_REGEX.test(lower) ||
    /^prod[-_]/i.test(lower)
  );
}

function matchesReferenceTarget(
  testTarget: ParsedPostgresTarget,
  refTarget: ParsedPostgresTarget
): boolean {
  if (testTarget.raw === refTarget.raw) {
    return true;
  }

  if (
    testTarget.isNeon &&
    refTarget.isNeon &&
    testTarget.neonEndpointId &&
    refTarget.neonEndpointId &&
    testTarget.neonEndpointId === refTarget.neonEndpointId
  ) {
    return true;
  }

  return (
    testTarget.hostname === refTarget.hostname &&
    testTarget.port === refTarget.port &&
    testTarget.databaseName.toLowerCase() === refTarget.databaseName.toLowerCase()
  );
}

export function validateTestDatabaseConfig(
  options: TestDatabaseValidationOptions
): VerifiedTestDatabaseConfig {
  const rawTestUrl = options.testDatabaseUrl?.trim();
  if (!rawTestUrl || rawTestUrl === "undefined" || rawTestUrl === "null") {
    throw new Error(
      "FATAL [TEST ISOLATION]: TEST_DATABASE_URL is missing or empty. " +
        "Tests refuse to fall back to DATABASE_URL. Configure TEST_DATABASE_URL in backend/.env.test (see backend/.env.test.example) or in the process environment."
    );
  }

  if (PLACEHOLDER_VALUE_REGEX.test(rawTestUrl)) {
    throw new Error(
      "FATAL [TEST ISOLATION]: TEST_DATABASE_URL still contains placeholder values. Replace them with your isolated Neon test branch connection string."
    );
  }

  const testTarget = parsePostgresTarget(rawTestUrl, "TEST_DATABASE_URL");

  if (FORBIDDEN_NAME_TOKEN_REGEX.test(testTarget.hostname)) {
    throw new Error(
      `FATAL [TEST ISOLATION]: Refusing TEST_DATABASE_URL host "${testTarget.hostname}" because it resembles a production target.`
    );
  }

  if (isForbiddenDatabaseName(testTarget.databaseName)) {
    throw new Error(
      `FATAL [TEST ISOLATION]: Refusing TEST_DATABASE_URL database "${testTarget.databaseName}" because it resembles a production or main database.`
    );
  }

  if (
    testTarget.isNeon &&
    testTarget.sslMode !== "require" &&
    testTarget.sslMode !== "verify-ca" &&
    testTarget.sslMode !== "verify-full"
  ) {
    throw new Error(
      `FATAL [TEST ISOLATION]: Neon TEST_DATABASE_URL host "${testTarget.hostname}" must include sslmode=require.`
    );
  }

  const branchName = options.testDbBranch?.trim() || null;
  if (options.testDbBranch !== undefined && (!branchName || isForbiddenBranchName(branchName))) {
    throw new Error(
      `FATAL [TEST ISOLATION]: Refusing TEST_DB_BRANCH="${options.testDbBranch}" (must name an isolated non-production test branch).`
    );
  }

  if (options.backendEnvParseError) {
    throw new Error(
      "FATAL [TEST ISOLATION]: Unable to inspect backend/.env to verify production database separation; failing closed."
    );
  }

  const referenceSources: Array<{ label: string; url?: string }> = [
    { label: "backend/.env DATABASE_URL", url: options.backendEnvDatabaseUrl },
    { label: "process.env.DATABASE_URL", url: options.ambientDatabaseUrl },
    { label: "PROD_DATABASE_URL", url: options.prodDatabaseUrl },
  ];

  let hasNonLocalReferenceProof = false;

  for (const source of referenceSources) {
    const refUrl = source.url?.trim();
    if (!refUrl) {
      continue;
    }

    const refTarget = parsePostgresTarget(refUrl, source.label);
    if (matchesReferenceTarget(testTarget, refTarget)) {
      throw new Error(
        `FATAL [TEST ISOLATION]: TEST_DATABASE_URL targets the same host/Neon endpoint and database as ${source.label}. Refusing to connect.`
      );
    }
    hasNonLocalReferenceProof = true;
  }

  const prodHost = options.prodDatabaseHost?.trim().toLowerCase();
  if (prodHost) {
    const prodEndpoint = prodHost.endsWith(".neon.tech")
      ? prodHost.split(".")[0].replace(/-pooler$/i, "")
      : null;

    if (
      testTarget.hostname === prodHost ||
      (testTarget.isNeon && prodEndpoint && testTarget.neonEndpointId === prodEndpoint)
    ) {
      throw new Error(
        "FATAL [TEST ISOLATION]: TEST_DATABASE_URL matches PROD_DATABASE_HOST. Refusing to connect."
      );
    }
    hasNonLocalReferenceProof = true;
  }

  // Fail closed when target is a remote Neon DB and we have neither a production
  // reference to compare against, nor an explicit non-prod TEST_DB_BRANCH, nor a
  // distinctly test-named database.
  if (
    testTarget.isNeon &&
    !hasNonLocalReferenceProof &&
    !branchName &&
    !/test/i.test(testTarget.databaseName)
  ) {
    throw new Error(
      `FATAL [TEST ISOLATION]: Cannot establish isolated test branch identity for Neon host "${testTarget.hostname}" (db="${testTarget.databaseName}"). ` +
        "Provide backend/.env (for separation comparison), PROD_DATABASE_HOST, or TEST_DB_BRANCH=test."
    );
  }

  return {
    testDatabaseUrl: testTarget.raw,
    hostname: testTarget.hostname,
    databaseName: testTarget.databaseName,
    isNeon: testTarget.isNeon,
    neonEndpointId: testTarget.neonEndpointId,
    testDbBranch: branchName,
  };
}

function getBackendRoot(): string {
  return path.resolve(__dirname, "../..");
}

function readEnvFileSafe(filePath: string): {
  exists: boolean;
  parsed: Record<string, string>;
  parseError: boolean;
} {
  if (!fs.existsSync(filePath)) {
    return { exists: false, parsed: {}, parseError: false };
  }

  try {
    const content = fs.readFileSync(filePath, "utf8");
    return { exists: true, parsed: dotenv.parse(content), parseError: false };
  } catch {
    return { exists: true, parsed: {}, parseError: true };
  }
}

export function initializeSafeTestDatabaseEnv(): VerifiedTestDatabaseConfig {
  if (!ambientCaptured) {
    capturedAmbientDatabaseUrl = process.env.DATABASE_URL;
    ambientCaptured = true;
  }

  if (initializedConfig) {
    const activeTestUrl = process.env.TEST_DATABASE_URL?.trim();
    const activeDbUrl = process.env.DATABASE_URL?.trim();
    if (
      activeTestUrl !== initializedConfig.testDatabaseUrl ||
      activeDbUrl !== initializedConfig.testDatabaseUrl
    ) {
      throw new Error(
        "FATAL [TEST ISOLATION]: Test database environment was mutated after initialization; failing closed."
      );
    }
    return initializedConfig;
  }

  const backendRoot = getBackendRoot();
  const envTestResult = readEnvFileSafe(path.join(backendRoot, ".env.test"));
  if (envTestResult.parseError) {
    throw new Error("FATAL [TEST ISOLATION]: Failed to read backend/.env.test.");
  }

  if (
    envTestResult.parsed.DATABASE_URL &&
    !envTestResult.parsed.TEST_DATABASE_URL &&
    !process.env.TEST_DATABASE_URL
  ) {
    throw new Error(
      "FATAL [TEST ISOLATION]: backend/.env.test sets DATABASE_URL instead of TEST_DATABASE_URL. Rename it to TEST_DATABASE_URL."
    );
  }

  // Hydrate optional non-DB settings from backend/.env.test without ever touching backend/.env
  for (const [key, value] of Object.entries(envTestResult.parsed)) {
    if (key === "DATABASE_URL") {
      continue;
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  const prodEnvResult = readEnvFileSafe(path.join(backendRoot, ".env"));

  const verified = validateTestDatabaseConfig({
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    ambientDatabaseUrl: capturedAmbientDatabaseUrl,
    prodDatabaseUrl: process.env.PROD_DATABASE_URL,
    prodDatabaseHost: process.env.PROD_DATABASE_HOST,
    testDbBranch: process.env.TEST_DB_BRANCH ?? process.env.NEON_BRANCH,
    backendEnvExists: prodEnvResult.exists,
    backendEnvDatabaseUrl: prodEnvResult.parsed.DATABASE_URL,
    backendEnvParseError: prodEnvResult.parseError,
  });

  // Bind Prisma's runtime DATABASE_URL strictly to the validated TEST_DATABASE_URL.
  process.env.DATABASE_URL = verified.testDatabaseUrl;
  process.env.HAVN_TEST_MODE = "true";

  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = "test";
  }
  if (!process.env.JWT_SECRET || !process.env.JWT_SECRET.trim()) {
    process.env.JWT_SECRET = DEFAULT_TEST_JWT_SECRET;
  }
  if (!process.env.ENCRYPTION_KEY || !process.env.ENCRYPTION_KEY.trim()) {
    process.env.ENCRYPTION_KEY = DEFAULT_TEST_ENCRYPTION_KEY;
  }
  if (!process.env.FRONTEND_URL || !process.env.FRONTEND_URL.trim()) {
    process.env.FRONTEND_URL = "http://localhost:3000";
  }

  initializedConfig = verified;
  return verified;
}

export function assertSafeTestDatabaseConfigured(): VerifiedTestDatabaseConfig {
  return initializeSafeTestDatabaseEnv();
}

export async function verifyTestDatabaseIdentity(
  prismaClient: QueryablePrismaClient
): Promise<VerifiedRuntimeDbIdentity> {
  const config = initializeSafeTestDatabaseEnv();

  let rows: Array<{
    database_name?: string;
    server_version?: string;
  }> = [];

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const rawRows = await prismaClient.$queryRawUnsafe(
        "SELECT current_database() AS database_name, current_setting('server_version') AS server_version"
      );
      rows = Array.isArray(rawRows)
        ? (rawRows as Array<{ database_name?: string; server_version?: string }>)
        : [];
      break;
    } catch (error: any) {
      const msg = error?.message || "query failed";
      const isTransientPoolError =
        error?.code === "P1017" ||
        /Server has closed the connection|Timed out fetching a new connection from the connection pool/i.test(
          msg
        );
      if (isTransientPoolError && attempt < 3) {
        await new Promise((r) => setTimeout(r, 750 * attempt));
        continue;
      }
      throw new Error(
        `FATAL [TEST ISOLATION]: Unable to verify test database identity (${msg}).`
      );
    }
  }

  const row = Array.isArray(rows) ? rows[0] : undefined;
  const connectedDatabase = row?.database_name?.trim() || "";
  const serverVersion = row?.server_version?.trim() || "";

  if (!connectedDatabase || !serverVersion) {
    throw new Error(
      "FATAL [TEST ISOLATION]: Database identity probe returned empty metadata; failing closed."
    );
  }

  if (connectedDatabase !== config.databaseName) {
    throw new Error(
      `FATAL [TEST ISOLATION]: Connected database "${connectedDatabase}" does not match expected TEST_DATABASE_URL database "${config.databaseName}".`
    );
  }

  if (isForbiddenDatabaseName(connectedDatabase)) {
    throw new Error(
      `FATAL [TEST ISOLATION]: Connected database "${connectedDatabase}" is rejected as a production/main database.`
    );
  }

  if (!runtimeIdentityVerified) {
    runtimeIdentityVerified = true;
    const branchSuffix = config.testDbBranch ? ` branch="${config.testDbBranch}"` : "";
    console.log(
      `[test-db] Isolated test DB verified: db="${connectedDatabase}" host="${config.hostname}"${branchSuffix} pg="${serverVersion}"`
    );
  }

  return {
    ...config,
    connectedDatabase,
    serverVersion,
  };
}
