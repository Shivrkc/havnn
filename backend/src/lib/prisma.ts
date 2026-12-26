/*prisma.ts*/
import { PrismaClient } from "@prisma/client";
import { initializeSafeTestDatabaseEnv, isTestExecution } from "../utils/testDbGuard";

if (isTestExecution()) {
  initializeSafeTestDatabaseEnv();
}

const prisma = new PrismaClient();

export default prisma;