import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { deleteUserProject } from "../project.service";
import { cleanupProjectContainers } from "../docker.service";
import { DeploymentWorker, deploymentWorker } from "../deployment.worker";
import { createDeployment, restartDeploymentHandler } from "../../controllers/deployment.controller";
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
  console.log("  PHASE 3: PROJECT DELETION & DOCKER CLEANUP REGRESSION SUITE     ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  deploymentWorker.stop();

  const savedWorkerEnv = process.env.ENABLE_DEPLOYMENT_WORKER;
  process.env.ENABLE_DEPLOYMENT_WORKER = "true";

  let userA: any;
  let userB: any;
  const createdProjectIds: string[] = [];

  try {
    await verifyTestDatabaseIdentity(prisma);

    userA = await prisma.user.create({
      data: {
        name: "Phase3 Deletion User A",
        email: `phase3-del-a-${runId}@example.com`,
        githubAccount: {
          create: {
            githubUserId: `gh-p3-a-${runId}`,
            githubUsername: `p3-user-a-${runId}`,
            accessToken: encryptToken("ghp_phase3DeletionTestToken1234567890"),
            scope: "repo",
          },
        },
      },
    });

    userB = await prisma.user.create({
      data: {
        name: "Phase3 Deletion User B",
        email: `phase3-del-b-${runId}@example.com`,
      },
    });

    // ----------------------------------------------------------------
    // TEST 1 & 2: Deduplication, Single Batched Query & Shared Image Protection
    // ----------------------------------------------------------------
    console.log("[TEST 1-2/10] Image-Tag Deduplication, Single Batched Query & Shared Image Protection");
    {
      const sharedTag = `cloudforge/deployment-shared-${runId}:v1`;
      const uniqueTag = `cloudforge/deployment-unique-${runId}:v1`;

      const projA = await prisma.project.create({
        data: {
          name: `P3 Dedup A ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-a",
          repositoryUrl: "https://github.com/owner/repo-a",
        },
      });
      createdProjectIds.push(projA.id);

      const projB = await prisma.project.create({
        data: {
          name: `P3 Shared B ${runId}`,
          userId: userB.id,
          repositoryName: "owner/repo-b",
          repositoryUrl: "https://github.com/owner/repo-b",
        },
      });
      createdProjectIds.push(projB.id);

      // 4 deployments on projA with duplicate tags (2x sharedTag, 2x uniqueTag)
      for (const tag of [sharedTag, sharedTag, uniqueTag, uniqueTag]) {
        await prisma.deployment.create({
          data: {
            projectId: projA.id,
            status: "BUILT",
            repositoryName: "owner/repo-a",
            repositoryUrl: "https://github.com/owner/repo-a",
            branch: "main",
            imageTag: tag,
          },
        });
      }

      // projB also references sharedTag
      await prisma.deployment.create({
        data: {
          projectId: projB.id,
          status: "RUNNING",
          repositoryName: "owner/repo-b",
          repositoryUrl: "https://github.com/owner/repo-b",
          branch: "main",
          imageTag: sharedTag,
        },
      });

      const origCount = prisma.deployment.count.bind(prisma.deployment);
      const origFindMany = prisma.deployment.findMany.bind(prisma.deployment);
      let countCalls = 0;
      let crossProjectFindManyCalls = 0;

      (prisma.deployment as any).count = async (...args: any[]) => {
        countCalls++;
        return (origCount as any)(...args);
      };
      (prisma.deployment as any).findMany = async (args: any) => {
        if (args?.where?.projectId?.not === projA.id) {
          crossProjectFindManyCalls++;
        }
        return (origFindMany as any)(args);
      };

      const deletedTags: string[] = [];
      try {
        const deleted = await deleteUserProject(projA.id, userA.id, {
          cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
          deleteImageFn: async (tag) => {
            deletedTags.push(tag);
            return { deleted: true };
          },
        });

        assert.ok(deleted, "Project A must be deleted");
        assert.strictEqual(countCalls, 0, "Must not issue N+1 prisma.deployment.count() queries");
        assert.strictEqual(crossProjectFindManyCalls, 1, "Must issue exactly 1 batched cross-project findMany query");
        assert.deepStrictEqual(deletedTags, [uniqueTag], "Must delete deduplicated uniqueTag once and preserve sharedTag");
      } finally {
        (prisma.deployment as any).count = origCount;
        (prisma.deployment as any).findMany = origFindMany;
        await prisma.deployment.deleteMany({ where: { projectId: projB.id } });
        await prisma.project.deleteMany({ where: { id: projB.id } });
      }
      console.log("   ✓ Deduplicated tags, single batched reference query, and shared-image protection verified\n");
    }

    // ----------------------------------------------------------------
    // TEST 3: Bounded Container Cleanup Concurrency
    // ----------------------------------------------------------------
    console.log("[TEST 3/10] Bounded Container Cleanup Concurrency (limit=4)");
    {
      const fakeIds = Array.from({ length: 10 }, (_, i) => `cid-${i}-${runId}`);
      let active = 0;
      let maxObserved = 0;
      const stopped: string[] = [];

      const res = await cleanupProjectContainers(`proj-bounded-${runId}`, {
        listFn: async () => fakeIds,
        stopFn: async (cid) => {
          active++;
          if (active > maxObserved) maxObserved = active;
          await new Promise((r) => setTimeout(r, 25));
          stopped.push(cid);
          active--;
        },
        concurrency: 4,
      });

      assert.strictEqual(res.containerIds.length, 10);
      assert.strictEqual(res.failed.length, 0);
      assert.strictEqual(stopped.length, 10);
      assert.ok(maxObserved <= 4, `Container cleanup concurrency must be <= 4, observed ${maxObserved}`);
      assert.ok(maxObserved >= 2, `Container cleanup must run concurrently, observed ${maxObserved}`);
      console.log(`   ✓ Container cleanup bounded concurrency verified (max=${maxObserved}/4 across 10 containers)\n`);
    }

    // ----------------------------------------------------------------
    // TEST 4, 5 & 6: Bounded Image Concurrency, Partial Failure & Container-Before-Image Ordering
    // ----------------------------------------------------------------
    console.log("[TEST 4-6/10] Bounded Image Concurrency, Partial Failure Resilience & Cleanup Ordering");
    {
      const proj = await prisma.project.create({
        data: {
          name: `P3 BoundedImg ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-img",
          repositoryUrl: "https://github.com/owner/repo-img",
        },
      });
      createdProjectIds.push(proj.id);

      const tags = Array.from({ length: 9 }, (_, i) => `cloudforge/deployment-${runId}-${i}:v1`);
      for (const tag of tags) {
        await prisma.deployment.create({
          data: {
            projectId: proj.id,
            status: "BUILT",
            repositoryName: "owner/repo-img",
            repositoryUrl: "https://github.com/owner/repo-img",
            branch: "main",
            imageTag: tag,
          },
        });
      }

      const timeline: string[] = [];
      let activeImg = 0;
      let maxImg = 0;
      const attemptedTags: string[] = [];

      const deleted = await deleteUserProject(proj.id, userA.id, {
        concurrency: 4,
        cleanupContainersFn: async (targetId) => {
          const res = await cleanupProjectContainers(targetId, {
            listFn: async () => [`c1-${runId}`, `c2-${runId}`, `c3-${runId}`],
            stopFn: async (cid) => {
              await new Promise((r) => setTimeout(r, 15));
              if (cid === `c2-${runId}`) {
                throw new Error("Simulated container stop failure");
              }
            },
            concurrency: 4,
          });
          timeline.push("containers:done");
          return res;
        },
        deleteImageFn: async (tag) => {
          timeline.push(`image:start:${tag}`);
          activeImg++;
          if (activeImg > maxImg) maxImg = activeImg;
          await new Promise((r) => setTimeout(r, 20));
          attemptedTags.push(tag);
          activeImg--;
          if (tag === tags[2]) {
            return { deleted: false, error: "Simulated daemon rmi failure" };
          }
          if (tag === tags[5]) {
            throw new Error("Simulated unexpected rmi rejection");
          }
          return { deleted: true };
        },
      });

      assert.ok(deleted, "Project must still delete cleanly despite partial container/image failures");
      const remaining = await prisma.project.findUnique({ where: { id: proj.id } });
      assert.strictEqual(remaining, null, "Project row must be deleted from DB");
      assert.strictEqual(attemptedTags.length, 9, "All 9 images must be attempted even when one fails");
      assert.ok(maxImg <= 4, `Image deletion concurrency must be <= 4, observed ${maxImg}`);
      assert.ok(maxImg >= 2, `Image deletion must run concurrently, observed ${maxImg}`);
      assert.strictEqual(timeline[0], "containers:done", "Container cleanup must complete strictly before image deletion");
      console.log(`   ✓ Bounded image concurrency (max=${maxImg}/4), partial failure resilience, and ordering verified\n`);
    }

    // ----------------------------------------------------------------
    // TEST 7: Concurrent Duplicate Project Deletion (Idempotent 404, No P2025)
    // ----------------------------------------------------------------
    console.log("[TEST 7/10] Concurrent Duplicate Project Deletion (Idempotency & IDOR)");
    {
      const dupProj = await prisma.project.create({
        data: {
          name: `P3 DupDel ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-dup",
          repositoryUrl: "https://github.com/owner/repo-dup",
        },
      });
      createdProjectIds.push(dupProj.id);

      // Cross-user IDOR attempt must return null without deleting
      const idorAttempt = await deleteUserProject(dupProj.id, userB.id, {
        cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
      });
      assert.strictEqual(idorAttempt, null, "Non-owner deleteUserProject must return null");

      const [res1, res2] = await Promise.all([
        deleteUserProject(dupProj.id, userA.id, {
          cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
        }),
        deleteUserProject(dupProj.id, userA.id, {
          cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
        }),
      ]);

      const nonNullCount = [res1, res2].filter((r) => r !== null).length;
      assert.strictEqual(nonNullCount, 1, "Exactly one concurrent delete must succeed and the other return null");
      const inDb = await prisma.project.findUnique({ where: { id: dupProj.id } });
      assert.strictEqual(inDb, null);
      console.log("   ✓ Concurrent duplicate deletion settled cleanly without P2025/500 and preserved IDOR\n");
    }

    // ----------------------------------------------------------------
    // TEST 8 & 9: Worker-vs-Project-Deletion Race & Blocking New/Restarted/Claimed Deployments
    // ----------------------------------------------------------------
    console.log("[TEST 8-9/10] Worker-vs-Deletion Race & Blocking New/Restart/Claim During Deletion");
    {
      const raceProj = await prisma.project.create({
        data: {
          name: `P3 WorkerRace ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-race",
          repositoryUrl: "https://github.com/owner/repo-race",
        },
      });
      createdProjectIds.push(raceProj.id);

      // 8a. Project deletion blocks createDeployment & restartDeploymentHandler & claimNextDeployment
      const deletingProj = await prisma.project.create({
        data: {
          name: `P3 Tombstone ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-tomb",
          repositoryUrl: "https://github.com/owner/repo-tomb",
          status: "deleting",
        },
      });
      createdProjectIds.push(deletingProj.id);

      const stoppedDep = await prisma.deployment.create({
        data: {
          projectId: deletingProj.id,
          status: "STOPPED",
          repositoryName: "owner/repo-tomb",
          repositoryUrl: "https://github.com/owner/repo-tomb",
          branch: "main",
        },
      });

      const queuedOnDeleting = await prisma.deployment.create({
        data: {
          projectId: deletingProj.id,
          status: "QUEUED",
          repositoryName: "owner/repo-tomb",
          repositoryUrl: "https://github.com/owner/repo-tomb",
          branch: "main",
        },
      });

      const createMock = createMockRes();
      await createDeployment(
        { user: { id: userA.id }, params: { projectId: deletingProj.id }, body: {} } as any,
        createMock.res
      );
      assert.strictEqual(createMock.result.statusCode, 409, "createDeployment must reject deleting project with 409");

      const restartMock = createMockRes();
      await restartDeploymentHandler(
        { user: { id: userA.id }, params: { deploymentId: stoppedDep.id } } as any,
        restartMock.res
      );
      assert.strictEqual(restartMock.result.statusCode, 409, "restartDeploymentHandler must reject deleting project with 409");

      const claimWorker = new DeploymentWorker(`p3-claim-skip-${runId}`);
      const claimed = await claimWorker.claimNextDeployment();
      assert.strictEqual(claimed, null, "claimNextDeployment must never claim QUEUED deployment of a deleting project");
      claimWorker.stop();

      await prisma.deployment.deleteMany({ where: { id: { in: [stoppedDep.id, queuedOnDeleting.id] } } });
      await prisma.project.delete({ where: { id: deletingProj.id } });

      // 8b. Active worker pipeline aborted & settled before image cleanup
      const activeDep = await prisma.deployment.create({
        data: {
          projectId: raceProj.id,
          status: "INITIALIZING",
          workerId: deploymentWorker.workerId,
          heartbeatAt: new Date(),
          repositoryName: "owner/repo-race",
          repositoryUrl: "https://github.com/owner/repo-race",
          branch: "main",
        },
      });

      let pipelineStartedResolve!: () => void;
      const pipelineStarted = new Promise<void>((r) => {
        pipelineStartedResolve = r;
      });

      // Use singleton deploymentWorker with mocked prepareWorkspaceFn to exercise real abortProjectDeployments + waitForProjectIdle
      const origPrepare = (deploymentWorker as any).prepareWorkspaceFn;
      const lateTaggedImg = `cloudforge/deployment-race-${runId}:latest`;
      let abortedSeen = false;

      (deploymentWorker as any).prepareWorkspaceFn = async (depId: string, _uid: string, opts?: { abortSignal?: AbortSignal }) => {
        pipelineStartedResolve();
        await new Promise<void>((_, reject) => {
          opts?.abortSignal?.addEventListener(
            "abort",
            async () => {
              abortedSeen = true;
              // Simulate a worker writing an imageTag right before exiting its pipeline
              await prisma.deployment.updateMany({
                where: { id: depId },
                data: { imageTag: lateTaggedImg },
              });
              reject(new Error("Deployment cancelled by user."));
            },
            { once: true }
          );
        });
      };

      const pipelinePromise = (deploymentWorker as any).executePipeline(activeDep);
      await pipelineStarted;

      const prunedAfterAbort: string[] = [];
      try {
        const deletedRace = await deleteUserProject(raceProj.id, userA.id, {
          cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
          deleteImageFn: async (tag) => {
            prunedAfterAbort.push(tag);
            return { deleted: true };
          },
          workerIdleTimeoutMs: 3000,
        });

        await pipelinePromise;
        assert.ok(deletedRace, "Project deletion must succeed after aborting active worker");
        assert.strictEqual(abortedSeen, true, "Active worker pipeline must receive abort signal during deletion");
        assert.deepStrictEqual(
          prunedAfterAbort,
          [lateTaggedImg],
          "Post-settlement inventory must include imageTag written before worker settled"
        );
      } finally {
        (deploymentWorker as any).prepareWorkspaceFn = origPrepare;
      }
      console.log("   ✓ Worker-vs-deletion abort settlement and deployment/restart/claim blocking verified\n");
    }

    // ----------------------------------------------------------------
    // TEST 10: Recovery Behavior When Previous Deletion Was Interrupted
    // ----------------------------------------------------------------
    console.log("[TEST 10/10] Recovery Behavior After Interrupted Project Deletion");
    {
      const interruptedProj = await prisma.project.create({
        data: {
          name: `P3 Interrupted ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-int",
          repositoryUrl: "https://github.com/owner/repo-int",
          status: "deleting",
        },
      });
      createdProjectIds.push(interruptedProj.id);

      const leftoverTag = `cloudforge/deployment-interrupted-${runId}:v1`;
      await prisma.deployment.create({
        data: {
          projectId: interruptedProj.id,
          status: "CANCELLED",
          repositoryName: "owner/repo-int",
          repositoryUrl: "https://github.com/owner/repo-int",
          branch: "main",
          imageTag: leftoverTag,
        },
      });

      // Backdate SystemLock.expiresAt to simulate an expired lease from a crashed process
      await prisma.systemLock.upsert({
        where: { key: `havn_delete_${interruptedProj.id}` },
        create: {
          key: `havn_delete_${interruptedProj.id}`,
          holder: `crashed-holder-${runId}`,
          acquiredAt: new Date(Date.now() - 90_000),
          expiresAt: new Date(Date.now() - 30_000),
        },
        update: {
          holder: `crashed-holder-${runId}`,
          expiresAt: new Date(Date.now() - 30_000),
        },
      });

      const prunedOnRecovery: string[] = [];
      const recovered = await deleteUserProject(interruptedProj.id, userA.id, {
        cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
        deleteImageFn: async (tag) => {
          prunedOnRecovery.push(tag);
          return { deleted: true };
        },
      });

      assert.ok(recovered, "Retry after expired deletion lease must recover and complete deletion");
      assert.deepStrictEqual(prunedOnRecovery, [leftoverTag]);
      const checkDb = await prisma.project.findUnique({ where: { id: interruptedProj.id } });
      assert.strictEqual(checkDb, null, "Interrupted project must be removed from DB after recovery");
      const leftoverLock = await prisma.systemLock.findUnique({ where: { key: `havn_delete_${interruptedProj.id}` } });
      assert.strictEqual(leftoverLock, null, "Completed recovery must release SystemLock");
      console.log("   ✓ Expired deletion lease recovery & lock release verified\n");
    }

    // ----------------------------------------------------------------
    // TEST 11: Lease Renewal (>TTL), Active Lease Blocking & Stale Release Guard
    // ----------------------------------------------------------------
    console.log("[TEST 11] Durable Lease Renewal, Active Blocking & Stale Owner Release Guard");
    {
      const renewProj = await prisma.project.create({
        data: {
          name: `P3 LeaseRenew ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-renew",
          repositoryUrl: "https://github.com/owner/repo-renew",
        },
      });
      createdProjectIds.push(renewProj.id);

      let renewCount = 0;
      let blockedWhileHeld: any = "unset";
      const deletedRenew = await deleteUserProject(renewProj.id, userA.id, {
        leaseTtlMs: 3000,
        leaseRenewMs: 800,
        onLeaseRenewed: () => {
          renewCount++;
        },
        cleanupContainersFn: async () => {
          await new Promise((r) => setTimeout(r, 1000));
          // Competing DELETE while valid lease is held must be rejected (null)
          blockedWhileHeld = await deleteUserProject(renewProj.id, userA.id, {
            cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
          });
          await new Promise((r) => setTimeout(r, 2500)); // Total > 3000ms leaseTtlMs!
          return { containerIds: [], failed: [] };
        },
      });

      assert.ok(deletedRenew, "Long-running deletion with active lease renewal must succeed past initial TTL");
      assert.ok(renewCount >= 2, `Expected >= 2 lease renewals during 3500ms cleanup, got ${renewCount}`);
      assert.strictEqual(blockedWhileHeld, null, "Second DELETE while lease is valid must return null");

      // Stale lease owner must NOT release or delete a newer owner's lease
      const staleProj = await prisma.project.create({
        data: {
          name: `P3 StaleOwner ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-stale",
          repositoryUrl: "https://github.com/owner/repo-stale",
        },
      });
      createdProjectIds.push(staleProj.id);
      const staleLockKey = `havn_delete_${staleProj.id}`;
      const newerHolder = `newer-owner-${runId}`;

      await assert.rejects(
        () =>
          deleteUserProject(staleProj.id, userA.id, {
            leaseTtlMs: 3000,
            leaseRenewMs: 10_000, // disable renewal so lease expires while cleanupContainersFn runs
            cleanupContainersFn: async () => {
              await new Promise((r) => setTimeout(r, 3200));
              // Simulate a newer owner taking over the expired lease
              await prisma.systemLock.update({
                where: { key: staleLockKey },
                data: {
                  holder: newerHolder,
                  expiresAt: new Date(Date.now() + 60_000),
                },
              });
              return { containerIds: [], failed: [] };
            },
          }),
        /Deletion lease lost/
      );

      const lockAfterStaleExit = await prisma.systemLock.findUnique({ where: { key: staleLockKey } });
      assert.strictEqual(
        lockAfterStaleExit?.holder,
        newerHolder,
        "Stale owner must NEVER release or overwrite newer owner's SystemLock"
      );
      const projStillExists = await prisma.project.findUnique({ where: { id: staleProj.id } });
      assert.ok(projStillExists, "Stale owner must abort before deleting project under stolen lease");

      await prisma.systemLock.deleteMany({ where: { key: staleLockKey } });
      await prisma.project.deleteMany({ where: { id: staleProj.id } });
      console.log("   ✓ Lease renewal, active-lease blocking, and stale-owner release guard verified\n");

      // Client Date.now() clock-skew immunity: skewed client clock must NOT cause premature lease expiry
      const skewProj = await prisma.project.create({
        data: {
          name: `P3 ClockSkew ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-skew",
          repositoryUrl: "https://github.com/owner/repo-skew",
        },
      });
      createdProjectIds.push(skewProj.id);
      const origDateNow = Date.now;
      try {
        // Simulate client clock 60s behind/ahead
        Date.now = () => origDateNow() - 60_000;
        const deletedSkew = await deleteUserProject(skewProj.id, userA.id, {
          leaseTtlMs: 3000,
          leaseRenewMs: 800,
          cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
        });
        assert.ok(deletedSkew, "Deletion lease must rely on PostgreSQL clock, not client Date.now()");
      } finally {
        Date.now = origDateNow;
        await prisma.systemLock.deleteMany({ where: { key: `havn_delete_${skewProj.id}` } }).catch(() => {});
        await prisma.project.deleteMany({ where: { id: skewProj.id } }).catch(() => {});
      }
      console.log("   ✓ Client/DB clock-skew immunity verified\n");
    }

    // ----------------------------------------------------------------
    // TEST 12: Cross-Process Split API (ENABLE_DEPLOYMENT_WORKER=false) & Remote Worker Heartbeat Abort
    // ----------------------------------------------------------------
    console.log("[TEST 12] Cross-Process API/Worker Split Cancellation & Docker Build Subprocess Termination");
    {
      const path = await import("path");
      const { EventEmitter } = await import("events");
      const { PassThrough } = await import("stream");
      const { executeDockerBuild } = await import("../docker.service");
      const { SCRATCH_ROOT_DIR } = await import("../../constants/build.constants");

      const splitProj = await prisma.project.create({
        data: {
          name: `P3 SplitCancel ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-split",
          repositoryUrl: "https://github.com/owner/repo-split",
        },
      });
      createdProjectIds.push(splitProj.id);

      const splitDep = await prisma.deployment.create({
        data: {
          projectId: splitProj.id,
          status: "INITIALIZING",
          workerId: `remote-worker-${runId}`,
          heartbeatAt: new Date(),
          repositoryName: "owner/repo-split",
          repositoryUrl: "https://github.com/owner/repo-split",
          branch: "main",
        },
      });

      // Separate worker instance (isolated from singleton deploymentWorker)
      const remoteWorker = new DeploymentWorker(`remote-worker-${runId}`);
      const remoteAbort = new AbortController();
      (remoteWorker as any).activeAborts.set(splitDep.id, remoteAbort);

      let childKilled = false;
      let buildStartedResolve!: () => void;
      const buildStarted = new Promise<void>((r) => {
        buildStartedResolve = r;
      });

      const splitWsDir = path.resolve(SCRATCH_ROOT_DIR, splitDep.id);
      const buildPromise = executeDockerBuild(
        {
          deploymentId: splitDep.id,
          workspaceDir: splitWsDir,
          repoDir: path.join(splitWsDir, "repo"),
          dockerfilePath: "Dockerfile",
          commitSha: "abcdef1234567890",
          commitMsg: "split test",
          commitAuthor: "tester",
          imageTag: `cloudforge/deployment-${splitDep.id}:abcdef1`,
        },
        undefined,
        {
          abortSignal: remoteAbort.signal,
          verifyDaemonOverride: async () => {},
          spawnOverride: () => {
            const fakeChild: any = new EventEmitter();
            fakeChild.stdout = new PassThrough();
            fakeChild.stderr = new PassThrough();
            fakeChild.kill = () => {
              childKilled = true;
              fakeChild.emit("close", 130);
            };
            setImmediate(() => buildStartedResolve());
            return fakeChild;
          },
        }
      );

      await buildStarted;

      // Simulate API process deleting project with ENABLE_DEPLOYMENT_WORKER=false (no local activeAborts access)
      process.env.ENABLE_DEPLOYMENT_WORKER = "false";
      const apiDeleted = await deleteUserProject(splitProj.id, userA.id);
      assert.ok(apiDeleted, "API-only deleteUserProject must succeed without local Docker");
      process.env.ENABLE_DEPLOYMENT_WORKER = "true";

      // Remote worker observes deletion/cancellation through PostgreSQL pulseHeartbeat()
      const hbOk = await remoteWorker.pulseHeartbeat(splitDep.id);
      assert.strictEqual(hbOk, false, "Remote worker pulseHeartbeat must detect deleted/cancelled job");
      assert.strictEqual(remoteAbort.signal.aborted, true, "Remote worker AbortController must fire via DB");

      await assert.rejects(() => buildPromise, /cancelled by user/i);
      assert.strictEqual(childKilled, true, "Cancelled Docker build subprocess must be terminated");
      remoteWorker.stop();
      console.log("   ✓ API-only delete + separate worker PostgreSQL heartbeat abort & subprocess termination verified\n");
    }

    // ----------------------------------------------------------------
    // TEST 13: Orphaned HAVN-Labeled Image Reconciliation & Shared-Image Safety
    // ----------------------------------------------------------------
    console.log("[TEST 13] Orphaned HAVN Image Reconciliation & Shared-Image Protection");
    {
      const keepProj = await prisma.project.create({
        data: {
          name: `P3 ReconcileKeep ${runId}`,
          userId: userA.id,
          repositoryName: "owner/repo-keep",
          repositoryUrl: "https://github.com/owner/repo-keep",
        },
      });
      createdProjectIds.push(keepProj.id);

      const sharedKeepTag = `cloudforge/deployment-shared-rec-${runId}:v1`;
      const activeKeepTag = `cloudforge/deployment-active-rec-${runId}:v1`;
      const orphanTag = `cloudforge/deployment-orphan-rec-${runId}:v1`;

      const activeDep = await prisma.deployment.create({
        data: {
          projectId: keepProj.id,
          status: "BUILT",
          repositoryName: "owner/repo-keep",
          repositoryUrl: "https://github.com/owner/repo-keep",
          branch: "main",
          imageTag: activeKeepTag,
        },
      });

      await prisma.deployment.create({
        data: {
          projectId: keepProj.id,
          status: "BUILT",
          repositoryName: "owner/repo-keep",
          repositoryUrl: "https://github.com/owner/repo-keep",
          branch: "main",
          imageTag: sharedKeepTag,
        },
      });

      const recWorker = new DeploymentWorker(`p3-img-reconciler-${runId}`);
      const deletedOrphans: string[] = [];

      await recWorker.reconcileRunningDeployments(
        undefined,
        undefined,
        async () => [],
        undefined,
        async () => [
          // 1. Verifiably orphaned HAVN image (deployment & project gone, no DB references) -> DELETE
          { imageTag: orphanTag, projectId: `deleted-proj-${runId}`, deploymentId: `deleted-dep-${runId}` },
          // 2. Its original deploymentId is gone, BUT keepProj still has a deployment referencing sharedKeepTag -> KEEP!
          { imageTag: sharedKeepTag, projectId: `deleted-proj-${runId}`, deploymentId: `deleted-shared-${runId}` },
          // 3. Active BUILT deployment still exists -> KEEP!
          { imageTag: activeKeepTag, projectId: keepProj.id, deploymentId: activeDep.id },
        ],
        async (tag) => {
          deletedOrphans.push(tag);
          return { deleted: true };
        }
      );

      recWorker.stop();
      assert.deepStrictEqual(
        deletedOrphans,
        [orphanTag],
        "Orphan reconciliation must delete only unreferenced orphaned HAVN images and preserve shared/active images"
      );

      await prisma.deployment.deleteMany({ where: { projectId: keepProj.id } });
      await prisma.project.deleteMany({ where: { id: keepProj.id } });
      console.log("   ✓ Orphaned HAVN image reconciliation & shared-image safety verified\n");
    }

    // ----------------------------------------------------------------
    // TEST 14: Global Shared Docker Cleanup Semaphore Across Concurrent Deletions
    // ----------------------------------------------------------------
    console.log("[TEST 14] Global Shared Semaphore Across Concurrent Project Deletions (limit=4)");
    {
      const p1 = await prisma.project.create({
        data: { name: `P3 Global1 ${runId}`, userId: userA.id, repositoryName: "o/r1", repositoryUrl: "https://github.com/o/r1" },
      });
      const p2 = await prisma.project.create({
        data: { name: `P3 Global2 ${runId}`, userId: userA.id, repositoryName: "o/r2", repositoryUrl: "https://github.com/o/r2" },
      });
      createdProjectIds.push(p1.id, p2.id);

      for (let i = 0; i < 6; i++) {
        await prisma.deployment.create({
          data: { projectId: p1.id, status: "BUILT", repositoryName: "o/r1", repositoryUrl: "https://github.com/o/r1", branch: "main", imageTag: `cloudforge/g1-${runId}-${i}:v1` },
        });
        await prisma.deployment.create({
          data: { projectId: p2.id, status: "BUILT", repositoryName: "o/r2", repositoryUrl: "https://github.com/o/r2", branch: "main", imageTag: `cloudforge/g2-${runId}-${i}:v1` },
        });
      }

      let globalActive = 0;
      let globalMax = 0;
      const trackDelete = async (_tag: string) => {
        globalActive++;
        if (globalActive > globalMax) globalMax = globalActive;
        await new Promise((r) => setTimeout(r, 25));
        globalActive--;
        return { deleted: true };
      };

      await Promise.all([
        deleteUserProject(p1.id, userA.id, {
          cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
          deleteImageFn: trackDelete,
        }),
        deleteUserProject(p2.id, userA.id, {
          cleanupContainersFn: async () => ({ containerIds: [], failed: [] }),
          deleteImageFn: trackDelete,
        }),
      ]);

      assert.ok(globalMax <= 4, `Global concurrent Docker image cleanups must stay <= 4, observed ${globalMax}`);
      assert.ok(globalMax >= 2, `Expected concurrent execution, observed ${globalMax}`);
      console.log(`   ✓ Global shared semaphore enforced across concurrent deletions (max=${globalMax}/4)\n`);
    }

    console.log("==================================================================");
    console.log("  ALL 14 PHASE 3 PROJECT DELETION TESTS PASSED SUCCESSFULLY!      ");
    console.log("==================================================================");
  } finally {
    deploymentWorker.stop();
    if (savedWorkerEnv === undefined) delete process.env.ENABLE_DEPLOYMENT_WORKER;
    else process.env.ENABLE_DEPLOYMENT_WORKER = savedWorkerEnv;

    try {
      await prisma.systemLock
        .deleteMany({
          where: { key: "havn_reconciler", holder: `p3-img-reconciler-${runId}` },
        })
        .catch(() => {});
      if (createdProjectIds.length > 0) {
        await prisma.deployment.deleteMany({ where: { projectId: { in: createdProjectIds } } });
        await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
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
}

runTests().catch((err) => {
  console.error("\n❌ Phase 3 deletion test failed:", err);
  process.exit(1);
});
