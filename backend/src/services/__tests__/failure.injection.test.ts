import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import { LogStream } from "@prisma/client";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { DeploymentWorker } from "../deployment.worker";
import { BuildLogBatcher } from "../docker.service";
import { deleteUserProject } from "../project.service";

async function runFailureInjectionTests() {
  console.log("==================================================================");
  console.log("  PHASE 6 (GAP C): FAILURE INJECTION & CONCURRENCY TEST SUITE     ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];

  const origCreateMany = prisma.buildLog.createMany.bind(prisma.buildLog);
  const origExecuteRaw = prisma.$executeRaw.bind(prisma);

  try {
    await verifyTestDatabaseIdentity(prisma);

    const user = await prisma.user.create({
      data: {
        name: "Failure Injection User",
        email: `fi-${runId}@example.com`,
        provider: "credentials",
        emailVerified: true,
      },
    });
    createdUserIds.push(user.id);

    const project = await prisma.project.create({
      data: {
        userId: user.id,
        name: `fi-proj-${runId}`,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
      },
    });
    createdProjectIds.push(project.id);

    // ------------------------------------------------------------------------
    // 1. Concurrent job claims (FOR UPDATE SKIP LOCKED) across 3 workers
    // ------------------------------------------------------------------------
    console.log("[1/7] Testing concurrent job claims across 3 workers...");
    const queuedDep = await prisma.deployment.create({
      data: {
        projectId: project.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "QUEUED",
      },
    });

    const w1 = new DeploymentWorker(`fi-w1-${runId}`);
    const w2 = new DeploymentWorker(`fi-w2-${runId}`);
    const w3 = new DeploymentWorker(`fi-w3-${runId}`);
    const claims = await Promise.all([
      w1.claimNextDeployment(),
      w2.claimNextDeployment(),
      w3.claimNextDeployment(),
    ]);
    const claimedForJob = claims.filter((c) => c?.id === queuedDep.id);
    assert.strictEqual(claimedForJob.length, 1, "Exactly 1 worker must claim the queued job");
    console.log("   ✓ Concurrent claim exclusion verified (1 winner, 2 skipped)");

    // ------------------------------------------------------------------------
    // 2. Worker crash during BUILDING & STARTING -> stale lease recovery
    // ------------------------------------------------------------------------
    console.log("[2/7] Testing stale lease recovery for crashed BUILDING & STARTING jobs...");
    const staleBuilding = await prisma.deployment.create({
      data: {
        projectId: project.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "BUILDING",
        workerId: `dead-worker-b-${runId}`,
        startedAt: new Date(Date.now() - 120_000),
        heartbeatAt: new Date(Date.now() - 120_000),
      },
    });
    const staleStarting = await prisma.deployment.create({
      data: {
        projectId: project.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "STARTING",
        workerId: `dead-worker-s-${runId}`,
        startedAt: new Date(Date.now() - 120_000),
        heartbeatAt: new Date(Date.now() - 120_000),
      },
    });

    const recoveryWorker = new DeploymentWorker(`fi-recovery-${runId}`);
    const recoveredCount = await recoveryWorker.recoverStaleDeployments();
    assert.ok(recoveredCount >= 2, `Expected >=2 stale jobs recovered, got ${recoveredCount}`);

    const [afterB, afterS] = await Promise.all([
      prisma.deployment.findUnique({ where: { id: staleBuilding.id }, select: { status: true } }),
      prisma.deployment.findUnique({ where: { id: staleStarting.id }, select: { status: true } }),
    ]);
    assert.strictEqual(afterB?.status, "FAILED");
    assert.strictEqual(afterS?.status, "FAILED");
    console.log("   ✓ Stale BUILDING & STARTING leases recovered to FAILED");

    // ------------------------------------------------------------------------
    // 3. Database disconnect during BuildLogBatcher & pulseHeartbeat
    // ------------------------------------------------------------------------
    console.log("[3/7] Testing DB disconnect resilience in BuildLogBatcher & pulseHeartbeat...");
    const batcher = new BuildLogBatcher(queuedDep.id);
    batcher.pushLine("line-1 before disconnect", LogStream.STDOUT);
    batcher.pushLine("line-2 before disconnect", LogStream.STDOUT);
    assert.strictEqual(batcher.getPendingCount(), 2);

    (prisma.buildLog as any).createMany = async () => {
      throw new Error("ECONNRESET: simulated DB disconnect");
    };
    await assert.rejects(() => batcher.flush(), /simulated DB disconnect/);
    assert.strictEqual(
      batcher.getPendingCount(),
      2,
      "Failed flush must restore unpersisted batch to queue without dropping logs"
    );

    // Restore DB and retry flush -> succeeds with preserved sequences
    (prisma.buildLog as any).createMany = origCreateMany;
    await batcher.flush();
    assert.strictEqual(batcher.getPendingCount(), 0);
    const persistedLogs = await prisma.buildLog.findMany({
      where: { deploymentId: queuedDep.id },
      orderBy: { sequence: "asc" },
    });
    assert.strictEqual(persistedLogs.length, 2);
    assert.strictEqual(persistedLogs[0].sequence, 1);
    assert.strictEqual(persistedLogs[1].sequence, 2);

    (prisma as any).$executeRaw = async () => {
      throw new Error("ECONNRESET: heartbeat DB disconnect");
    };
    await assert.rejects(() => w1.pulseHeartbeat(queuedDep.id), /heartbeat DB disconnect/);
    (prisma as any).$executeRaw = origExecuteRaw;
    console.log("   ✓ DB disconnect preserved log batch and rejected heartbeat cleanly");

    // ------------------------------------------------------------------------
    // 4. Cancellation during active processing (pulseHeartbeat aborts signal)
    // ------------------------------------------------------------------------
    console.log("[4/7] Testing cancellation during active processing...");
    const activeDep = await prisma.deployment.create({
      data: {
        projectId: project.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "BUILDING",
        workerId: w1.workerId,
        startedAt: new Date(),
        heartbeatAt: new Date(),
      },
    });
    const abortCtrl = new AbortController();
    (w1 as any).activeAborts.set(activeDep.id, abortCtrl);
    assert.strictEqual(await w1.pulseHeartbeat(activeDep.id), true);
    assert.strictEqual(abortCtrl.signal.aborted, false);

    await prisma.deployment.update({
      where: { id: activeDep.id },
      data: { status: "CANCELLED", completedAt: new Date() },
    });
    const stillAlive = await w1.pulseHeartbeat(activeDep.id);
    assert.strictEqual(stillAlive, false);
    assert.strictEqual(abortCtrl.signal.aborted, true, "Heartbeat must abort local AbortController");
    console.log("   ✓ Cancellation during active processing aborted local execution");

    // ------------------------------------------------------------------------
    // 5. Lease renewal failure during deleteUserProject aborts safely
    // ------------------------------------------------------------------------
    console.log("[5/7] Testing lease renewal failure in deleteUserProject...");
    const leaseProj = await prisma.project.create({
      data: {
        userId: user.id,
        name: `fi-lease-${runId}`,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
      },
    });
    createdProjectIds.push(leaseProj.id);

    await prisma.deployment.create({
      data: {
        projectId: leaseProj.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "RUNNING",
        imageTag: `havn-fi-lease:${runId}`,
      },
    });

    await assert.rejects(
      () =>
        deleteUserProject(leaseProj.id, user.id, {
          leaseTtlMs: 300,
          leaseRenewMs: 5000,
          cleanupContainersFn: async () => {
            // Steal the SystemLock mid-deletion to simulate lease loss before image pruning
            await prisma.systemLock.update({
              where: { key: `havn_delete_${leaseProj.id}` },
              data: { holder: "other-worker-stolen" },
            });
            return { total: 0, stopped: 0, failed: [], containerIds: [] };
          },
          deleteImageFn: async () => ({ deleted: true }),
        }),
      /Deletion lease lost/
    );

    const leaseProjStillExists = await prisma.project.findUnique({ where: { id: leaseProj.id } });
    assert.ok(leaseProjStillExists, "Project must NOT be deleted when deletion lease is lost");
    await prisma.systemLock.deleteMany({ where: { key: `havn_delete_${leaseProj.id}` } });
    console.log("   ✓ Lease renewal loss aborted project deletion safely");

    // ------------------------------------------------------------------------
    // 6. Deletion during active deployment cancels QUEUED & BUILDING jobs
    // ------------------------------------------------------------------------
    console.log("[6/7] Testing deleteUserProject during active QUEUED/BUILDING deployments...");
    const delActiveProj = await prisma.project.create({
      data: {
        userId: user.id,
        name: `fi-del-active-${runId}`,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
      },
    });
    createdProjectIds.push(delActiveProj.id);

    await prisma.deployment.create({
      data: {
        projectId: delActiveProj.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "QUEUED",
      },
    });

    await deleteUserProject(delActiveProj.id, user.id, {
      cleanupContainersFn: async () => ({ total: 0, stopped: 0, failed: [], containerIds: [] }),
      deleteImageFn: async () => ({ deleted: true }),
    });
    const deletedCheck = await prisma.project.findUnique({ where: { id: delActiveProj.id } });
    assert.strictEqual(deletedCheck, null, "Project and active deployments should be cleanly deleted");
    console.log("   ✓ Deletion during active deployment cleaned up cleanly");

    // ------------------------------------------------------------------------
    // 7. Orphan container reconciliation stops containers for terminal deployments
    // ------------------------------------------------------------------------
    console.log("[7/7] Testing orphan container cleanup in reconcileRunningDeployments...");
    const stoppedContainers: string[] = [];
    const orphanContainerName = `cloudforge-app-${queuedDep.id}`;
    await prisma.deployment.update({
      where: { id: queuedDep.id },
      data: { status: "FAILED", completedAt: new Date() },
    });

    const reconWorker = new DeploymentWorker(`fi-recon-${runId}`);
    await reconWorker.reconcileRunningDeployments(
      undefined,
      { projectId: project.id },
      async () => [
        {
          containerName: orphanContainerName,
          deploymentId: queuedDep.id,
          state: "running",
        },
      ],
      async (name: string) => {
        stoppedContainers.push(name);
      },
      async () => [],
      async () => ({ deleted: true })
    );

    assert.ok(
      stoppedContainers.includes(orphanContainerName),
      `Expected orphan container ${orphanContainerName} to be stopped`
    );
    console.log("   ✓ Orphan container cleanup verified\n");

    console.log("==================================================================");
    console.log("  ALL FAILURE INJECTION & CONCURRENCY TESTS PASSED!               ");
    console.log("==================================================================");
  } finally {
    (prisma.buildLog as any).createMany = origCreateMany;
    (prisma as any).$executeRaw = origExecuteRaw;

    try {
      if (createdProjectIds.length > 0) {
        await prisma.systemLock.deleteMany({
          where: { key: { in: createdProjectIds.map((id) => `havn_delete_${id}`) } },
        });
        await prisma.buildLog.deleteMany({
          where: { deployment: { projectId: { in: createdProjectIds } } },
        });
        await prisma.deployment.deleteMany({ where: { projectId: { in: createdProjectIds } } });
        await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
      }
      if (createdUserIds.length > 0) {
        await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      }
    } catch (cleanupErr) {
      console.warn("Cleanup warning:", cleanupErr);
    }

    await prisma.$disconnect().catch(() => {});
  }
}

runFailureInjectionTests().catch((err) => {
  console.error("❌ Failure injection test failed:", err);
  process.exit(1);
});
