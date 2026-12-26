import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { createDeployment } from "../deployment.controller";
import { deploymentWorker, DeploymentWorker } from "../../services/deployment.worker";
import { BuildLogBatcher } from "../../services/docker.service";
import { LogStream } from "@prisma/client";
import { encryptToken } from "../../utils/crypto";

function createMockRes() {
  const result: { statusCode: number; body: any } = { statusCode: 0, body: null };
  const res: any = {
    status(code: number) {
      result.statusCode = code;
      return this;
    },
    json(data: any) {
      result.body = data;
      return this;
    },
  };
  return { res, result };
}

async function runTests() {
  console.log("==================================================================");
  console.log("  createDeployment TRANSACTION LOCK & CONCURRENCY VERIFICATION    ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  deploymentWorker.stop();

  let userA: any;
  let userB: any;
  let userNoGh: any;
  let projectA: any;
  let projectBadRepo: any;

  try {
    await verifyTestDatabaseIdentity(prisma);

    userA = await prisma.user.create({
      data: {
        name: "Deploy Ctrl User A",
        email: `deploy-ctrl-a-${runId}@example.com`,
        githubAccount: {
          create: {
            githubUserId: `gh-dc-a-${runId}`,
            githubUsername: `dc-user-a-${runId}`,
            accessToken: encryptToken("ghp_testCreateDeploymentToken1234567890"),
            scope: "repo",
          },
        },
      },
    });

    userB = await prisma.user.create({
      data: {
        name: "Deploy Ctrl User B",
        email: `deploy-ctrl-b-${runId}@example.com`,
        githubAccount: {
          create: {
            githubUserId: `gh-dc-b-${runId}`,
            githubUsername: `dc-user-b-${runId}`,
            accessToken: encryptToken("ghp_testCreateDeploymentToken0987654321"),
            scope: "repo",
          },
        },
      },
    });

    userNoGh = await prisma.user.create({
      data: {
        name: "Deploy Ctrl No GH",
        email: `deploy-ctrl-nogh-${runId}@example.com`,
      },
    });

    projectA = await prisma.project.create({
      data: {
        name: `DC Project A ${runId}`,
        userId: userA.id,
        repositoryName: "owner/repo-a",
        repositoryUrl: "https://github.com/owner/repo-a",
        branch: "main",
        status: "idle",
      },
    });

    projectBadRepo = await prisma.project.create({
      data: {
        name: `DC Project BadRepo ${runId}`,
        userId: userA.id,
        repositoryName: "owner/bad",
        repositoryUrl: "https://gitlab.com/owner/bad",
        branch: "main",
        status: "idle",
      },
    });

    // ----------------------------------------------------------------
    // 1. Auth, GitHub connection, ownership & pre-tx validation tests
    // ----------------------------------------------------------------
    console.log("[TEST 1/5] Pre-transaction validation avoids acquiring DB transaction lock");
    {
      let txCalled = 0;
      const origTx = prisma.$transaction.bind(prisma);
      (prisma as any).$transaction = async (...args: any[]) => {
        txCalled++;
        return (origTx as any)(...args);
      };

      try {
        // 1a. Missing GitHub account -> 400 before tx
        const noGhMock = createMockRes();
        await createDeployment(
          { user: { id: userNoGh.id }, params: { projectId: projectA.id }, body: {} } as any,
          noGhMock.res
        );
        assert.strictEqual(noGhMock.result.statusCode, 400);

        // 1b. Cross-user ownership check -> 404 before tx
        const idorMock = createMockRes();
        await createDeployment(
          {
            user: { id: userB.id },
            params: { projectId: projectA.id },
            body: { dockerfilePath: "../escape" },
          } as any,
          idorMock.res
        );
        assert.strictEqual(idorMock.result.statusCode, 404);

        // 1c. Invalid Dockerfile path traversal -> 400 before tx
        const badDockMock = createMockRes();
        await createDeployment(
          {
            user: { id: userA.id },
            params: { projectId: projectA.id },
            body: { dockerfilePath: "../Dockerfile" },
          } as any,
          badDockMock.res
        );
        assert.strictEqual(badDockMock.result.statusCode, 400);
        assert.ok(badDockMock.result.body?.message?.includes("directory traversal"));

        // 1d. Invalid repository URL -> 400 before tx
        const badRepoMock = createMockRes();
        await createDeployment(
          {
            user: { id: userA.id },
            params: { projectId: projectBadRepo.id },
            body: {},
          } as any,
          badRepoMock.res
        );
        assert.strictEqual(badRepoMock.result.statusCode, 400);

        // 1e. Invalid Git branch -> 400 before tx (Git subprocess runs outside transaction!)
        const badBranchMock = createMockRes();
        await createDeployment(
          {
            user: { id: userA.id },
            params: { projectId: projectA.id },
            body: { branch: "-bad-branch" },
          } as any,
          badBranchMock.res
        );
        assert.strictEqual(badBranchMock.result.statusCode, 400);

        assert.strictEqual(txCalled, 0, "prisma.$transaction must NOT be opened when pre-lock validations fail");
      } finally {
        (prisma as any).$transaction = origTx;
      }
      console.log("   ✓ Invalid repo/branch/Dockerfile inputs rejected before opening DB transaction\n");
    }

    // ----------------------------------------------------------------
    // 2. Verify no child_process.spawn happens inside $transaction
    // ----------------------------------------------------------------
    console.log("[TEST 2/5] Verify git branch subprocess completes strictly outside $transaction");
    {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const cp = require("child_process");
      const origSpawn = cp.spawn;
      const origTx = prisma.$transaction.bind(prisma);
      let inTx = false;
      let spawnInsideTx = false;

      cp.spawn = (...args: any[]) => {
        if (inTx) {
          spawnInsideTx = true;
        }
        return origSpawn.apply(cp, args);
      };
      (prisma as any).$transaction = async (fn: any, ...rest: any[]) => {
        inTx = true;
        try {
          return await origTx(fn, ...rest);
        } finally {
          inTx = false;
        }
      };

      try {
        const okMock = createMockRes();
        await createDeployment(
          {
            user: { id: userA.id },
            params: { projectId: projectA.id },
            body: { branch: "feature/outside-tx" },
          } as any,
          okMock.res
        );
        assert.strictEqual(okMock.result.statusCode, 201);
        assert.strictEqual(okMock.result.body?.deployment?.branch, "feature/outside-tx");
        assert.strictEqual(spawnInsideTx, false, "Git subprocess must never run inside prisma.$transaction");

        await prisma.deployment.delete({ where: { id: okMock.result.body.deployment.id } });
      } finally {
        cp.spawn = origSpawn;
        (prisma as any).$transaction = origTx;
      }
      console.log("   ✓ Validated git subprocess runs strictly outside interactive DB transaction\n");
    }

    // ----------------------------------------------------------------
    // 3. Concurrent active deployment limit enforcement (max 2 active/queued)
    // ----------------------------------------------------------------
    console.log("[TEST 3/5] Concurrent Queue Limit Enforcement under Project FOR UPDATE Lock");
    {
      const r1 = createMockRes();
      const r2 = createMockRes();
      const r3 = createMockRes();

      await Promise.all([
        createDeployment({ user: { id: userA.id }, params: { projectId: projectA.id }, body: {} } as any, r1.res),
        createDeployment({ user: { id: userA.id }, params: { projectId: projectA.id }, body: {} } as any, r2.res),
        createDeployment({ user: { id: userA.id }, params: { projectId: projectA.id }, body: {} } as any, r3.res),
      ]);

      const statuses = [r1.result.statusCode, r2.result.statusCode, r3.result.statusCode].sort();
      assert.deepStrictEqual(statuses, [201, 201, 409], `Expected two 201s and one 409; got ${statuses.join(",")}`);

      const countInDb = await prisma.deployment.count({
        where: { projectId: projectA.id, status: "QUEUED" },
      });
      assert.strictEqual(countInDb, 2, "Database must contain exactly 2 QUEUED deployments");

      await prisma.deployment.deleteMany({ where: { projectId: projectA.id } });
      console.log("   ✓ Concurrent createDeployment requests enforced active limit atomically (2x 201, 1x 409)\n");
    }

    // ----------------------------------------------------------------
    // 4. TOCTOU guard: concurrent project branch change before FOR UPDATE
    // ----------------------------------------------------------------
    console.log("[TEST 4/5] TOCTOU Guard Revalidates Outside Transaction if Project Branch Changes");
    {
      const origTx = prisma.$transaction.bind(prisma);
      let injectedMutation = false;

      (prisma as any).$transaction = async (fn: any, ...rest: any[]) => {
        if (!injectedMutation) {
          injectedMutation = true;
          // Simulate concurrent PATCH updating project.branch to an illegal value before FOR UPDATE acquires lock
          await prisma.project.update({
            where: { id: projectA.id },
            data: { branch: "../mutated-bad-branch" },
          });
        }
        return origTx(fn, ...rest);
      };

      try {
        const resMock = createMockRes();
        await createDeployment(
          { user: { id: userA.id }, params: { projectId: projectA.id }, body: {} } as any,
          resMock.res
        );
        assert.strictEqual(resMock.result.statusCode, 400, "Mutated invalid branch must be rejected cleanly");

        const depCount = await prisma.deployment.count({ where: { projectId: projectA.id } });
        assert.strictEqual(depCount, 0, "No unvalidated deployment may be created after concurrent branch mutation");
      } finally {
        (prisma as any).$transaction = origTx;
        await prisma.project.update({
          where: { id: projectA.id },
          data: { branch: "main" },
        });
      }
      console.log("   ✓ TOCTOU guard aborted transaction and rejected concurrently mutated invalid branch\n");
    }

    // ----------------------------------------------------------------
    // 5. TOCTOU retry succeeds when concurrently mutated branch is valid
    // ----------------------------------------------------------------
    console.log("[TEST 5/5] TOCTOU Guard Revalidates & Succeeds on Concurrent Valid Branch Update");
    {
      const origTx = prisma.$transaction.bind(prisma);
      let injectedMutation = false;

      (prisma as any).$transaction = async (fn: any, ...rest: any[]) => {
        if (!injectedMutation) {
          injectedMutation = true;
          await prisma.project.update({
            where: { id: projectA.id },
            data: { branch: "release/v2" },
          });
        }
        return origTx(fn, ...rest);
      };

      try {
        const resMock = createMockRes();
        await createDeployment(
          { user: { id: userA.id }, params: { projectId: projectA.id }, body: {} } as any,
          resMock.res
        );
        assert.strictEqual(resMock.result.statusCode, 201);
        assert.strictEqual(resMock.result.body?.deployment?.branch, "release/v2");

        await prisma.deployment.delete({ where: { id: resMock.result.body.deployment.id } });
      } finally {
        (prisma as any).$transaction = origTx;
      }
      console.log("   ✓ Concurrent valid branch update revalidated cleanly outside lock and queued deployment\n");
    }

    // ----------------------------------------------------------------
    // 6. Phase 2 integration: createDeployment() initial seq=1 + worker + batcher
    // ----------------------------------------------------------------
    console.log("[TEST 6/6] createDeployment Initial Sequence=1 & Next Worker/Batcher Log Continuity");
    {
      await prisma.project.update({
        where: { id: projectA.id },
        data: { branch: "main" },
      });

      let notifyCount = 0;
      const origNotify = deploymentWorker.notify.bind(deploymentWorker);
      const origBuildLogCreate = prisma.buildLog.create.bind(prisma.buildLog);
      const origBuildLogCreateMany = prisma.buildLog.createMany.bind(prisma.buildLog);
      const dbWriteErrors: unknown[] = [];

      (deploymentWorker as any).notify = () => {
        notifyCount += 1;
        return origNotify();
      };
      (prisma.buildLog as any).create = async (...args: any[]) => {
        try {
          return await (origBuildLogCreate as any)(...args);
        } catch (err) {
          dbWriteErrors.push(err);
          throw err;
        }
      };
      (prisma.buildLog as any).createMany = async (...args: any[]) => {
        try {
          return await (origBuildLogCreateMany as any)(...args);
        } catch (err) {
          dbWriteErrors.push(err);
          throw err;
        }
      };

      const seqWorker = new DeploymentWorker(`create-seq-worker-${runId}`);
      let createdDepId: string | undefined;

      try {
        const resMock = createMockRes();
        await createDeployment(
          { user: { id: userA.id }, params: { projectId: projectA.id }, body: {} } as any,
          resMock.res
        );

        assert.strictEqual(resMock.result.statusCode, 201, "createDeployment must return HTTP 201");
        assert.strictEqual(notifyCount, 1, "createDeployment must notify deploymentWorker once");
        createdDepId = resMock.result.body?.deployment?.id;
        assert.ok(createdDepId, "Created deployment id must be returned");

        // Verify initial DB state immediately after createDeployment(): log #1 + nextLogSequence=2
        const depAfterCreate = await prisma.deployment.findUnique({
          where: { id: createdDepId },
          select: { nextLogSequence: true },
        });
        assert.strictEqual(
          depAfterCreate?.nextLogSequence,
          2,
          "Newly queued deployment with initial seq=1 log must set nextLogSequence=2"
        );

        const initialLogs = await prisma.buildLog.findMany({
          where: { deploymentId: createdDepId },
          orderBy: { sequence: "asc" },
        });
        assert.strictEqual(initialLogs.length, 1);
        assert.strictEqual(initialLogs[0].sequence, 1);
        assert.strictEqual(initialLogs[0].stream, LogStream.SYSTEM);
        assert.strictEqual(initialLogs[0].line, "[SYSTEM] Deployment queued by user.");

        // Next worker system log must allocate sequence=2 without P2002 collision or swallowed error
        await seqWorker.appendSystemLog(
          createdDepId,
          "[SYSTEM] Worker claimed deployment. Initializing isolated workspace..."
        );

        // Subsequent BuildLogBatcher batch must allocate 3..5 cleanly without P2002 collision
        const batcher = new BuildLogBatcher(createdDepId);
        batcher.pushLine("Step 1/2 : FROM node:20-alpine", LogStream.STDOUT);
        batcher.pushLine("npm warn deprecated pkg@1.0.0", LogStream.STDERR);
        batcher.pushLine("[SYSTEM] Image build succeeded.", LogStream.SYSTEM);
        await batcher.flushAll();

        assert.strictEqual(
          dbWriteErrors.length,
          0,
          `No BuildLog DB write errors (including P2002) may occur or be swallowed; observed: ${JSON.stringify(dbWriteErrors)}`
        );

        const finalDep = await prisma.deployment.findUnique({
          where: { id: createdDepId },
          select: { nextLogSequence: true },
        });
        assert.strictEqual(finalDep?.nextLogSequence, 6, "Expected nextLogSequence=6 after sequences 1..5");

        const allLogs = await prisma.buildLog.findMany({
          where: { deploymentId: createdDepId },
          orderBy: { sequence: "asc" },
        });
        assert.strictEqual(allLogs.length, 5, "All 5 BuildLog entries (1 initial + 1 worker + 3 batcher) must persist");
        assert.deepStrictEqual(
          allLogs.map((l) => ({ seq: l.sequence, stream: l.stream, line: l.line })),
          [
            { seq: 1, stream: LogStream.SYSTEM, line: "[SYSTEM] Deployment queued by user." },
            {
              seq: 2,
              stream: LogStream.SYSTEM,
              line: "[SYSTEM] Worker claimed deployment. Initializing isolated workspace...",
            },
            { seq: 3, stream: LogStream.STDOUT, line: "Step 1/2 : FROM node:20-alpine" },
            { seq: 4, stream: LogStream.STDERR, line: "npm warn deprecated pkg@1.0.0" },
            { seq: 5, stream: LogStream.SYSTEM, line: "[SYSTEM] Image build succeeded." },
          ]
        );
      } finally {
        seqWorker.stop();
        (deploymentWorker as any).notify = origNotify;
        (prisma.buildLog as any).create = origBuildLogCreate;
        (prisma.buildLog as any).createMany = origBuildLogCreateMany;
        if (createdDepId) {
          await prisma.deployment.deleteMany({ where: { id: createdDepId } }).catch(() => {});
        }
      }
      console.log("   ✓ createDeployment (seq=1, nextLogSequence=2) seamlessly handed off to worker & batcher (seqs 2..5, zero P2002)\n");
    }

    console.log("==================================================================");
    console.log("  ALL 6 createDeployment CONTROLLER TESTS PASSED SUCCESSFULLY!      ");
    console.log("==================================================================");
  } finally {
    deploymentWorker.stop();
    try {
      const projectIds = [projectA?.id, projectBadRepo?.id].filter(Boolean);
      if (projectIds.length > 0) {
        await prisma.deployment.deleteMany({ where: { projectId: { in: projectIds } } });
        await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      }
      const userIds = [userA?.id, userB?.id, userNoGh?.id].filter(Boolean);
      if (userIds.length > 0) {
        await prisma.githubAccount.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    } catch (cleanupErr) {
      console.warn("Cleanup warning:", cleanupErr);
    }
    await prisma.$disconnect().catch(() => {});
  }
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
