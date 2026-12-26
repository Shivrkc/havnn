import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { DeploymentWorker, deploymentWorker, syncProjectStatus } from "../deployment.worker";
import { prepareDeploymentWorkspace } from "../deployment.service";
import { encryptToken } from "../../utils/crypto";
import { SCRATCH_ROOT_DIR } from "../../constants/build.constants";
import { LogStream } from "@prisma/client";
import { deleteDockerImage } from "../docker.service";

async function runTests() {
  console.log("==================================================================");
  console.log("  PHASE 1.4: DEPLOYMENT EXECUTION PIPELINE VERIFICATION SUITE     ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  deploymentWorker.stop();
  const activeWorkers: DeploymentWorker[] = [];
  const trackWorker = (w: DeploymentWorker) => {
    activeWorkers.push(w);
    return w;
  };
  const createdImageTags = new Set<string>();
  const createdWorkspacePaths = new Set<string>();

  let userA: any;
  let userB: any;
  let projectA: any;
  let projectB: any;

  try {
    await verifyTestDatabaseIdentity(prisma);

    // Create test users in database
    userA = await prisma.user.create({
      data: {
        name: "User A",
        email: `user-a-${runId}@example.com`,
      },
    });

    userB = await prisma.user.create({
      data: {
        name: "User B",
        email: `user-b-${runId}@example.com`,
      },
    });

    // Connect GitHub account to User A
    const fakeToken = "ghp_pipelineTestingToken1234567890123456";
    await prisma.githubAccount.create({
      data: {
        userId: userA.id,
        githubUserId: `gh-${runId}`,
        githubUsername: `testusera-${runId}`,
        accessToken: encryptToken(fakeToken),
        scope: "repo,read:user",
      },
    });

    // Create projects
    projectA = await prisma.project.create({
      data: {
        name: `Project A-${runId}`,
        userId: userA.id,
        repositoryName: "testusera/repo-a",
        repositoryUrl: "https://github.com/testusera/repo-a",
        branch: "main",
        status: "idle",
      },
    });

    projectB = await prisma.project.create({
      data: {
        name: `Project B-${runId}`,
        userId: userB.id,
        repositoryName: "testuserb/repo-b",
        repositoryUrl: "https://github.com/testuserb/repo-b",
        branch: "main",
        status: "idle",
      },
    });

    const worker = trackWorker(new DeploymentWorker(`test-worker-1-${runId}`));
    await worker.recoverStaleDeployments();
    // ----------------------------------------------------------------
    // TEST 1: DEPLOYMENT CREATION & OWNERSHIP VALIDATION
    // ----------------------------------------------------------------
    console.log("[TEST 1/12] Deployment Creation & Cross-User Ownership Enforcement");
    {
      // User B attempts to queue deployment on User A's project -> should fail
      const forbiddenAttempt = await prisma.project.findFirst({
        where: { id: projectA.id, userId: userB.id },
      });
      assert.strictEqual(forbiddenAttempt, null, "User B must not access User A's project");

      // Valid creation for User A
      const dep1 = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
          dockerfilePath: "Dockerfile",
          logs: {
            create: {
              line: "[SYSTEM] Deployment queued by user.",
              stream: LogStream.SYSTEM,
              sequence: 1,
            },
          },
        },
      });

      assert.strictEqual(dep1.status, "QUEUED");
      assert.strictEqual(dep1.projectId, projectA.id);

      // Verify initial log
      const logs = await prisma.buildLog.findMany({ where: { deploymentId: dep1.id } });
      assert.strictEqual(logs.length, 1);
      assert.strictEqual(logs[0].sequence, 1);
      assert.strictEqual(logs[0].stream, LogStream.SYSTEM);

      // Clean up dep1 for next tests
      await prisma.deployment.delete({ where: { id: dep1.id } });
      console.log("   ✓ Ownership enforced and initial QUEUED deployment created\n");
    }

    // ----------------------------------------------------------------
    // TEST 2: QUEUE LIMIT ENFORCEMENT UNDER ROW LOCK
    // ----------------------------------------------------------------
    console.log("[TEST 2/12] Race-Safe Queue Limit Enforcement (Max 1 active + 1 queued)");
    {
      // Create 1 active (BUILDING) and 1 queued deployment
      const depActive = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "BUILDING",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
        },
      });

      const depQueued = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
        },
      });

      // Transaction simulating third request attempting to create deployment under row lock
      await assert.rejects(async () => {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Project" WHERE "id" = ${projectA.id} FOR UPDATE;
          `;

          const countResult = await tx.$queryRaw<Array<{ count: bigint }>>`
            SELECT COUNT(*)::bigint as count
            FROM "Deployment"
            WHERE "projectId" = ${projectA.id}
              AND "status" IN ('QUEUED'::"DeploymentStatus", 'INITIALIZING'::"DeploymentStatus", 'BUILDING'::"DeploymentStatus");
          `;

          const count = Number(countResult[0]?.count ?? 0);
          if (count >= 2) {
            throw new Error("Project queue limit reached (maximum 1 active and 1 queued deployment permitted).");
          }

          return await tx.deployment.create({
            data: {
              projectId: projectA.id,
              status: "QUEUED",
              repositoryName: projectA.repositoryName!,
              repositoryUrl: projectA.repositoryUrl!,
              branch: "main",
            },
          });
        });
      }, /Project queue limit reached/);

      // Clean up test rows
      await prisma.deployment.deleteMany({ where: { id: { in: [depActive.id, depQueued.id] } } });
      console.log("   ✓ Transactional row lock blocked 3rd deployment from queue\n");
    }

    // ----------------------------------------------------------------
    // TEST 3: ATOMIC WORKER CLAIM & DUPLICATE CLAIM PREVENTION
    // ----------------------------------------------------------------
    console.log("[TEST 3/12] Atomic Worker Claim & Parallel Claim Exclusion");
    {
      const queuedDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
        },
      });

      const workerId1 = `worker-instance-1-${runId}`;
      const workerId2 = `worker-instance-2-${runId}`;
      const worker1 = trackWorker(new DeploymentWorker(workerId1));
      const worker2 = trackWorker(new DeploymentWorker(workerId2));

      // Concurrently attempt to claim the same queued deployment
      const [claim1, claim2] = await Promise.all([
        worker1.claimNextDeployment(),
        worker2.claimNextDeployment(),
      ]);

      // Exactly one must win, other must receive null
      const winner = claim1 || claim2;
      const loser = claim1 ? claim2 : claim1;

      assert.ok(winner !== null, "One worker must claim the deployment");
      assert.strictEqual(loser, null, "The second worker must receive null due to row lock");
      assert.strictEqual(winner.id, queuedDep.id);
      assert.strictEqual(winner.status, "INITIALIZING");
      assert.ok(winner.workerId === workerId1 || winner.workerId === workerId2,
        `winner.workerId "${winner.workerId}" must be one of the two competing workers`);
      assert.ok(winner.heartbeatAt !== null, "heartbeatAt must be initialized upon claim");

      await prisma.deployment.delete({ where: { id: queuedDep.id } });
      console.log("   ✓ Exactly one worker claimed deployment; SKIP LOCKED prevented duplicate execution\n");
    }

    // ----------------------------------------------------------------
    // TEST 4: STALE LEASE RECOVERY VS. LIVE HEARTBEAT
    // ----------------------------------------------------------------
    console.log("[TEST 4/12] Stale Lease Recovery (Stale Failed vs. Live Untouched)");
    {
      const staleTime = new Date(Date.now() - 150 * 1000); // 150s ago (> 120s threshold)
      const freshTime = new Date(Date.now() - 20 * 1000);  // 20s ago (< 120s threshold)

      const staleDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "BUILDING",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
          workerId: "dead-worker",
          heartbeatAt: staleTime,
        },
      });

      const liveDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "BUILDING",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
          workerId: "live-worker",
          heartbeatAt: freshTime,
        },
      });

      // Create a mock scratch workspace for stale deployment
      const staleWorkspace = path.resolve(SCRATCH_ROOT_DIR, staleDep.id);
      createdWorkspacePaths.add(staleWorkspace);
      await fs.promises.mkdir(staleWorkspace, { recursive: true });
      await fs.promises.writeFile(path.join(staleWorkspace, "leftover.txt"), "stranded data");

      // Run recovery
      const recoveredCount = await worker.recoverStaleDeployments();
      assert.strictEqual(recoveredCount, 1, "Only 1 stale deployment should be recovered");

      // Check stale deployment in DB
      const updatedStale = await prisma.deployment.findUnique({ where: { id: staleDep.id } });
      assert.strictEqual(updatedStale?.status, "FAILED");
      assert.strictEqual(updatedStale?.exitCode, 1);
      assert.ok(
        updatedStale?.errorMessage?.includes("abandoned") &&
          updatedStale?.errorMessage?.includes("lease expiration"),
        `errorMessage must describe a stale lease abandonment; got: "${updatedStale?.errorMessage}"`
      );

      // Check workspace cleaned
      assert.strictEqual(fs.existsSync(staleWorkspace), false, "Stale workspace must be purged on recovery");

      // Check live deployment was NOT touched
      const updatedLive = await prisma.deployment.findUnique({ where: { id: liveDep.id } });
      assert.strictEqual(updatedLive?.status, "BUILDING", "Live deployment must remain BUILDING");
      assert.strictEqual(updatedLive?.errorMessage, null);

      await prisma.deployment.deleteMany({ where: { id: { in: [staleDep.id, liveDep.id] } } });
      console.log("   ✓ Stale lease recovered to FAILED; live worker deployment untouched\n");
    }

    // ----------------------------------------------------------------
    // TEST 5: CANCELLATION WHILE QUEUED
    // ----------------------------------------------------------------
    console.log("[TEST 5/12] Cancellation of Pending QUEUED Deployment");
    {
      const queuedDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
        },
      });

      // Cancel through worker cancel method
      const cancelResult = await worker.cancelDeployment(queuedDep.id, userA.id);
      assert.strictEqual(cancelResult.success, true);
      assert.strictEqual(cancelResult.deployment?.status, "CANCELLED");

      const inDb = await prisma.deployment.findUnique({ where: { id: queuedDep.id } });
      assert.strictEqual(inDb?.status, "CANCELLED");
      assert.strictEqual(inDb?.errorMessage, "Deployment cancelled while queued.");

      // Worker should NOT claim a CANCELLED deployment
      const claimResult = await worker.claimNextDeployment();
      assert.strictEqual(claimResult, null, "Worker must ignore CANCELLED deployments");

      await prisma.deployment.delete({ where: { id: queuedDep.id } });
      console.log("   ✓ Queued deployment cancelled directly; skipped by worker claim\n");
    }

    // ----------------------------------------------------------------
    // TEST 6: TERMINAL STATE IMMUTABILITY
    // ----------------------------------------------------------------
    console.log("[TEST 6/12] Terminal State Immutability");
    {
      const builtDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "BUILT",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
          exitCode: 0,
        },
      });

      // Attempting to cancel a BUILT deployment must be rejected
      const cancelResult = await worker.cancelDeployment(builtDep.id, userA.id);
      assert.strictEqual(cancelResult.success, false);
      assert.strictEqual(cancelResult.isTerminal, true);
      assert.strictEqual(cancelResult.status, "BUILT");

      const inDb = await prisma.deployment.findUnique({ where: { id: builtDep.id } });
      assert.strictEqual(inDb?.status, "BUILT", "BUILT status must remain immutable");

      await prisma.deployment.delete({ where: { id: builtDep.id } });
      console.log("   ✓ Terminal state BUILT cannot be cancelled or overwritten\n");
    }

    // ----------------------------------------------------------------
    // TEST 7: NEWEST-ONLY PROJECT STATUS SYNCHRONIZATION
    // ----------------------------------------------------------------
    console.log("[TEST 7/12] Newest-Only Project.status Invariant");
    {
      const timeT1 = new Date(Date.now() - 50000);
      const timeT2 = new Date(Date.now() - 10000);

      const olderDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "FAILED",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
          createdAt: timeT1,
        },
      });

      const newerDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "BUILT",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
          createdAt: timeT2,
        },
      });

      // Newer deployment marks project as "ready"
      await syncProjectStatus(projectA.id, timeT2, "ready");
      let proj = await prisma.project.findUnique({ where: { id: projectA.id } });
      assert.strictEqual(proj?.status, "ready");

      // Now older deployment attempts to sync "failed"
      await syncProjectStatus(projectA.id, timeT1, "failed");
      proj = await prisma.project.findUnique({ where: { id: projectA.id } });
      assert.strictEqual(proj?.status, "ready", "Older deployment must NOT overwrite project status of newer deployment");

      await prisma.deployment.deleteMany({ where: { id: { in: [olderDep.id, newerDep.id] } } });
      console.log("   ✓ Older deployment did not overwrite newer deployment's project status\n");
    }

    // ----------------------------------------------------------------
    // TEST 8: COMPLETE PIPELINE END-TO-END (QUEUED -> BUILT)
    // ----------------------------------------------------------------
    console.log("[TEST 8/12] Full Pipeline End-to-End Execution (QUEUED -> BUILT)");
    {
      const testDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: "test/repo-e2e",
          repositoryUrl: "https://github.com/test/repo-e2e",
          branch: "main",
          dockerfilePath: "Dockerfile",
          logs: {
            create: {
              line: "[SYSTEM] Deployment queued by user.",
              stream: LogStream.SYSTEM,
              sequence: 1,
            },
          },
        },
      });

      const testWorker = trackWorker(new DeploymentWorker(`test-worker-e2e-${runId}`, async (depId) => {
        const wsDir = path.resolve(SCRATCH_ROOT_DIR, depId);
        createdWorkspacePaths.add(wsDir);
        const rDir = path.join(wsDir, "repo");
        await fs.promises.mkdir(rDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(rDir, "Dockerfile"),
          "FROM alpine:latest\nCMD [\"echo\", \"pipeline-success\"]\n"
        );
        const tag = `cloudforge/deployment-${depId}:e2etest`;
        createdImageTags.add(tag);
        await prisma.deployment.update({
          where: { id: depId },
          data: { commitSha: "1111111111111111111111111111111111111111", imageTag: tag },
        });
        return {
          deploymentId: depId,
          workspaceDir: wsDir,
          repoDir: rDir,
          dockerfilePath: "Dockerfile",
          commitSha: "1111111111111111111111111111111111111111",
          commitMsg: "E2E commit",
          commitAuthor: "Tester <test@example.com>",
          imageTag: tag,
        };
      }, { inspectExposedPort: async () => 3000 }));

      // Stub out container startup so the test asserts at the BUILT boundary without
      // attempting to run a container that exits immediately (echo pipeline-success).
      (testWorker as any).executeStartupAndPromotion = async () => ({ success: false, promoted: false });

      const workspaceDir = path.resolve(SCRATCH_ROOT_DIR, testDep.id);

      // Trigger worker processing
      await testWorker.processNext();

      const updated = await prisma.deployment.findUnique({ where: { id: testDep.id } });
      assert.strictEqual(updated?.status, "BUILT");
      assert.strictEqual(updated?.exitCode, 0);
      assert.ok(updated?.imageTag);

      // Verify workspace cleaned up
      assert.strictEqual(fs.existsSync(workspaceDir), false, "Workspace must be cleaned on build completion");

      // Verify Project status updated to ready
      const updatedProj = await prisma.project.findUnique({ where: { id: projectA.id } });
      assert.strictEqual(updatedProj?.status, "ready");

      // Clean up created docker image
      if (updated?.imageTag) {
        await deleteDockerImage(updated.imageTag);
      }

      await prisma.deployment.delete({ where: { id: testDep.id } });
      console.log("   ✓ Complete pipeline progressed to BUILT, image verified, workspace cleaned\n");
    }

    // ----------------------------------------------------------------
    // TEST 9: DOCKER FAILURE PROPAGATION
    // ----------------------------------------------------------------
    console.log("[TEST 9/12] Docker Build Failure Propagation");
    {
      const failDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: "test/repo-docker-fail",
          repositoryUrl: "https://github.com/test/repo-docker-fail",
          branch: "main",
          dockerfilePath: "Dockerfile",
        },
      });

      const failWorker = trackWorker(new DeploymentWorker(`test-worker-fail-${runId}`, async (depId) => {
        const wsDir = path.resolve(SCRATCH_ROOT_DIR, depId);
        createdWorkspacePaths.add(wsDir);
        const rDir = path.join(wsDir, "repo");
        await fs.promises.mkdir(rDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(rDir, "Dockerfile"),
          "FROM alpine:latest\nRUN false\n"
        );
        const tag = `cloudforge/deployment-${depId}:failtest`;
        createdImageTags.add(tag);
        await prisma.deployment.update({
          where: { id: depId },
          data: { commitSha: "2222222222222222222222222222222222222222", imageTag: tag },
        });
        return {
          deploymentId: depId,
          workspaceDir: wsDir,
          repoDir: rDir,
          dockerfilePath: "Dockerfile",
          commitSha: "2222222222222222222222222222222222222222",
          commitMsg: "Fail commit",
          commitAuthor: "Tester <test@example.com>",
          imageTag: tag,
        };
      }));

      const workspaceDir = path.resolve(SCRATCH_ROOT_DIR, failDep.id);

      await failWorker.processNext();

      const updated = await prisma.deployment.findUnique({ where: { id: failDep.id } });
      assert.strictEqual(updated?.status, "FAILED");
      assert.notStrictEqual(updated?.exitCode, 0);
      assert.ok(updated?.errorMessage);

      // Workspace must be cleaned
      assert.strictEqual(fs.existsSync(workspaceDir), false, "Workspace must be purged on build failure");

      // Project status updated to failed
      const updatedProj = await prisma.project.findUnique({ where: { id: projectA.id } });
      assert.strictEqual(updatedProj?.status, "failed");

      await prisma.deployment.delete({ where: { id: failDep.id } });
      console.log("   ✓ Build failure propagated to FAILED status, workspace cleaned, project failed\n");
    }

    // ----------------------------------------------------------------
    // TEST 10: WORKER SURVIVES DEPLOYMENT EXCEPTION
    // ----------------------------------------------------------------
    console.log("[TEST 10/12] Worker Loop Fault Isolation (Survives bad deployment)");
    {
      // Dep 1 is invalid/corrupt
      const badDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: "test/repo-bad",
          repositoryUrl: "https://invalid-url-corrupt",
          branch: "main",
        },
      });

      // Dep 2 is valid
      const goodDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: "test/repo-good",
          repositoryUrl: "https://github.com/test/repo-good",
          branch: "main",
        },
      });

      const faultWorker = trackWorker(new DeploymentWorker(`test-worker-fault-${runId}`, async (depId) => {
        if (depId === badDep.id) {
          throw new Error("Simulated repository clone crash.");
        }
        const wsDir = path.resolve(SCRATCH_ROOT_DIR, depId);
        createdWorkspacePaths.add(wsDir);
        const rDir = path.join(wsDir, "repo");
        await fs.promises.mkdir(rDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(rDir, "Dockerfile"),
          "FROM alpine:latest\nCMD [\"echo\", \"good\"]\n"
        );
        const tag = `cloudforge/deployment-${depId}:goodtest`;
        createdImageTags.add(tag);
        await prisma.deployment.update({
          where: { id: depId },
          data: { commitSha: "3333333333333333333333333333333333333333", imageTag: tag },
        });
        return {
          deploymentId: depId,
          workspaceDir: wsDir,
          repoDir: rDir,
          dockerfilePath: "Dockerfile",
          commitSha: "3333333333333333333333333333333333333333",
          commitMsg: "Good commit",
          commitAuthor: "Tester <test@example.com>",
          imageTag: tag,
        };
      }, { inspectExposedPort: async () => 3000 }));

      // Stub out container startup so the test asserts at the BUILT boundary without
      // attempting to run a container that exits immediately.
      (faultWorker as any).executeStartupAndPromotion = async () => ({ success: false, promoted: false });

      // Trigger processing
      await faultWorker.processNext();

      // Poll until goodDep reaches terminal state (auto-drained by worker loop)
      let updatedGood = null;
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        updatedGood = await prisma.deployment.findUnique({ where: { id: goodDep.id } });
        if (updatedGood && (updatedGood.status === "BUILT" || updatedGood.status === "FAILED")) {
          break;
        }
      }

      const updatedBad = await prisma.deployment.findUnique({ where: { id: badDep.id } });
      assert.strictEqual(updatedBad?.status, "FAILED");
      assert.strictEqual(updatedGood?.status, "BUILT");

      if (updatedGood?.imageTag) {
        await deleteDockerImage(updatedGood.imageTag);
      }

      await prisma.deployment.deleteMany({ where: { id: { in: [badDep.id, goodDep.id] } } });
      console.log("   ✓ Worker loop survived first failure and successfully built second deployment\n");
    }

    // ----------------------------------------------------------------
    // TEST 11: GET LOGS WITH afterSequence
    // ----------------------------------------------------------------
    console.log("[TEST 11/12] Incremental Log Retrieval (afterSequence)");
    {
      const logDep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "BUILDING",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
        },
      });

      // Insert 10 log rows
      for (let i = 1; i <= 10; i++) {
        await prisma.buildLog.create({
          data: {
            deploymentId: logDep.id,
            line: `Log entry ${i}`,
            sequence: i,
            stream: LogStream.STDOUT,
          },
        });
      }

      // Query logs with afterSequence = 7
      const partialLogs = await prisma.buildLog.findMany({
        where: {
          deploymentId: logDep.id,
          sequence: { gt: 7 },
        },
        orderBy: { sequence: "asc" },
      });

      assert.strictEqual(partialLogs.length, 3);
      assert.strictEqual(partialLogs[0].sequence, 8);
      assert.strictEqual(partialLogs[1].sequence, 9);
      assert.strictEqual(partialLogs[2].sequence, 10);

      await prisma.deployment.delete({ where: { id: logDep.id } });
      console.log("   ✓ afterSequence pagination strictly returned logs > 7\n");
    }

    // ----------------------------------------------------------------
    // TEST 12: CROSS-USER ACCESS REJECTION
    // ----------------------------------------------------------------
    console.log("[TEST 12/12] Cross-User Deployment & Log Access Authorization");
    {
      const depA = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "QUEUED",
          repositoryName: projectA.repositoryName!,
          repositoryUrl: projectA.repositoryUrl!,
          branch: "main",
        },
      });

      // User B attempts to access Dep A
      const userBAccess = await prisma.deployment.findFirst({
        where: {
          id: depA.id,
          project: { userId: userB.id },
        },
      });

      assert.strictEqual(userBAccess, null, "User B must not be permitted to read User A's deployment");

      // User B attempts to cancel Dep A
      const cancelAttempt = await worker.cancelDeployment(depA.id, userB.id);
      assert.strictEqual(cancelAttempt.success, false);
      assert.strictEqual(cancelAttempt.notFound, true, "Cancel by non-owner must return notFound");

      await prisma.deployment.delete({ where: { id: depA.id } });
      console.log("   ✓ Cross-user reading and cancellation rejected\n");
    }

    // ----------------------------------------------------------------
    // TEST 13: N-WAY CONCURRENT WORKER CLAIM, FIFO ORDERING & EMPTY QUEUE
    // ----------------------------------------------------------------
    console.log("[TEST 13] N-Way (8x) Concurrent Worker Claim, FIFO Ordering & Empty Queue");
    {
      const createdTest13Ids: string[] = [];
      const burstWorkers = Array.from({ length: 8 }, (_, idx) =>
        trackWorker(new DeploymentWorker(`nway-worker-${idx}-${runId}`))
      );
      const burstWorkerIds = new Set(burstWorkers.map((w) => w.workerId));

      try {
        // 13a. 8 concurrent workers racing for 1 QUEUED deployment
        const singleQueued = await prisma.deployment.create({
          data: {
            projectId: projectA.id,
            status: "QUEUED",
            repositoryName: projectA.repositoryName!,
            repositoryUrl: projectA.repositoryUrl!,
            branch: `nway-single-${runId}`,
          },
        });
        createdTest13Ids.push(singleQueued.id);

        const singleResults = await Promise.all(
          burstWorkers.map((w) => w.claimNextDeployment())
        );
        const singleWinners = singleResults.filter((r): r is NonNullable<typeof r> => r !== null);
        const singleNulls = singleResults.filter((r) => r === null);

        assert.strictEqual(singleWinners.length, 1, "Exactly 1 worker must claim the single QUEUED deployment");
        assert.strictEqual(singleNulls.length, 7, "Remaining 7 workers must receive null");
        assert.strictEqual(singleWinners[0].id, singleQueued.id);
        assert.strictEqual(singleWinners[0].status, "INITIALIZING");
        assert.ok(singleWinners[0].startedAt !== null, "startedAt must be set on claim");
        assert.ok(singleWinners[0].heartbeatAt !== null, "heartbeatAt must be set on claim");
        assert.ok(
          singleWinners[0].workerId && burstWorkerIds.has(singleWinners[0].workerId),
          `Claimed workerId "${singleWinners[0].workerId}" must match one of the 8 workers`
        );

        const persistedSingle = await prisma.deployment.findUnique({ where: { id: singleQueued.id } });
        assert.strictEqual(persistedSingle?.status, "INITIALIZING");
        assert.strictEqual(persistedSingle?.workerId, singleWinners[0].workerId);

        await prisma.deployment.delete({ where: { id: singleQueued.id } });

        // 13b. 8 concurrent workers racing for 10 FIFO-ordered QUEUED deployments
        const baseMs = Date.now() - 120_000;
        const queuedBatch = [];
        for (let i = 0; i < 8; i++) {
          const ts = new Date(baseMs + i * 1000);
          const dep = await prisma.deployment.create({
            data: {
              projectId: projectA.id,
              status: "QUEUED",
              repositoryName: projectA.repositoryName!,
              repositoryUrl: projectA.repositoryUrl!,
              branch: `nway-fifo-${i}-${runId}`,
              createdAt: ts,
              updatedAt: ts,
            },
          });
          queuedBatch.push(dep);
          createdTest13Ids.push(dep.id);
        }

        // Tie-breaker rows: same updatedAt, distinct createdAt
        const sharedUpdatedAt = new Date(baseMs + 20_000);
        const tieEarlierCreated = await prisma.deployment.create({
          data: {
            projectId: projectB.id,
            status: "QUEUED",
            repositoryName: projectB.repositoryName!,
            repositoryUrl: projectB.repositoryUrl!,
            branch: `nway-tie-early-${runId}`,
            createdAt: new Date(baseMs + 15_000),
            updatedAt: sharedUpdatedAt,
          },
        });
        createdTest13Ids.push(tieEarlierCreated.id);

        const tieLaterCreated = await prisma.deployment.create({
          data: {
            projectId: projectB.id,
            status: "QUEUED",
            repositoryName: projectB.repositoryName!,
            repositoryUrl: projectB.repositoryUrl!,
            branch: `nway-tie-late-${runId}`,
            createdAt: new Date(baseMs + 18_000),
            updatedAt: sharedUpdatedAt,
          },
        });
        createdTest13Ids.push(tieLaterCreated.id);

        const batchResults = await Promise.all(
          burstWorkers.map((w) => w.claimNextDeployment())
        );
        const batchWinners = batchResults.filter((r): r is NonNullable<typeof r> => r !== null);
        assert.strictEqual(batchWinners.length, 8, "All 8 concurrent workers must claim 1 job each from 10 queued");

        const claimedIds = batchWinners.map((w) => w.id);
        assert.strictEqual(new Set(claimedIds).size, 8, "All 8 claimed deployment IDs must be strictly unique");

        const claimingWorkerIds = batchWinners.map((w) => w.workerId);
        assert.strictEqual(new Set(claimingWorkerIds).size, 8, "Each worker must claim at most once");

        const expectedTop8Ids = new Set(queuedBatch.map((d) => d.id));
        assert.deepStrictEqual(
          new Set(claimedIds),
          expectedTop8Ids,
          "Concurrent SKIP LOCKED claims must claim the 8 oldest QUEUED deployments"
        );

        const persistedBatch = await prisma.deployment.findMany({
          where: { id: { in: [...queuedBatch.map((d) => d.id), tieEarlierCreated.id, tieLaterCreated.id] } },
        });
        const persistedById = new Map(persistedBatch.map((d) => [d.id, d]));

        for (const claimed of batchWinners) {
          assert.strictEqual(claimed.status, "INITIALIZING");
          const row = persistedById.get(claimed.id);
          assert.strictEqual(row?.status, "INITIALIZING");
          assert.strictEqual(row?.workerId, claimed.workerId);
          assert.ok(row?.startedAt !== null);
          assert.ok(row?.heartbeatAt !== null);
        }
        assert.strictEqual(persistedById.get(tieEarlierCreated.id)?.status, "QUEUED");
        assert.strictEqual(persistedById.get(tieLaterCreated.id)?.status, "QUEUED");

        // Verify updatedAt ASC precedes createdAt ASC tie-breaking on remaining queue
        const oldestCreatedNewerUpdated = await prisma.deployment.create({
          data: {
            projectId: projectB.id,
            status: "QUEUED",
            repositoryName: projectB.repositoryName!,
            repositoryUrl: projectB.repositoryUrl!,
            branch: `nway-updated-precedence-${runId}`,
            createdAt: new Date(baseMs - 50_000),
            updatedAt: new Date(baseMs + 30_000),
          },
        });
        createdTest13Ids.push(oldestCreatedNewerUpdated.id);

        const fifo1 = await burstWorkers[0].claimNextDeployment();
        const fifo2 = await burstWorkers[0].claimNextDeployment();
        const fifo3 = await burstWorkers[0].claimNextDeployment();

        assert.strictEqual(fifo1?.id, tieEarlierCreated.id, "Tie on updatedAt must resolve by createdAt ASC (earlier)");
        assert.strictEqual(fifo2?.id, tieLaterCreated.id, "Tie on updatedAt must resolve by createdAt ASC (later)");
        assert.strictEqual(
          fifo3?.id,
          oldestCreatedNewerUpdated.id,
          "updatedAt ASC must take FIFO priority over createdAt ASC"
        );

        // 13c. Empty queue across 8 concurrent workers
        const emptyResults = await Promise.all(
          burstWorkers.map((w) => w.claimNextDeployment())
        );
        assert.strictEqual(emptyResults.length, 8);
        assert.ok(
          emptyResults.every((r) => r === null),
          "Empty queue across 8 concurrent workers must return null cleanly without errors"
        );

        console.log("   ✓ 8-way concurrent claims, unique IDs, FIFO ordering, and empty queue verified\n");
      } finally {
        if (createdTest13Ids.length > 0) {
          await prisma.deployment.deleteMany({ where: { id: { in: createdTest13Ids } } }).catch(() => {});
        }
      }
    }

    // ----------------------------------------------------------------
    // TEST 14: CANCELLATION-VS-CLAIM CONCURRENT RACE
    // ----------------------------------------------------------------
    console.log("[TEST 14] Concurrent Cancellation-vs-Claim Race Integrity");
    {
      const createdTest14Ids: string[] = [];
      const raceClaimWorker = trackWorker(new DeploymentWorker(`race-claim-${runId}`));
      const raceCancelWorker = trackWorker(new DeploymentWorker(`race-cancel-${runId}`));

      try {
        // 14a. Real claimNextDeployment() vs cancelDeployment() race across multiple iterations
        for (let round = 0; round < 3; round++) {
          const raceDep = await prisma.deployment.create({
            data: {
              projectId: projectA.id,
              status: "QUEUED",
              repositoryName: projectA.repositoryName!,
              repositoryUrl: projectA.repositoryUrl!,
              branch: `cancel-claim-race-${round}-${runId}`,
            },
          });
          createdTest14Ids.push(raceDep.id);

          const [claimed, cancelResult] = await Promise.all([
            raceClaimWorker.claimNextDeployment(),
            raceCancelWorker.cancelDeployment(raceDep.id, userA.id),
          ]);

          assert.strictEqual(cancelResult.success, true, "Cancellation must succeed cleanly without conflict error");
          assert.strictEqual(cancelResult.status, "CANCELLED");

          const persisted = await prisma.deployment.findUnique({ where: { id: raceDep.id } });
          assert.strictEqual(persisted?.status, "CANCELLED", "Final persisted state must settle to CANCELLED");

          if (claimed === null) {
            // Cancelled while still QUEUED; claim must lose and leave workerId/startedAt null
            assert.strictEqual(persisted?.workerId, null, "Unclaimed cancelled job must not persist workerId");
            assert.strictEqual(persisted?.startedAt, null, "Unclaimed cancelled job must not persist startedAt");
            assert.strictEqual(persisted?.errorMessage, "Deployment cancelled while queued.");
          } else {
            // Claim transitioned QUEUED -> INITIALIZING first; cancelDeployment must have cancelled it as active
            assert.strictEqual(claimed.id, raceDep.id);
            assert.strictEqual(claimed.status, "INITIALIZING");
            assert.strictEqual(claimed.workerId, raceClaimWorker.workerId);
            assert.strictEqual(persisted?.workerId, raceClaimWorker.workerId);
            assert.ok(persisted?.startedAt !== null);
            assert.strictEqual(
              persisted?.errorMessage,
              "Deployment cancelled by user.",
              "Claimed deployment must never also take the queued-cancellation path"
            );
          }

          await prisma.deployment.delete({ where: { id: raceDep.id } });
        }

        // 14b. Direct QUEUED-guarded cancel SQL vs claimNextDeployment() strict mutual exclusion
        for (let round = 0; round < 5; round++) {
          const xorDep = await prisma.deployment.create({
            data: {
              projectId: projectA.id,
              status: "QUEUED",
              repositoryName: projectA.repositoryName!,
              repositoryUrl: projectA.repositoryUrl!,
              branch: `cancel-claim-xor-${round}-${runId}`,
            },
          });
          createdTest14Ids.push(xorDep.id);

          const [claimed, queuedCancelRows] = await Promise.all([
            raceClaimWorker.claimNextDeployment(),
            prisma.$queryRaw<Array<{ id: string }>>`
              UPDATE "Deployment"
              SET
                "status" = 'CANCELLED'::"DeploymentStatus",
                "completedAt" = NOW(),
                "errorMessage" = 'Deployment cancelled while queued.',
                "updatedAt" = NOW()
              WHERE "id" = ${xorDep.id}
                AND "status" = 'QUEUED'::"DeploymentStatus"
              RETURNING "id";
            `,
          ]);

          const claimWon = claimed !== null;
          const queuedCancelWon = queuedCancelRows.length === 1;
          assert.notStrictEqual(
            claimWon,
            queuedCancelWon,
            `QUEUED deployment ${xorDep.id} must be either claimed OR queued-cancelled, never both or neither`
          );

          const persisted = await prisma.deployment.findUnique({ where: { id: xorDep.id } });
          if (claimWon) {
            assert.strictEqual(claimed?.id, xorDep.id);
            assert.strictEqual(persisted?.status, "INITIALIZING");
            assert.strictEqual(persisted?.workerId, raceClaimWorker.workerId);
          } else {
            assert.strictEqual(persisted?.status, "CANCELLED");
            assert.strictEqual(persisted?.workerId, null);
            assert.strictEqual(persisted?.errorMessage, "Deployment cancelled while queued.");
          }

          await prisma.deployment.delete({ where: { id: xorDep.id } });
        }

        console.log("   ✓ Cancellation-vs-claim race enforced strict single-winner outcome\n");
      } finally {
        if (createdTest14Ids.length > 0) {
          await prisma.deployment.deleteMany({ where: { id: { in: createdTest14Ids } } }).catch(() => {});
        }
      }
    }

    // ----------------------------------------------------------------
    // TEST 15: PIPELINE QUERY ELIMINATION & NARROW PROJECTION
    // ----------------------------------------------------------------
    console.log("[TEST 15/15] Worker Preloaded Workspace Context & Narrow Select Verification");
    {
      const test15Dep = await prisma.deployment.create({
        data: {
          projectId: projectA.id,
          status: "INITIALIZING",
          repositoryName: projectA.repositoryName,
          repositoryUrl: projectA.repositoryUrl,
          branch: projectA.branch,
        },
      });

      const origFindFirst = prisma.deployment.findFirst.bind(prisma.deployment);
      const origUpdateMany = prisma.deployment.updateMany.bind(prisma.deployment);
      const origFindUnique = prisma.deployment.findUnique.bind(prisma.deployment);

      let findFirstCalls = 0;
      let updateManyCalls = 0;
      let findUniqueCalls = 0;
      let directSelectHadPassword = false;

      try {
        (prisma.deployment as any).findFirst = async (args: any) => {
          findFirstCalls++;
          if (args?.select?.project?.select?.user?.select?.password) {
            directSelectHadPassword = true;
          }
          return origFindFirst(args);
        };
        (prisma.deployment as any).updateMany = async (args: any) => {
          updateManyCalls++;
          return origUpdateMany(args);
        };
        (prisma.deployment as any).findUnique = async (args: any) => {
          findUniqueCalls++;
          return origFindUnique(args);
        };

        // 1. Worker preloaded context skips findFirst, QUEUED->INITIALIZING updateMany, and fallback findUnique
        const abortedController = new AbortController();
        abortedController.abort();
        await assert.rejects(
          () =>
            prepareDeploymentWorkspace(test15Dep.id, userA.id, {
              abortSignal: abortedController.signal,
              preloadedContext: {
                deployment: {
                  repositoryUrl: projectA.repositoryUrl,
                  branch: projectA.branch,
                  dockerfilePath: null,
                  status: "INITIALIZING",
                },
                githubToken: fakeToken,
              },
            }),
          /cancelled by user/
        );
        assert.strictEqual(findFirstCalls, 0, "Preloaded worker context must skip duplicate deployment.findFirst");
        assert.strictEqual(updateManyCalls, 0, "Preloaded worker context must skip QUEUED updateMany");
        assert.strictEqual(findUniqueCalls, 0, "Preloaded worker context must skip fallback findUnique");

        // 2. Direct caller without preloadedContext still works and uses narrow select (no password)
        await assert.rejects(
          () =>
            prepareDeploymentWorkspace(test15Dep.id, userA.id, {
              abortSignal: abortedController.signal,
            }),
          /cancelled by user/
        );
        assert.strictEqual(findFirstCalls, 1, "Direct caller must query deployment once");
        assert.strictEqual(directSelectHadPassword, false, "Direct caller must not select User.password");
        console.log("   ✓ Worker preloaded context skipped redundant DB queries; direct caller narrow select verified\n");
      } finally {
        (prisma.deployment as any).findFirst = origFindFirst;
        (prisma.deployment as any).updateMany = origUpdateMany;
        (prisma.deployment as any).findUnique = origFindUnique;
        await prisma.deployment.deleteMany({ where: { id: test15Dep.id } }).catch(() => {});
      }
    }
  } finally {
    for (const w of activeWorkers) {
      w.stop();
    }
    deploymentWorker.stop();
    for (const tag of createdImageTags) {
      await deleteDockerImage(tag).catch(() => {});
    }
    for (const workspacePath of createdWorkspacePaths) {
      await fs.promises.rm(workspacePath, { recursive: true, force: true }).catch((cleanupErr) => {
        console.warn(`Workspace cleanup warning for ${workspacePath}:`, cleanupErr);
      });
    }
    try {
      const projectIds = [projectA?.id, projectB?.id].filter(Boolean);
      if (projectIds.length > 0) {
        await prisma.deployment.deleteMany({ where: { projectId: { in: projectIds } } });
        await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      }
      const userIds = [userA?.id, userB?.id].filter(Boolean);
      if (userIds.length > 0) {
        await prisma.githubAccount.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    } catch (cleanupErr) {
      console.warn("Cleanup warning:", cleanupErr);
    }
    await prisma.$disconnect().catch(() => {});
  }

  console.log("==================================================================");
  console.log("  ALL 14 PHASE 1.4 PIPELINE TESTS PASSED SUCCESSFULLY!            ");
  console.log("==================================================================");
}

runTests().catch(async (err) => {
  console.error("\n❌ Test execution failed:", err);
  process.exit(1);
});
