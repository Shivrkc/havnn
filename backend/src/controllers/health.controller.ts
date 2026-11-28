import { Request, Response } from "express";
import prisma from "../lib/prisma";

export const READINESS_TIMEOUT_MS = 2500;

export const getHealth = (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    service: "HAVN Backend",
    version: "1.0.0",
  });
};

export function createReadinessHandler(options?: {
  timeoutMs?: number;
  checkDatabase?: () => Promise<unknown>;
}) {
  const timeoutMs = options?.timeoutMs ?? READINESS_TIMEOUT_MS;
  const checkDatabase =
    options?.checkDatabase || (() => prisma.$queryRaw`SELECT 1`);

  return async (_req: Request, res: Response) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const queryPromise = Promise.resolve(checkDatabase());
      // Attach catch handler so a late rejection after timeout never triggers unhandledRejection
      queryPromise.catch(() => {});

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("READINESS_TIMEOUT"));
        }, timeoutMs);
        timer.unref?.();
      });

      await Promise.race([queryPromise, timeoutPromise]);
      return res.status(200).json({
        status: "ready",
        database: "connected",
      });
    } catch {
      return res.status(503).json({
        status: "not_ready",
        database: "unavailable",
      });
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
}

export const getReadiness = createReadinessHandler();
