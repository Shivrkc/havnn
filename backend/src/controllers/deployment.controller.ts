import { Response } from "express";
import { AuthRequest } from "../middleware/auth.middleware";
import prisma from "../lib/prisma";
import {
  deploymentWorker,
  isDeploymentWorkerEnabled,
  syncProjectStatus,
} from "../services/deployment.worker";
import { validateBranchName, validateRepositoryUrl } from "../services/git.service";
import { LogStream } from "@prisma/client";
import {
  inspectContainerState,
  stopDockerContainer,
  getContainerRuntimeLogs,
  startApplicationContainer,
  probeApplicationReadiness,
  inspectDockerImageSize,
} from "../services/docker.service";
import { DEFAULT_INTERNAL_PORT } from "../constants/build.constants";

/**
 * POST /api/projects/:projectId/deployments
 * Triggers a new deployment. Enforces project ownership, GitHub connection,
 * and a race-safe queue limit (max 1 active + 1 queued) via a row-level lock on Project.
 */
export const createDeployment = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const projectId = Array.isArray(req.params.projectId)
      ? req.params.projectId[0]
      : req.params.projectId;

    const { branch: customBranch, dockerfilePath: customDockerfilePath } = req.body || {};

    // 1. Validate Dockerfile path traversal synchronously; verify GitHub connection & project ownership concurrently
    const customDockerfileTrimmed =
      typeof customDockerfilePath === "string" && customDockerfilePath.trim()
        ? customDockerfilePath.trim()
        : "Dockerfile";

    const [githubAccount, projectPreview] = await Promise.all([
      prisma.githubAccount.findUnique({
        where: { userId },
        select: { accessToken: true },
      }),
      prisma.project.findFirst({
        where: { id: projectId, userId },
        select: { id: true, repositoryName: true, repositoryUrl: true, branch: true, status: true },
      }),
    ]);

    if (!githubAccount || !githubAccount.accessToken) {
      return res.status(400).json({
        success: false,
        message: "GitHub account is not connected. Please connect your GitHub account to deploy.",
      });
    }

    if (!projectPreview) {
      return res.status(404).json({
        success: false,
        message: "Project not found or access denied.",
      });
    }

    if (projectPreview.status === "deleting") {
      return res.status(409).json({
        success: false,
        message: "Project is currently being deleted.",
      });
    }

    if (
      customDockerfileTrimmed.includes("..") ||
      customDockerfileTrimmed.startsWith("/") ||
      customDockerfileTrimmed.startsWith("\\")
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid Dockerfile path: directory traversal is prohibited.",
      });
    }

    const customBranchTrimmed =
      typeof customBranch === "string" && customBranch.trim() ? customBranch.trim() : null;

    const validateBuildInputs = async (repoUrl: string | null, branchName: string) => {
      if (!repoUrl) {
        throw { status: 400, message: "Project does not have a configured repository URL." };
      }

      try {
        validateRepositoryUrl(repoUrl);
      } catch (urlErr: any) {
        throw { status: 400, message: urlErr.message || "Invalid repository URL." };
      }

      try {
        await validateBranchName(branchName);
      } catch (branchErr: any) {
        throw { status: 400, message: branchErr.message || "Invalid branch name." };
      }
    };

    // 2. Validate outside the transaction, then hold Project FOR UPDATE lock strictly for limit check + insert
    let candidateRepoUrl = projectPreview.repositoryUrl;
    let candidateBranch = customBranchTrimmed || projectPreview.branch || "main";
    let deployment;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        // External Git subprocess and URL checks execute outside any open transaction or row lock
        await validateBuildInputs(candidateRepoUrl, candidateBranch);

        const txResult = await prisma.$transaction(async (tx) => {
          // Exclusively lock Project row
          const projects = await tx.$queryRaw<
            Array<{ id: string; repositoryName: string | null; repositoryUrl: string | null; branch: string | null; status: string }>
          >`
            SELECT "id", "repositoryName", "repositoryUrl", "branch", "status"
            FROM "Project"
            WHERE "id" = ${projectId} AND "userId" = ${userId}
            FOR UPDATE;
          `;

          if (!projects || projects.length === 0) {
            throw { status: 404, message: "Project not found or access denied." };
          }

          const project = projects[0];
          if (project.status === "deleting") {
            throw { status: 409, message: "Project is currently being deleted." };
          }
          const lockedBranch = customBranchTrimmed || project.branch || "main";

          // Prevent TOCTOU race if Project config mutated before FOR UPDATE lock; exit lock before revalidating
          if (!project.repositoryUrl || project.repositoryUrl !== candidateRepoUrl || lockedBranch !== candidateBranch) {
            return {
              staleConfig: true as const,
              repositoryUrl: project.repositoryUrl,
              branch: lockedBranch,
            };
          }

          // Count non-terminal deployments under the lock
          const activeCountResult = await tx.$queryRaw<Array<{ count: bigint }>>`
            SELECT COUNT(*)::bigint as count
            FROM "Deployment"
            WHERE "projectId" = ${projectId}
              AND "status" IN ('QUEUED'::"DeploymentStatus", 'INITIALIZING'::"DeploymentStatus", 'BUILDING'::"DeploymentStatus", 'STARTING'::"DeploymentStatus");
          `;

          const activeCount = Number(activeCountResult[0]?.count ?? 0);

          if (activeCount >= 2) {
            throw {
              status: 409,
              message: "Project queue limit reached. Maximum 1 active build and 1 queued build permitted.",
            };
          }

          // Create initial QUEUED deployment (seed sequence=1 log and advance counter to 2 atomically)
          const newDep = await tx.deployment.create({
            data: {
              projectId,
              status: "QUEUED",
              repositoryName: project.repositoryName || "repository",
              repositoryUrl: project.repositoryUrl,
              branch: lockedBranch,
              dockerfilePath: customDockerfileTrimmed,
              nextLogSequence: 2,
              logs: {
                create: {
                  line: "[SYSTEM] Deployment queued by user.",
                  stream: LogStream.SYSTEM,
                  sequence: 1,
                },
              },
            },
          });

          // Conditionally update Project.status using newest-only invariant
          await tx.project.updateMany({
            where: {
              id: projectId,
              deployments: {
                none: {
                  createdAt: { gt: newDep.createdAt },
                },
              },
            },
            data: {
              status: "queued",
            },
          });

          return { staleConfig: false as const, deployment: newDep };
        }, { maxWait: 5000, timeout: 10000 });

        if (!txResult.staleConfig) {
          deployment = txResult.deployment;
          break;
        }

        candidateRepoUrl = txResult.repositoryUrl;
        candidateBranch = txResult.branch;
      }

      if (!deployment) {
        throw { status: 409, message: "Project configuration changed concurrently. Please retry." };
      }
    } catch (txError: any) {
      if (txError.status) {
        return res.status(txError.status).json({ success: false, message: txError.message });
      }
      throw txError;
    }

    // 3. Immediately notify background worker
    deploymentWorker.notify();

    // 4. Return HTTP 201 Created without blocking
    return res.status(201).json({
      success: true,
      message: "Deployment queued successfully.",
      deployment,
    });
  } catch (error: any) {
    console.error("Error creating deployment:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to create deployment.",
    });
  }
};

/**
 * GET /api/projects/:projectId/deployments
 * Lists all deployments for a project, sorted newest first.
 */
export const getProjectDeployments = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const projectId = Array.isArray(req.params.projectId)
      ? req.params.projectId[0]
      : req.params.projectId;

    // Verify project ownership
    const project = await prisma.project.findFirst({
      where: { id: projectId, userId },
      select: { id: true },
    });

    if (!project) {
      return res.status(404).json({ success: false, message: "Project not found or access denied." });
    }

    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string, 10) || 10));
    const skip = (page - 1) * limit;

    const [total, deployments] = await Promise.all([
      prisma.deployment.count({ where: { projectId } }),
      prisma.deployment.findMany({
        where: { projectId },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        select: {
          id: true,
          projectId: true,
          status: true,
          repositoryName: true,
          repositoryUrl: true,
          branch: true,
          commitSha: true,
          commitMsg: true,
          commitAuthor: true,
          imageTag: true,
          dockerfilePath: true,
          containerId: true,
          hostPort: true,
          internalPort: true,
          localUrl: true,
          startedAt: true,
          completedAt: true,
          durationMs: true,
          exitCode: true,
          errorMessage: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);

    return res.status(200).json({
      success: true,
      deployments,
      total,
      page,
      limit,
    });
  } catch (error) {
    console.error("Error fetching project deployments:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch deployments." });
  }
};

/**
 * GET /api/deployments/:deploymentId
 * Fetches status and metadata for a specific deployment.
 */
export const getDeploymentById = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    const deployment = await prisma.deployment.findFirst({
      where: {
        id: deploymentId,
        project: { userId },
      },
      select: {
        id: true,
        projectId: true,
        status: true,
        repositoryName: true,
        repositoryUrl: true,
        branch: true,
        commitSha: true,
        commitMsg: true,
        commitAuthor: true,
        imageTag: true,
        dockerfilePath: true,
        containerId: true,
        hostPort: true,
        internalPort: true,
        localUrl: true,
        startedAt: true,
        completedAt: true,
        durationMs: true,
        exitCode: true,
        errorMessage: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!deployment) {
      return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
    }

    return res.status(200).json({
      success: true,
      deployment,
    });
  } catch (error) {
    console.error("Error fetching deployment:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch deployment." });
  }
};

/**
 * GET /api/deployments/:deploymentId/logs?afterSequence=N
 * Fetches build logs for polling.
 */
export const getDeploymentLogs = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    const deployment = await prisma.deployment.findFirst({
      where: {
        id: deploymentId,
        project: { userId },
      },
      select: { id: true, status: true },
    });

    if (!deployment) {
      return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
    }

    const afterSequence = Math.max(0, parseInt(req.query.afterSequence as string, 10) || 0);
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit as string, 10) || 200));

    const logs = await prisma.buildLog.findMany({
      where: {
        deploymentId,
        sequence: { gt: afterSequence },
      },
      orderBy: { sequence: "asc" },
      take: limit,
    });

    const isTerminal = ["RUNNING", "STOPPED", "CRASHED", "FAILED", "CANCELLED"].includes(deployment.status);

    return res.status(200).json({
      success: true,
      logs,
      currentStatus: deployment.status,
      isTerminal,
    });
  } catch (error) {
    console.error("Error fetching deployment logs:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch deployment logs." });
  }
};

/**
 * GET /api/deployments/:deploymentId/logs/raw
 * Fetches all build logs as formatted plain text for raw download/export.
 */
export const getDeploymentRawLogs = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    const deployment = await prisma.deployment.findFirst({
      where: {
        id: deploymentId,
        project: { userId },
      },
      select: { id: true, repositoryName: true, branch: true, status: true },
    });

    if (!deployment) {
      return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
    }

    const RAW_LOG_CHUNK_SIZE = 500;
    const filename = `deployment-${deploymentId.substring(0, 8)}.log`;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

    const canStream =
      typeof (res as any).write === "function" && typeof (res as any).end === "function";

    const formatLogChunk = (
      logs: Array<{ timestamp: Date; stream: string; sequence: number; line: string }>
    ): string =>
      logs
        .map((l) => `[${l.timestamp.toISOString()}] [${l.stream}] [${l.sequence}] ${l.line}\n`)
        .join("");

    if (!canStream) {
      // Compatibility fallback for lightweight mock Response objects supporting only status().send()
      const chunks: string[] = [];
      let lastSequence: number | undefined;
      while (true) {
        const batch = await prisma.buildLog.findMany({
          where:
            lastSequence === undefined
              ? { deploymentId }
              : { deploymentId, sequence: { gt: lastSequence } },
          orderBy: { sequence: "asc" },
          take: RAW_LOG_CHUNK_SIZE,
          select: { timestamp: true, stream: true, sequence: true, line: true },
        });
        if (batch.length === 0) break;
        chunks.push(formatLogChunk(batch));
        lastSequence = batch[batch.length - 1].sequence;
        if (batch.length < RAW_LOG_CHUNK_SIZE) break;
      }
      return res.status(200).send(chunks.join(""));
    }

    let clientDisconnected = false;
    let responseEnded = false;

    const markDisconnected = () => {
      if (!responseEnded) {
        clientDisconnected = true;
      }
    };

    if (typeof (req as any).on === "function") {
      (req as any).on("aborted", markDisconnected);
    }
    if (typeof (res as any).on === "function") {
      (res as any).on("close", markDisconnected);
      (res as any).on("error", markDisconnected);
    }

    res.status(200);

    try {
      let lastSequence: number | undefined;
      while (!clientDisconnected && !(req as any).destroyed && !(res as any).destroyed) {
        const batch = await prisma.buildLog.findMany({
          where:
            lastSequence === undefined
              ? { deploymentId }
              : { deploymentId, sequence: { gt: lastSequence } },
          orderBy: { sequence: "asc" },
          take: RAW_LOG_CHUNK_SIZE,
          select: { timestamp: true, stream: true, sequence: true, line: true },
        });

        if (batch.length === 0) break;
        lastSequence = batch[batch.length - 1].sequence;

        if (clientDisconnected || (req as any).destroyed || (res as any).destroyed) {
          break;
        }

        const payload = formatLogChunk(batch);
        const canContinue = (res as any).write(payload);
        if (!canContinue && !clientDisconnected && typeof (res as any).once === "function") {
          await new Promise<void>((resolve) => {
            const cleanupDrainWait = () => {
              if (typeof (res as any).off === "function") {
                (res as any).off("drain", onDrain);
                (res as any).off("close", onStop);
                (res as any).off("error", onStop);
              } else if (typeof (res as any).removeListener === "function") {
                (res as any).removeListener("drain", onDrain);
                (res as any).removeListener("close", onStop);
                (res as any).removeListener("error", onStop);
              }
            };
            const onDrain = () => {
              cleanupDrainWait();
              resolve();
            };
            const onStop = () => {
              markDisconnected();
              cleanupDrainWait();
              resolve();
            };
            (res as any).once("drain", onDrain);
            (res as any).once("close", onStop);
            (res as any).once("error", onStop);
          });
        }

        if (batch.length < RAW_LOG_CHUNK_SIZE) break;
      }

      if (!clientDisconnected && !(res as any).writableEnded) {
        responseEnded = true;
        (res as any).end();
      }
      return res;
    } finally {
      if (typeof (req as any).off === "function") {
        (req as any).off("aborted", markDisconnected);
      } else if (typeof (req as any).removeListener === "function") {
        (req as any).removeListener("aborted", markDisconnected);
      }
      if (typeof (res as any).off === "function") {
        (res as any).off("close", markDisconnected);
        (res as any).off("error", markDisconnected);
      } else if (typeof (res as any).removeListener === "function") {
        (res as any).removeListener("close", markDisconnected);
        (res as any).removeListener("error", markDisconnected);
      }
    }
  } catch (error) {
    console.error("Error fetching raw deployment logs:", error);
    if (res.headersSent) {
      if (typeof (res as any).end === "function" && !(res as any).writableEnded) {
        (res as any).end();
      }
      return res;
    }
    return res.status(500).json({ success: false, message: "Failed to fetch raw deployment logs." });
  }
};

/**
 * POST /api/deployments/:deploymentId/cancel
 * Cancels a queued or active deployment.
 */
export const cancelDeployment = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    const result = await deploymentWorker.cancelDeployment(deploymentId, userId);

    if (result.notFound) {
      return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
    }

    if (result.isTerminal) {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel deployment in terminal state: ${result.status}.`,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Deployment cancelled successfully.",
      deployment: result.deployment,
    });
  } catch (error) {
    console.error("Error cancelling deployment:", error);
    return res.status(500).json({ success: false, message: "Failed to cancel deployment." });
  }
};

/**
 * GET /api/deployments/:deploymentId/runtime
 * Retrieves live container runtime information (URL, port, container status) with ownership verification.
 */
export const getDeploymentRuntime = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    const deployment = await prisma.deployment.findFirst({
      where: {
        id: deploymentId,
        project: { userId },
      },
      select: {
        id: true,
        projectId: true,
        status: true,
        containerId: true,
        hostPort: true,
        internalPort: true,
        localUrl: true,
        imageTag: true,
        createdAt: true,
        project: {
          select: { liveDeploymentId: true, status: true },
        },
      },
    });

    if (!deployment) {
      return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
    }

    const workerEnabled = isDeploymentWorkerEnabled();
    let containerState: { exists: boolean; running: boolean } = { exists: false, running: false };
    if (workerEnabled && deployment.containerId) {
      containerState = await inspectContainerState(deployment.containerId).catch(() => ({
        exists: false,
        running: false,
      }));
    }

    return res.status(200).json({
      success: true,
      workerAvailable: workerEnabled,
      deployment: {
        id: deployment.id,
        projectId: deployment.projectId,
        status: deployment.status,
        containerId: deployment.containerId,
        hostPort: deployment.hostPort,
        internalPort: deployment.internalPort,
        localUrl: deployment.localUrl,
        isLive: deployment.project.liveDeploymentId === deployment.id && deployment.status === "RUNNING",
        containerRunning: workerEnabled ? containerState.running : deployment.status === "RUNNING",
      },
    });
  } catch (error) {
    console.error("Error fetching deployment runtime:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch deployment runtime status." });
  }
};

/**
 * GET /api/deployments/:deploymentId/runtime-logs
 * Retrieves bounded runtime logs (last 200 lines) from the running container with token redaction.
 */
export const getDeploymentRuntimeLogs = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    const deployment = await prisma.deployment.findFirst({
      where: {
        id: deploymentId,
        project: { userId },
      },
      select: { id: true, containerId: true, status: true },
    });

    if (!deployment) {
      return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
    }

    if (!isDeploymentWorkerEnabled()) {
      return res.status(200).json({
        success: true,
        workerAvailable: false,
        logs: [],
        status: deployment.status,
        message: "Container runtime logs are unavailable in API-only mode while the Docker runner runs remotely.",
      });
    }

    const containerName = `cloudforge-app-${deploymentId}`;
    const logs = await getContainerRuntimeLogs(containerName, 200).catch(() => []);

    return res.status(200).json({
      success: true,
      workerAvailable: true,
      logs,
      status: deployment.status,
    });
  } catch (error) {
    console.error("Error fetching runtime logs:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch runtime logs." });
  }
};

/**
 * POST /api/deployments/:deploymentId/stop
 * Gracefully stops a running application container.
 */
export const stopDeploymentHandler = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    const stopOutcome = await prisma.$transaction(async (tx) => {
      const claimStop = await tx.deployment.updateMany({
        where: {
          id: deploymentId,
          project: { userId },
          status: { in: ["RUNNING", "STARTING"] },
        },
        data: {
          status: "STOPPED",
          completedAt: new Date(),
        },
      });

      if (claimStop.count === 0) {
        const existing = await tx.deployment.findFirst({
          where: {
            id: deploymentId,
            project: { userId },
          },
          select: { id: true, status: true },
        });

        if (!existing) {
          return { outcome: "not_found" as const };
        }

        if (existing.status === "STOPPED") {
          return { outcome: "conflict" as const, status: existing.status };
        }

        return { outcome: "invalid_state" as const, status: existing.status };
      }

      const updated = await tx.deployment.findUnique({
        where: { id: deploymentId },
      });

      if (!updated) {
        return { outcome: "not_found" as const };
      }

      // Clear Project.liveDeploymentId ONLY when it still references this stopped deployment
      await tx.project.updateMany({
        where: {
          id: updated.projectId,
          liveDeploymentId: deploymentId,
        },
        data: {
          status: "stopped",
          liveDeploymentId: null,
        },
      });

      return { outcome: "stopped" as const, deployment: updated };
    }, { maxWait: 5000 });

    if (stopOutcome.outcome === "not_found") {
      return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
    }

    if (stopOutcome.outcome === "conflict") {
      return res.status(409).json({
        success: false,
        message: "Deployment is already stopped or status has changed.",
      });
    }

    if (stopOutcome.outcome === "invalid_state") {
      return res.status(400).json({
        success: false,
        message: `Cannot stop deployment in status ${stopOutcome.status}. Only RUNNING or STARTING deployments can be stopped.`,
      });
    }

    // Stop and remove container locally when worker execution is enabled
    if (isDeploymentWorkerEnabled()) {
      const containerName = `cloudforge-app-${deploymentId}`;
      await stopDockerContainer(containerName).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      message: "Deployment stopped successfully.",
      deployment: stopOutcome.deployment,
    });
  } catch (error) {
    console.error("Error stopping deployment:", error);
    return res.status(500).json({ success: false, message: "Failed to stop deployment." });
  }
};

/**
 * POST /api/deployments/:deploymentId/restart
 * Restarts a stopped or crashed deployment by reusing its cached Docker image when available.
 */
export const restartDeploymentHandler = async (
  req: AuthRequest,
  res: Response,
  options?: { inspectSizeOverride?: (tag: string) => Promise<number> }
) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const deploymentId = Array.isArray(req.params.deploymentId)
      ? req.params.deploymentId[0]
      : req.params.deploymentId;

    // Atomic state transition to QUEUED to persist restart intent durably in PostgreSQL
    const claimUpdate = await prisma.deployment.updateMany({
      where: {
        id: deploymentId,
        project: { userId, status: { not: "deleting" } },
        status: { in: ["STOPPED", "CRASHED"] },
      },
      data: {
        status: "QUEUED",
        errorMessage: null,
        exitCode: null,
        updatedAt: new Date(),
      },
    });

    if (claimUpdate.count === 0) {
      const deployment = await prisma.deployment.findFirst({
        where: {
          id: deploymentId,
          project: { userId },
        },
        select: { status: true, project: { select: { status: true } } },
      });

      if (!deployment) {
        return res.status(404).json({ success: false, message: "Deployment not found or access denied." });
      }

      if (deployment.project?.status === "deleting") {
        return res.status(409).json({
          success: false,
          message: "Cannot restart deployment while project is being deleted.",
        });
      }

      if (deployment.status !== "STOPPED" && deployment.status !== "CRASHED") {
        return res.status(400).json({
          success: false,
          message: `Cannot restart deployment in status ${deployment.status}. Only STOPPED or CRASHED deployments can be restarted.`,
        });
      }

      return res.status(409).json({
        success: false,
        message: "Deployment restart is already in progress or status has changed.",
      });
    }

    // Notify background worker pool to pick up the queued restart job
    deploymentWorker.notify();

    return res.status(202).json({
      success: true,
      message: "Deployment restart queued successfully.",
      deploymentId,
      status: "QUEUED",
    });
  } catch (error) {
    console.error("Error restarting deployment:", error);
    return res.status(500).json({ success: false, message: "Failed to restart deployment." });
  }
};
