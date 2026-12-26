import crypto from "crypto";
import prisma from "../lib/prisma";
import {
  deleteDockerImage,
  cleanupProjectContainers,
  DeleteDockerImageResult,
  CleanupProjectContainersResult,
} from "./docker.service";
import { deploymentWorker, isDeploymentWorkerEnabled } from "./deployment.worker";
import {
  DEFAULT_DOCKER_CLEANUP_CONCURRENCY,
  dockerCleanupLimiter,
  runWithConcurrencyLimit,
} from "../utils/concurrency";

export interface CreateProjectInput {
  name: string;
  description?: string;
  repositoryName?: string;
  repositoryUrl?: string;
  branch?: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  repositoryName?: string;
  repositoryUrl?: string;
  branch?: string;
}

export const createProject = async (userId: string, data: CreateProjectInput) => {
  return await prisma.project.create({
    data: {
      name: data.name,
      description: data.description,
      repositoryName: data.repositoryName,
      repositoryUrl: data.repositoryUrl,
      branch: data.branch ?? "main",
      status: "idle",
      userId,
    },
  });
};

export const getUserProjects = async (userId: string) => {
  const projects = await prisma.project.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    include: {
      _count: {
        select: { deployments: true },
      },
      deployments: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: {
          id: true,
          status: true,
          branch: true,
          commitSha: true,
          commitMsg: true,
          imageTag: true,
          createdAt: true,
          completedAt: true,
          containerId: true,
          hostPort: true,
          internalPort: true,
          localUrl: true,
        },
      },
    },
  });

  const missingLiveIds = projects
    .map((p) => p.liveDeploymentId)
    .filter(
      (id): id is string =>
        Boolean(id && !projects.some((pr) => pr.deployments[0]?.id === id))
    );

  const liveDeployments = missingLiveIds.length > 0
    ? await prisma.deployment.findMany({
        where: { id: { in: missingLiveIds } },
        select: {
          id: true,
          status: true,
          branch: true,
          commitSha: true,
          commitMsg: true,
          imageTag: true,
          createdAt: true,
          completedAt: true,
          containerId: true,
          hostPort: true,
          internalPort: true,
          localUrl: true,
        },
      })
    : [];

  const liveMap = new Map(liveDeployments.map((d) => [d.id, d]));

  return projects.map((project) => {
    const latest = project.deployments[0] || null;
    const live = project.liveDeploymentId
      ? (latest && latest.id === project.liveDeploymentId ? latest : liveMap.get(project.liveDeploymentId) || null)
      : null;

    return {
      id: project.id,
      name: project.name,
      description: project.description,
      repositoryName: project.repositoryName,
      repositoryUrl: project.repositoryUrl,
      branch: project.branch,
      status: project.status,
      userId: project.userId,
      liveDeploymentId: project.liveDeploymentId,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      deploymentsCount: project._count.deployments,
      latestDeployment: latest,
      liveDeployment: live,
    };
  });
};

export const getUserProjectById = async (id: string, userId: string) => {
  const project = await prisma.project.findFirst({
    where: {
      id,
      userId,
    },
    include: {
      _count: {
        select: { deployments: true },
      },
      deployments: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: {
          id: true,
          status: true,
          branch: true,
          commitSha: true,
          commitMsg: true,
          imageTag: true,
          createdAt: true,
          completedAt: true,
          containerId: true,
          hostPort: true,
          internalPort: true,
          localUrl: true,
        },
      },
    },
  });

  if (!project) {
    return null;
  }

  const latest = project.deployments[0] || null;
  let live = null;
  if (project.liveDeploymentId) {
    if (latest && latest.id === project.liveDeploymentId) {
      live = latest;
    } else {
      live = await prisma.deployment.findUnique({
        where: { id: project.liveDeploymentId },
        select: {
          id: true,
          status: true,
          branch: true,
          commitSha: true,
          commitMsg: true,
          imageTag: true,
          createdAt: true,
          completedAt: true,
          containerId: true,
          hostPort: true,
          internalPort: true,
          localUrl: true,
        },
      });
    }
  }

  return {
    id: project.id,
    name: project.name,
    description: project.description,
    repositoryName: project.repositoryName,
    repositoryUrl: project.repositoryUrl,
    branch: project.branch,
    status: project.status,
    userId: project.userId,
    liveDeploymentId: project.liveDeploymentId,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    deploymentsCount: project._count.deployments,
    latestDeployment: latest,
    liveDeployment: live,
  };
};

export const updateUserProject = async (
  id: string,
  userId: string,
  data: UpdateProjectInput
) => {
  const project = await prisma.project.findFirst({
    where: { id, userId },
  });

  if (!project) {
    return null;
  }

  return await prisma.project.update({
    where: { id },
    data: {
      ...(data.name !== undefined && { name: data.name }),
      ...(data.description !== undefined && { description: data.description }),
      ...(data.repositoryName !== undefined && { repositoryName: data.repositoryName }),
      ...(data.repositoryUrl !== undefined && { repositoryUrl: data.repositoryUrl }),
      ...(data.branch !== undefined && { branch: data.branch }),
    },
  });
};

const DEFAULT_DELETION_LEASE_TTL_MS = 60_000;

export interface DeleteProjectOptions {
  cleanupContainersFn?: (projectId: string) => Promise<CleanupProjectContainersResult>;
  deleteImageFn?: (imageTag: string) => Promise<DeleteDockerImageResult>;
  concurrency?: number;
  workerIdleTimeoutMs?: number;
  leaseTtlMs?: number;
  leaseRenewMs?: number;
  onLeaseRenewed?: (holder: string) => void;
}

async function verifyDeletionLeaseOwnership(lockKey: string, holderToken: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ valid: boolean }>>`
    SELECT ("holder" = ${holderToken} AND "expiresAt" >= NOW()) AS "valid"
    FROM "SystemLock"
    WHERE "key" = ${lockKey};
  `;
  if (!rows || rows.length === 0) {
    return false;
  }
  return Boolean(rows[0].valid);
}

export const deleteUserProject = async (
  id: string,
  userId: string,
  options?: DeleteProjectOptions
) => {
  const lockKey = `havn_delete_${id}`;
  const holderToken = `delete-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  const leaseTtlMs = Math.max(200, options?.leaseTtlMs ?? DEFAULT_DELETION_LEASE_TTL_MS);
  const leaseRenewMs = Math.max(50, options?.leaseRenewMs ?? Math.floor(leaseTtlMs / 3));

  // 1. Atomic deletion fence + durable SystemLock lease under Project FOR UPDATE lock
  const fence = await prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string; name: string; status: string }>
      >`
        SELECT "id", "name", "status"
        FROM "Project"
        WHERE "id" = ${id} AND "userId" = ${userId}
        FOR UPDATE;
      `;

      if (!rows || rows.length === 0) {
        return { kind: "not_found" as const };
      }

      const proj = rows[0];

      const lockRows = await tx.$executeRaw`
        INSERT INTO "SystemLock" ("key", "holder", "acquiredAt", "expiresAt", "updatedAt")
        VALUES (${lockKey}, ${holderToken}, clock_timestamp(), clock_timestamp() + (${leaseTtlMs} * INTERVAL '1 millisecond'), clock_timestamp())
        ON CONFLICT ("key") DO UPDATE
        SET "holder" = ${holderToken},
            "acquiredAt" = clock_timestamp(),
            "expiresAt" = clock_timestamp() + (${leaseTtlMs} * INTERVAL '1 millisecond'),
            "updatedAt" = clock_timestamp()
        WHERE "SystemLock"."expiresAt" < clock_timestamp();
      `;

      if (lockRows === 0) {
        return { kind: "already_deleting" as const };
      }

      await tx.project.update({
        where: { id },
        data: { status: "deleting", liveDeploymentId: null },
      });

      // Cancel QUEUED deployments so claimNextDeployment skips them
      await tx.$executeRaw`
        UPDATE "Deployment"
        SET
          "status" = 'CANCELLED'::"DeploymentStatus",
          "completedAt" = NOW(),
          "errorMessage" = 'Project deleted by user.',
          "updatedAt" = NOW()
        WHERE "projectId" = ${id}
          AND "status" = 'QUEUED'::"DeploymentStatus";
      `;

      // Cancel active in-flight deployments and collect IDs for local abort signaling
      const activeCancelled = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE "Deployment"
        SET
          "status" = 'CANCELLED'::"DeploymentStatus",
          "completedAt" = NOW(),
          "errorMessage" = 'Project deleted by user.',
          "updatedAt" = NOW()
        WHERE "projectId" = ${id}
          AND "status" IN ('INITIALIZING'::"DeploymentStatus", 'BUILDING'::"DeploymentStatus", 'STARTING'::"DeploymentStatus")
        RETURNING "id";
      `;

      return {
        kind: "proceed" as const,
        project: { id: proj.id, name: proj.name, status: proj.status },
        activeCancelledIds: activeCancelled.map((r) => r.id),
      };
    },
    { maxWait: 5000, timeout: 10000 }
  );

  if (fence.kind !== "proceed") {
    return null;
  }

  let leaseLost = false;
  let activeRenewPromise: Promise<void> | null = null;
  const triggerLeaseRenewal = () => {
    if (leaseLost || activeRenewPromise) return;
    activeRenewPromise = prisma.$executeRaw`
      UPDATE "SystemLock"
      SET "expiresAt" = clock_timestamp() + (${leaseTtlMs} * INTERVAL '1 millisecond'),
          "updatedAt" = clock_timestamp()
      WHERE "key" = ${lockKey}
        AND "holder" = ${holderToken}
        AND "expiresAt" >= clock_timestamp();
    `
      .then((updatedCount) => {
        if (updatedCount === 0) {
          leaseLost = true;
        } else {
          options?.onLeaseRenewed?.(holderToken);
        }
      })
      .catch(() => {
        // Transient renewal failure handled by explicit verifyDeletionLeaseOwnership checks
      })
      .finally(() => {
        activeRenewPromise = null;
      });
  };
  const renewTimer = setInterval(triggerLeaseRenewal, leaseRenewMs);
  renewTimer.unref?.();

  try {
    // 2. Abort active local worker pipelines (if running in-process) and wait briefly for settlement
    if (isDeploymentWorkerEnabled()) {
      deploymentWorker.abortProjectDeployments(id, fence.activeCancelledIds);
      await deploymentWorker.waitForProjectIdle(id, options?.workerIdleTimeoutMs ?? 5000);

      if (activeRenewPromise) await activeRenewPromise;
      if (leaseLost || !(await verifyDeletionLeaseOwnership(lockKey, holderToken))) {
        leaseLost = true;
        throw new Error(`Deletion lease lost for project ${id} before Docker cleanup.`);
      }

      // Snapshot stable post-settlement deployment imageTags
      const projectDeployments = await prisma.deployment.findMany({
        where: {
          projectId: id,
          imageTag: { not: null },
        },
        select: { imageTag: true },
      });

      const uniqueImageTags = Array.from(
        new Set(
          projectDeployments
            .map((d) => d.imageTag)
            .filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
        )
      );

      const cleanupContainers = options?.cleanupContainersFn || cleanupProjectContainers;
      const deleteImage = options?.deleteImageFn || deleteDockerImage;
      const concurrency = options?.concurrency ?? DEFAULT_DOCKER_CLEANUP_CONCURRENCY;

      // 3. Stop/remove project containers (bounded, global semaphore) AND batch-query cross-project image refs.
      const [containerCleanupResult, sharedImageRefs] = await Promise.all([
        cleanupContainers(id).catch((err) => {
          console.warn(`[ProjectService] Could not cleanup containers for project ${id}:`, err);
          return { containerIds: [], failed: [{ containerId: "*", error: String(err) }] };
        }),
        uniqueImageTags.length > 0
          ? prisma.deployment.findMany({
              where: {
                imageTag: { in: uniqueImageTags },
                projectId: { not: id },
              },
              select: { imageTag: true },
              distinct: ["imageTag"],
            })
          : Promise.resolve([]),
      ]);

      if (containerCleanupResult.failed.length > 0) {
        console.warn(
          `[ProjectService] ${containerCleanupResult.failed.length} container cleanup failure(s) for project ${id}:`,
          containerCleanupResult.failed
        );
      }

      if (activeRenewPromise) await activeRenewPromise;
      if (leaseLost || !(await verifyDeletionLeaseOwnership(lockKey, holderToken))) {
        leaseLost = true;
        throw new Error(`Deletion lease lost for project ${id} before image pruning.`);
      }

      const sharedTagSet = new Set(
        sharedImageRefs.map((r) => r.imageTag).filter((t): t is string => Boolean(t))
      );
      const prunableImageTags = uniqueImageTags.filter((tag) => !sharedTagSet.has(tag));

      if (prunableImageTags.length > 0) {
        const imageResults = await runWithConcurrencyLimit(
          prunableImageTags,
          concurrency,
          (tag) => deleteImage(tag),
          dockerCleanupLimiter
        );
        const failedImages: Array<{ tag: string; error: string }> = [];
        for (let i = 0; i < imageResults.length; i++) {
          const res = imageResults[i];
          if (res.status === "rejected") {
            failedImages.push({ tag: prunableImageTags[i], error: String(res.reason) });
          } else if (!res.value.deleted && !res.value.notFound && res.value.error) {
            failedImages.push({ tag: prunableImageTags[i], error: res.value.error });
          }
        }
        if (failedImages.length > 0) {
          console.warn(
            `[ProjectService] ${failedImages.length} image prune failure(s) for project ${id}:`,
            failedImages
          );
        }
      }
    }

    if (leaseLost || !(await verifyDeletionLeaseOwnership(lockKey, holderToken))) {
      leaseLost = true;
      throw new Error(`Deletion lease lost for project ${id} before final database deletion.`);
    }

    // 4. Idempotent deletion: returns null if another process already removed the row
    const deleted = await prisma.project.deleteMany({
      where: { id, userId },
    });

    if (deleted.count === 0) {
      return null;
    }

    return fence.project;
  } finally {
    clearInterval(renewTimer);
    // Conditional release: never delete or overwrite a newer owner's lease
    await prisma.$executeRaw`
      DELETE FROM "SystemLock"
      WHERE "key" = ${lockKey} AND "holder" = ${holderToken};
    `.catch(() => {});
  }
};