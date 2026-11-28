import "../../utils/setupTestEnv";
import assert from "assert";
import { DeploymentWorker } from "../deployment.worker";
import { Deployment } from "@prisma/client";
import prisma from "../../lib/prisma";
import { dockerCleanupLimiter } from "../../utils/concurrency";

async function runTest() {
  console.log("Starting DeploymentWorker Concurrency & Race Condition Regression Tests...\n");

  const worker = new DeploymentWorker("test-worker-concurrency");

  try {
    // --------------------------------------------------------------------------
    // 1. Race condition around await claimNextDeployment()
    // --------------------------------------------------------------------------
    console.log("1. Testing concurrent processNext() calls during await claimNextDeployment()...");

    let activePipelines = 0;
    let maxObservedConcurrentPipelines = 0;
    let pipelineExecutionCount = 0;

    const mockDeployment: any = {
      id: "dep-mock-123",
      projectId: "proj-mock-123",
      status: "INITIALIZING",
      createdAt: new Date(),
    };

    // Simulate async DB query in claimNextDeployment with an intentional delay on first claim, then null for drain
    let hasClaimed = false;
    (worker as any).claimNextDeployment = async (): Promise<any> => {
      if (!hasClaimed) {
        hasClaimed = true;
        // Intentional delay to widen the race window
        await new Promise((resolve) => setTimeout(resolve, 60));
        return mockDeployment;
      }
      return null;
    };

    // Track active executions inside executePipeline
    (worker as any).executePipeline = async (_dep: Deployment): Promise<void> => {
      pipelineExecutionCount++;
      activePipelines++;
      if (activePipelines > maxObservedConcurrentPipelines) {
        maxObservedConcurrentPipelines = activePipelines;
      }
      assert.strictEqual(
        activePipelines,
        1,
        "CRITICAL: More than 1 pipeline is executing simultaneously on the same worker!"
      );
      // Simulate pipeline work
      await new Promise((resolve) => setTimeout(resolve, 30));
      activePipelines--;
    };

    // Trigger processNext, and while claimNextDeployment is in-flight, fire concurrent processNext and notify calls
    const p1 = worker.processNext();
    // Immediately attempt concurrent entry points while p1 is awaiting claimNextDeployment
    const p2 = worker.processNext();
    const p3 = worker.processNext();
    worker.notify();

    await Promise.all([p1, p2, p3]);

    // Give the drain iteration time to complete its check and find null
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.strictEqual(maxObservedConcurrentPipelines, 1, "Concurrency must never exceed 1");
    assert.strictEqual(pipelineExecutionCount, 1, "Exactly one pipeline execution should have occurred");
    assert.strictEqual((worker as any).isProcessing, false, "Worker isProcessing should be false after completion");
    console.log("   ✓ Worker successfully blocked concurrent executions during claimNextDeployment() await");
    console.log("   ✓ Maximum concurrent pipelines observed: " + maxObservedConcurrentPipelines);

    // --------------------------------------------------------------------------
    // 2. Recovery when claimNextDeployment throws
    // --------------------------------------------------------------------------
    console.log("\n2. Testing isProcessing reset when claimNextDeployment throws...");
    (worker as any).claimNextDeployment = async (): Promise<Deployment | null> => {
      throw new Error("Simulated DB connection failure in claim");
    };

    await worker.processNext();
    assert.strictEqual((worker as any).isProcessing, false, "isProcessing must be false after claim error");
    console.log("   ✓ isProcessing cleanly reset to false on claim exception");

    // --------------------------------------------------------------------------
    // 3. Recovery when claimNextDeployment returns null
    // --------------------------------------------------------------------------
    console.log("\n3. Testing isProcessing reset when claimNextDeployment returns null (no queued jobs)...");
    (worker as any).claimNextDeployment = async (): Promise<Deployment | null> => {
      return null;
    };

    await worker.processNext();
    assert.strictEqual((worker as any).isProcessing, false, "isProcessing must be false when no jobs found");
    console.log("   ✓ isProcessing cleanly reset to false when queue is empty");

    // --------------------------------------------------------------------------
    // 4. Worker continues processing subsequent jobs after errors / empty queue
    // --------------------------------------------------------------------------
    console.log("\n4. Testing worker can process subsequent jobs normally...");
    let secondJobProcessed = false;
    let secondClaimed = false;
    (worker as any).claimNextDeployment = async (): Promise<any> => {
      if (!secondClaimed) {
        secondClaimed = true;
        return { ...mockDeployment, id: "dep-mock-456" };
      }
      return null;
    };
    (worker as any).executePipeline = async (_dep: Deployment): Promise<void> => {
      secondJobProcessed = true;
    };

    await worker.processNext();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(secondJobProcessed, true, "Worker should process subsequent jobs");
    assert.strictEqual((worker as any).isProcessing, false, "Worker should finish with isProcessing false");
    console.log("   ✓ Worker correctly processed subsequent job and remained unstuck");

    // --------------------------------------------------------------------------
    // 5. Reconciler bounded concurrency (<= 4), error isolation & active/deleting protection
    // --------------------------------------------------------------------------
    console.log("\n5. Testing reconciler bounded concurrency (<=4), error isolation & protections...");
    const origExecuteRaw = prisma.$executeRaw.bind(prisma);
    const origDepFindMany = prisma.deployment.findMany.bind(prisma.deployment);
    const origDepUpdateMany = prisma.deployment.updateMany.bind(prisma.deployment);
    const origProjUpdateMany = prisma.project.updateMany.bind(prisma.project);
    const origAppendLog = (worker as any).appendSystemLog.bind(worker);

    try {
      (prisma as any).$executeRaw = async () => 1;
      (worker as any).appendSystemLog = async () => {};
      (prisma.project as any).updateMany = async () => ({ count: 1 });
      const crashedIds: string[] = [];
      (prisma.deployment as any).updateMany = async (args: any) => {
        if (args?.where?.id) crashedIds.push(args.where.id);
        return { count: 1 };
      };

      const runningDeps = Array.from({ length: 8 }, (_, i) => ({
        id: `dep-rec-${i}`,
        projectId: `proj-rec-${i}`,
        containerId: `c-${i}`,
        createdAt: new Date(),
        project: { liveDeploymentId: `dep-rec-${i}`, status: "running" },
      }));

      (prisma.deployment as any).findMany = async (args: any) => {
        if (args?.where?.status === "RUNNING") return runningDeps;
        // Orphan container status lookup: dep-orphan-active is active, dep-orphan-0..5 are STOPPED
        return [
          { id: "dep-orphan-active", status: "BUILDING", projectId: "proj-active" },
          ...Array.from({ length: 6 }, (_, i) => ({
            id: `dep-orphan-${i}`,
            status: "STOPPED",
            projectId: `proj-orphan-${i}`,
          })),
        ];
      };

      let activeInspects = 0;
      let maxInspectConcurrency = 0;
      const inspectedContainers: string[] = [];
      const inspectOverride = async (name: string) => {
        activeInspects++;
        maxInspectConcurrency = Math.max(maxInspectConcurrency, activeInspects);
        // Verify global limiter tracks active count <= 4
        assert.ok(dockerCleanupLimiter.getActiveCount() <= 4, "Global limiter must never exceed 4");
        inspectedContainers.push(name);
        await new Promise((r) => setTimeout(r, 25));
        activeInspects--;
        if (name === "cloudforge-app-dep-rec-2") {
          throw new Error("Simulated inspect error on dep-rec-2");
        }
        if (name === "cloudforge-app-dep-rec-5") {
          return { exists: false, running: false, exitCode: 137, oomKilled: false };
        }
        return { exists: true, running: true };
      };

      // Simulate active build abort for dep-orphan-active
      (worker as any).activeAborts.set("dep-orphan-active", new AbortController());

      let activeStops = 0;
      let maxStopConcurrency = 0;
      const stoppedContainers: string[] = [];
      const stopOverride = async (name: string) => {
        activeStops++;
        maxStopConcurrency = Math.max(maxStopConcurrency, activeStops);
        assert.ok(dockerCleanupLimiter.getActiveCount() <= 4, "Global limiter must never exceed 4 during stops");
        stoppedContainers.push(name);
        await new Promise((r) => setTimeout(r, 25));
        activeStops--;
        if (name === "cloudforge-app-dep-orphan-1") {
          throw new Error("Simulated stop error on dep-orphan-1");
        }
      };

      const listContainersOverride = async () => [
        { containerName: "cloudforge-app-dep-orphan-active", deploymentId: "dep-orphan-active", projectId: "proj-active", state: "running" },
        ...Array.from({ length: 6 }, (_, i) => ({
          containerName: `cloudforge-app-dep-orphan-${i}`,
          deploymentId: `dep-orphan-${i}`,
          projectId: `proj-orphan-${i}`,
          state: "exited",
        })),
      ];

      const transitioned = await worker.reconcileRunningDeployments(
        inspectOverride,
        undefined,
        listContainersOverride,
        stopOverride
      );

      assert.strictEqual(inspectedContainers.length, 8, "All 8 running deployments must be inspected despite 1 failure");
      assert.ok(maxInspectConcurrency >= 2 && maxInspectConcurrency <= 4, `Expected bounded inspect concurrency 2..4, got ${maxInspectConcurrency}`);
      assert.strictEqual(transitioned, 1, "Only dep-rec-5 should transition to CRASHED");
      assert.deepStrictEqual(crashedIds, ["dep-rec-5"]);

      assert.strictEqual(stoppedContainers.includes("cloudforge-app-dep-orphan-active"), false, "Active build container must never be stopped");
      assert.strictEqual(stoppedContainers.length, 6, "All 6 stopped orphan containers must be attempted despite 1 stop failure");
      assert.ok(maxStopConcurrency >= 2 && maxStopConcurrency <= 4, `Expected bounded stop concurrency 2..4, got ${maxStopConcurrency}`);
      console.log(`   ✓ Reconciler bounded concurrency verified (inspect=${maxInspectConcurrency}, stop=${maxStopConcurrency}, limit=4)`);
    } finally {
      (worker as any).activeAborts.delete("dep-orphan-active");
      (prisma as any).$executeRaw = origExecuteRaw;
      (prisma.deployment as any).findMany = origDepFindMany;
      (prisma.deployment as any).updateMany = origDepUpdateMany;
      (prisma.project as any).updateMany = origProjUpdateMany;
      (worker as any).appendSystemLog = origAppendLog;
    }

    console.log("\n==================================================================");
    console.log("  ALL DEPLOYMENT WORKER CONCURRENCY REGRESSION TESTS PASSED!      ");
    console.log("==================================================================");
  } finally {
    worker.stop();
  }
}

runTest().catch((err) => {
  console.error("Worker concurrency test failed:", err);
  process.exit(1);
});
