import { initializeSafeTestDatabaseEnv } from "./testDbGuard";

// Side-effect module: import this first in test files to bind TEST_DATABASE_URL
// before Prisma or Express app modules are imported.
initializeSafeTestDatabaseEnv();
