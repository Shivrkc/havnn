import http from "http";
import path from "path";
import dotenv from "dotenv";
import { initializeSafeTestDatabaseEnv, isTestExecution } from "./utils/testDbGuard";

if (isTestExecution()) {
  initializeSafeTestDatabaseEnv();
} else {
  dotenv.config({ path: path.resolve(__dirname, "../.env") });
  dotenv.config();
}

import app from "./app";
import prisma from "./lib/prisma";
import { deploymentWorker, isDeploymentWorkerEnabled } from "./services/deployment.worker";
import { validateApiEnvironment } from "./utils/envValidation";
import { sanitizeErrorMessage } from "./utils/sanitizer";

export interface ApiServerHandle {
  server: http.Server;
  shutdown: (reason?: string) => Promise<void>;
}

export async function startApiServer(options?: {
  port?: number | string;
  env?: NodeJS.ProcessEnv;
  registerSignalHandlers?: boolean;
  onExit?: (code: number) => void;
}): Promise<ApiServerHandle> {
  const env = options?.env || process.env;
  const envValidation = validateApiEnvironment(env);
  if (!envValidation.valid) {
    throw new Error(`API startup configuration invalid: ${envValidation.errors.join(" ")}`);
  }

  const port = options?.port ?? env.PORT ?? 5000;
  const workerOwnedByApi = isDeploymentWorkerEnabled(env);

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  console.log(`HAVN Backend API listening on port ${port}`);
  if (!workerOwnedByApi) {
    deploymentWorker.stop();
    console.log("Deployment Worker disabled in API-only mode (ENABLE_DEPLOYMENT_WORKER!=true).");
  } else {
    try {
      await deploymentWorker.start(env);
      console.log(`Deployment Worker (${deploymentWorker.workerId}) active`);
    } catch (err) {
      console.error("Failed to start Deployment Worker:", sanitizeErrorMessage(err));
    }
  }

  let shutdownPromise: Promise<void> | null = null;
  const onSigInt = () => void shutdown("SIGINT");
  const onSigTerm = () => void shutdown("SIGTERM");

  const shutdown = async (reason = "shutdown"): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      console.log(`[ApiServer] Graceful shutdown initiated (${reason})...`);
      if (options?.registerSignalHandlers !== false) {
        process.removeListener("SIGINT", onSigInt);
        process.removeListener("SIGTERM", onSigTerm);
      }

      if (workerOwnedByApi) {
        deploymentWorker.stop();
      }

      await Promise.race([
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref?.()),
      ]);

      try {
        await prisma.$disconnect();
      } catch (err) {
        console.warn("[ApiServer] Prisma disconnect warning:", sanitizeErrorMessage(err));
      }

      if (options?.onExit) {
        options.onExit(0);
      }
    })();

    return shutdownPromise;
  };

  if (options?.registerSignalHandlers !== false) {
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
  }

  return { server, shutdown };
}

if (require.main === module) {
  process.on("unhandledRejection", (reason) => {
    console.error("[ApiServer] Unhandled promise rejection:", sanitizeErrorMessage(reason));
  });

  process.on("uncaughtException", (err) => {
    console.error("[ApiServer] Uncaught exception:", sanitizeErrorMessage(err));
    process.exit(1);
  });

  startApiServer({
    registerSignalHandlers: true,
    onExit: (code) => process.exit(code),
  }).catch((err) => {
    console.error("[ApiServer] Startup failed:", sanitizeErrorMessage(err));
    process.exit(1);
  });
}
