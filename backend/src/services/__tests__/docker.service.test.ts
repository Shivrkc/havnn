import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import { spawn } from "child_process";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import {
  executeDockerBuild,
  inspectDockerImageSize,
  deleteDockerImage,
  buildDockerBuildArgs,
  buildApplicationContainerArgs,
  BuildLogBatcher,
  BUILD_LOG_FLUSH_INTERVAL_MS,
} from "../docker.service";
import { assertUntrustedDockerExecutionAllowed } from "../deployment.worker";
import { BuildContext } from "../git.service";
import { MAX_IMAGE_SIZE_BYTES, SCRATCH_ROOT_DIR } from "../../constants/build.constants";
import { LogStream } from "@prisma/client";

async function runTests() {
  console.log("==================================================================");
  console.log("  PHASE 1.3 DOCKER BUILD ENGINE: FOCUSED SECURITY VERIFICATION    ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const createdImageTags = new Set<string>();
  let testUser: any;
  let testProject: any;

  try {
    await verifyTestDatabaseIdentity(prisma);

    // Create shared test user & project in PostgreSQL
    testUser = await prisma.user.create({
      data: {
        name: "Docker Verification User",
        email: `docker-verify-${runId}@example.com`,
      },
    });

    testProject = await prisma.project.create({
      data: {
        name: `docker-verify-proj-${runId}`,
        userId: testUser.id,
      },
    });
    // ----------------------------------------------------------------
    // TEST 1: TIMEOUT HANDLING
    // ----------------------------------------------------------------
    console.log("[TEST 1/7] Timeout Handling & Process Termination");
    {
      const timeoutDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-timeout",
          repositoryUrl: "https://github.com/test/repo-timeout",
          branch: "main",
          status: "INITIALIZING",
        },
      });

      const timeoutWorkspace = path.resolve(SCRATCH_ROOT_DIR, timeoutDeployment.id);
      const timeoutRepo = path.join(timeoutWorkspace, "repo");
      await fs.promises.mkdir(timeoutRepo, { recursive: true });

      // Dockerfile runs a 10s sleep while timeout is set to 1.5s
      await fs.promises.writeFile(
        path.join(timeoutRepo, "Dockerfile"),
        "FROM alpine:latest\nRUN sleep 10\n"
      );

      const timeoutTag = `cloudforge/deployment-${timeoutDeployment.id}:timeout`;
      const timeoutContext: BuildContext = {
        deploymentId: timeoutDeployment.id,
        workspaceDir: timeoutWorkspace,
        repoDir: timeoutRepo,
        dockerfilePath: "Dockerfile",
        commitSha: "1111111111111111111111111111111111111111",
        commitMsg: "Timeout test",
        commitAuthor: "Tester <test@example.com>",
        imageTag: timeoutTag,
      };

      let spawnedPid: number | undefined;
      let spawnedAt = 0;
      let childClosedPromise: Promise<number> | undefined;
      await assert.rejects(
        async () =>
          executeDockerBuild(timeoutContext, undefined, {
            timeoutMs: 1500,
            verifyDaemonOverride: async () => {},
            spawnOverride: (_command, _args, opts) => {
              spawnedAt = Date.now();
              const child = spawn(
                process.execPath,
                ["-e", "setInterval(() => {}, 1000)"],
                {
                  cwd: opts.cwd,
                  env: opts.env,
                  shell: false,
                  windowsHide: true,
                  detached: opts.detached,
                }
              );
              spawnedPid = child.pid;
              childClosedPromise = new Promise<number>((resolve) => {
                child.once("close", () => resolve(Date.now()));
              });
              return child;
            },
          }),
        /Docker build timed out/
      );
      assert.ok(spawnedAt > 0 && childClosedPromise, "Timeout child process must be spawned and tracked");
      const childClosedAt = await childClosedPromise;
      const elapsed = childClosedAt - spawnedAt;

      // Verify the timed-out child process was actually terminated by the OS process-tree killer
      assert.ok(spawnedPid && spawnedPid > 0, "Spawned child process PID must be captured");
      let childStillAlive = true;
      try {
        process.kill(spawnedPid, 0);
      } catch {
        childStillAlive = false;
      }
      assert.strictEqual(childStillAlive, false, `Timed-out child process (PID ${spawnedPid}) must be terminated`);

      // Verify build process aborted and closed near the 1.5s timeout threshold (excluding DB round-trip latency)
      assert.ok(elapsed < 6000, `Build should abort near timeout threshold (took ${elapsed}ms)`);

      // Verify Deployment state in DB
      const depInDb = await prisma.deployment.findUnique({
        where: { id: timeoutDeployment.id },
      });
      assert.strictEqual(depInDb?.status, "FAILED", "Deployment status must be FAILED on timeout");
      assert.strictEqual(depInDb?.exitCode, 1, "Exit code must be recorded as 1");
      assert.ok(depInDb?.errorMessage?.includes("Docker build timed out"), "Error message must reflect timeout");
      assert.ok((depInDb?.durationMs ?? 0) >= 1000, "Duration must be recorded");

      // Verify workspace cleanup on timeout
      assert.strictEqual(fs.existsSync(timeoutWorkspace), false, "Workspace must be removed on timeout");

      // Verify timeout log in DB
      const logs = await prisma.buildLog.findMany({
        where: { deploymentId: timeoutDeployment.id },
        orderBy: { sequence: "asc" },
      });
      const timeoutLog = logs.find((l) => l.line.includes("timed out"));
      assert.ok(timeoutLog, "Timeout log line must be captured and persisted");

      console.log("   ✓ Process terminated cleanly, status=FAILED, workspace removed, logs persisted\n");
    }

    // ----------------------------------------------------------------
    // TEST 2: IMAGE SIZE LIMIT ENFORCEMENT
    // ----------------------------------------------------------------
    console.log("[TEST 2/7] Image Size Limit Enforcement (> MAX_IMAGE_SIZE_BYTES)");
    {
      const sizeDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-oversized",
          repositoryUrl: "https://github.com/test/repo-oversized",
          branch: "main",
          status: "INITIALIZING",
        },
      });

      const sizeWorkspace = path.resolve(SCRATCH_ROOT_DIR, sizeDeployment.id);
      const sizeRepo = path.join(sizeWorkspace, "repo");
      await fs.promises.mkdir(sizeRepo, { recursive: true });

      await fs.promises.writeFile(
        path.join(sizeRepo, "Dockerfile"),
        "FROM hello-world:latest\nCMD [\"echo\", \"size-test\"]\n"
      );

      const sizeTag = `cloudforge/deployment-${sizeDeployment.id}:oversized`;
      const sizeContext: BuildContext = {
        deploymentId: sizeDeployment.id,
        workspaceDir: sizeWorkspace,
        repoDir: sizeRepo,
        dockerfilePath: "Dockerfile",
        commitSha: "2222222222222222222222222222222222222222",
        commitMsg: "Oversized test",
        commitAuthor: "Tester <test@example.com>",
        imageTag: sizeTag,
      };

      // Mock inspect function returning MAX_IMAGE_SIZE_BYTES + 1024 bytes (2GB + 1KB)
      const mockOversizedSize = MAX_IMAGE_SIZE_BYTES + 1024;
      await assert.rejects(
        async () =>
          executeDockerBuild(sizeContext, undefined, {
            inspectSizeOverride: async () => mockOversizedSize,
          }),
        /Docker image size limit exceeded/
      );

      // Verify Deployment state in DB
      const depInDb = await prisma.deployment.findUnique({
        where: { id: sizeDeployment.id },
      });
      assert.strictEqual(depInDb?.status, "FAILED", "Deployment status must be FAILED for oversized image");
      assert.strictEqual(depInDb?.exitCode, 1, "Exit code must be 1");
      assert.ok(depInDb?.errorMessage?.includes("Docker image size limit exceeded"));

      // Verify oversized image was deleted from daemon
      await assert.rejects(
        async () => inspectDockerImageSize(sizeTag),
        /Failed to inspect image size/,
        "Oversized image must be purged from local daemon"
      );

      // Verify workspace is removed
      assert.strictEqual(fs.existsSync(sizeWorkspace), false, "Workspace must be cleaned up");

      // Verify system logs recorded the size rejection and deletion
      const logs = await prisma.buildLog.findMany({
        where: { deploymentId: sizeDeployment.id },
        orderBy: { sequence: "asc" },
      });
      const limitLog = logs.find((l) => l.line.includes("limit exceeded"));
      const purgeLog = logs.find((l) => l.line.includes("Oversized image removed"));
      assert.ok(limitLog, "Rejection log must be recorded");
      assert.ok(purgeLog, "Image deletion log must be recorded");

      console.log("   ✓ Oversized image rejected, tag purged, status=FAILED, workspace cleaned\n");
    }

    // ----------------------------------------------------------------
    // TEST 3: DOCKER DAEMON UNAVAILABLE
    // ----------------------------------------------------------------
    console.log("[TEST 3/7] Docker Daemon Unavailable / Unresponsive");
    {
      const daemonDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-nodaemon",
          repositoryUrl: "https://github.com/test/repo-nodaemon",
          branch: "main",
          status: "INITIALIZING",
        },
      });

      const daemonWorkspace = path.resolve(SCRATCH_ROOT_DIR, daemonDeployment.id);
      const daemonRepo = path.join(daemonWorkspace, "repo");
      await fs.promises.mkdir(daemonRepo, { recursive: true });

      await fs.promises.writeFile(
        path.join(daemonRepo, "Dockerfile"),
        "FROM hello-world:latest\n"
      );

      const daemonTag = `cloudforge/deployment-${daemonDeployment.id}:nodaemon`;
      const daemonContext: BuildContext = {
        deploymentId: daemonDeployment.id,
        workspaceDir: daemonWorkspace,
        repoDir: daemonRepo,
        dockerfilePath: "Dockerfile",
        commitSha: "3333333333333333333333333333333333333333",
        commitMsg: "Daemon test",
        commitAuthor: "Tester <test@example.com>",
        imageTag: daemonTag,
      };

      // Mock daemon check throwing an error
      await assert.rejects(
        async () =>
          executeDockerBuild(daemonContext, undefined, {
            verifyDaemonOverride: async () => {
              throw new Error("Docker daemon is unavailable or returned exit code 1.");
            },
          }),
        /Docker daemon is unavailable/
      );

      // Verify Deployment state in DB
      const depInDb = await prisma.deployment.findUnique({
        where: { id: daemonDeployment.id },
      });
      assert.strictEqual(depInDb?.status, "FAILED", "Deployment must be FAILED on daemon error");
      assert.strictEqual(depInDb?.exitCode, 1);
      assert.ok(depInDb?.errorMessage?.includes("Docker daemon is unavailable"));

      // Verify workspace is cleaned up
      assert.strictEqual(fs.existsSync(daemonWorkspace), false, "Workspace must be cleaned up on daemon error");

      // Verify system log in DB
      const logs = await prisma.buildLog.findMany({
        where: { deploymentId: daemonDeployment.id },
      });
      assert.ok(logs.some((l) => l.line.includes("Docker daemon check failed")));

      console.log("   ✓ Daemon failure intercepted before build, status=FAILED, workspace cleaned\n");
    }

    // ----------------------------------------------------------------
    // TEST 4: BUILD LOG FINAL FLUSH
    // ----------------------------------------------------------------
    console.log("[TEST 4/7] Build Log Final Flush Verification");
    {
      const flushDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-flush",
          repositoryUrl: "https://github.com/test/repo-flush",
          branch: "main",
          status: "INITIALIZING",
        },
      });

      const batcher = new BuildLogBatcher(flushDeployment.id);

      // Push 30 logs in rapid succession
      for (let i = 1; i <= 30; i++) {
        batcher.pushLine(`Flush test line ${i}`, LogStream.STDOUT);
      }

      // Add final system status line right before closing
      batcher.pushLine("[SYSTEM] Final log line before terminal completion", LogStream.SYSTEM);

      // Perform final flush
      await batcher.flushAll();

      // Query database
      const dbLogs = await prisma.buildLog.findMany({
        where: { deploymentId: flushDeployment.id },
        orderBy: { sequence: "asc" },
      });

      assert.strictEqual(dbLogs.length, 31, "All 31 lines including final trailing line must be in DB");
      assert.strictEqual(dbLogs[30].line, "[SYSTEM] Final log line before terminal completion");
      assert.strictEqual(dbLogs[30].sequence, 31);
      assert.strictEqual(dbLogs[30].stream, LogStream.SYSTEM);

      console.log("   ✓ All trailing log lines flushed and persisted before terminal update\n");
    }

    // ----------------------------------------------------------------
    // TEST 5: BUILD LOG CONCURRENCY & STRICT ORDERING
    // ----------------------------------------------------------------
    console.log("[TEST 5/7] Build Log Concurrency, Ordering & Gap-Free Sequence");
    {
      const concurDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-concur",
          repositoryUrl: "https://github.com/test/repo-concur",
          branch: "main",
          status: "INITIALIZING",
        },
      });

      const batcher = new BuildLogBatcher(concurDeployment.id);
      const secret = "ghp_superSecretTokenForConcurrency123";

      // Concurrently emit stdout and stderr lines
      const totalLines = 80;
      for (let i = 1; i <= totalLines; i++) {
        const stream = i % 3 === 0 ? LogStream.SYSTEM : i % 2 === 0 ? LogStream.STDOUT : LogStream.STDERR;
        const text = i === 42 ? `Token leak check: ${secret}` : `Concurrent line ${i}`;
        batcher.pushLine(text, stream, secret);
      }

      await batcher.flushAll();

      const logs = await prisma.buildLog.findMany({
        where: { deploymentId: concurDeployment.id },
        orderBy: { sequence: "asc" },
      });

      assert.strictEqual(logs.length, totalLines, `Must contain exactly ${totalLines} logs`);

      // Verify sequence is strictly 1..totalLines with no gaps, duplicates, or negative sequences
      for (let i = 0; i < totalLines; i++) {
        assert.strictEqual(logs[i].sequence, i + 1, `Sequence must strictly be ${i + 1}`);
      }

      // Verify stream mapping integrity
      assert.strictEqual(logs[0].stream, LogStream.STDERR); // i = 1
      assert.strictEqual(logs[1].stream, LogStream.STDOUT); // i = 2
      assert.strictEqual(logs[2].stream, LogStream.SYSTEM); // i = 3

      // Verify token redaction across concurrent lines
      const line42 = logs[41];
      assert.strictEqual(line42.sequence, 42);
      assert.strictEqual(line42.line.includes(secret), false, "Secret must be redacted");
      assert.strictEqual(line42.line.includes("[REDACTED_TOKEN]"), true, "Token replaced with [REDACTED_TOKEN]");

      console.log("   ✓ Gap-free monotonic sequence 1..80 verified; streams & redaction verified\n");
    }

    // ----------------------------------------------------------------
    // TEST 6: SUCCESSFUL IMAGE RETENTION & RUNTIME READINESS
    // ----------------------------------------------------------------
    console.log("[TEST 6/7] Successful Build Image Retention & Workspace Removal");
    {
      const successDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-retention",
          repositoryUrl: "https://github.com/test/repo-retention",
          branch: "main",
          status: "INITIALIZING",
        },
      });

      const successWorkspace = path.resolve(SCRATCH_ROOT_DIR, successDeployment.id);
      const successRepo = path.join(successWorkspace, "repo");
      await fs.promises.mkdir(successRepo, { recursive: true });

      await fs.promises.writeFile(
        path.join(successRepo, "Dockerfile"),
        "FROM hello-world:latest\nCMD [\"echo\", \"retention-test\"]\n"
      );

      const successTag = `cloudforge/deployment-${successDeployment.id}:retained`;
      createdImageTags.add(successTag);
      const successContext: BuildContext = {
        deploymentId: successDeployment.id,
        workspaceDir: successWorkspace,
        repoDir: successRepo,
        dockerfilePath: "Dockerfile",
        commitSha: "6666666666666666666666666666666666666666",
        commitMsg: "Retention test",
        commitAuthor: "Tester <test@example.com>",
        imageTag: successTag,
      };

      const result = await executeDockerBuild(successContext);

      // Verify result and DB
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(result.imageTag, successTag);

      const depInDb = await prisma.deployment.findUnique({
        where: { id: successDeployment.id },
      });
      assert.strictEqual(depInDb?.status, "BUILT");
      assert.strictEqual(depInDb?.exitCode, 0);

      // Verify image exists in Docker daemon
      const imageSize = await inspectDockerImageSize(successTag);
      assert.ok(imageSize > 0, "Image must exist in Docker daemon");

      // Verify workspace is completely removed
      assert.strictEqual(fs.existsSync(successWorkspace), false, "Workspace directory must be cleaned up");

      console.log("   ✓ Image retained in Docker daemon for runtime phase, workspace cleaned\n");

      // ----------------------------------------------------------------
      // TEST 7: SPECIFIC OVERSIZED IMAGE CLEANUP (NO GLOBAL PRUNING)
      // ----------------------------------------------------------------
      console.log("[TEST 7/7] Specific Image Deletion (No Global Pruning)");
      {
        // Delete only the successTag
        await deleteDockerImage(successTag);

        // Verify successTag is gone
        await assert.rejects(
          async () => inspectDockerImageSize(successTag),
          /Failed to inspect image size/,
          "Specific tag must be deleted"
        );

        // Verify base images (hello-world & alpine) remain completely intact
        const helloSize = await inspectDockerImageSize("hello-world:latest");
        assert.ok(helloSize > 0, "hello-world:latest must not be deleted");

        const alpineSize = await inspectDockerImageSize("alpine:latest");
        assert.ok(alpineSize > 0, "alpine:latest must not be deleted");

        console.log("   ✓ Specific tag deleted cleanly without affecting base images or global daemon\n");
      }
    }

    // ----------------------------------------------------------------
    // TEST 8: BUILD LOG FLUSH FAILURE RECOVERY & SEQUENCE PRESERVATION
    // ----------------------------------------------------------------
    console.log("[TEST 8/8] Build Log Flush Failure Recovery & Sequence Preservation");
    {
      const failDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-fail-flush",
          repositoryUrl: "https://github.com/test/repo-fail-flush",
          branch: "main",
          status: "INITIALIZING",
        },
      });

      const batcher = new BuildLogBatcher(failDeployment.id);

      // Push initial lines
      batcher.pushLine("Line 1", LogStream.STDOUT);
      batcher.pushLine("Line 2", LogStream.STDOUT);
      batcher.pushLine("Line 3", LogStream.STDERR);

      // Mock prisma.buildLog.createMany to simulate temporary DB failure
      const originalCreateMany = prisma.buildLog.createMany;
      let failOnce = true;
      (prisma.buildLog as any).createMany = async (...args: any[]) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("Simulated database connection failure");
        }
        return (originalCreateMany as any).apply(prisma.buildLog, args);
      };

      try {
        // Attempt flush which fails
        await assert.rejects(
          async () => batcher.flush(),
          /Simulated database connection failure/
        );

        // Verify that in the database, 0 lines were persisted
        const logsAfterFail = await prisma.buildLog.findMany({
          where: { deploymentId: failDeployment.id },
        });
        assert.strictEqual(logsAfterFail.length, 0, "No logs should be persisted on failure");

        // Push another line after failure
        batcher.pushLine("Line 4 after recovery", LogStream.SYSTEM);

        // Now retry/flushAll - this should succeed and persist ALL lines in exact original sequence order
        await batcher.flushAll();

        const logsAfterSuccess = await prisma.buildLog.findMany({
          where: { deploymentId: failDeployment.id },
          orderBy: { sequence: "asc" },
        });

        assert.strictEqual(logsAfterSuccess.length, 4, "All 4 lines must be persisted without data loss");
        assert.strictEqual(logsAfterSuccess[0].line, "Line 1");
        assert.strictEqual(logsAfterSuccess[0].sequence, 1);
        assert.strictEqual(logsAfterSuccess[1].line, "Line 2");
        assert.strictEqual(logsAfterSuccess[1].sequence, 2);
        assert.strictEqual(logsAfterSuccess[2].line, "Line 3");
        assert.strictEqual(logsAfterSuccess[2].sequence, 3);
        assert.strictEqual(logsAfterSuccess[3].line, "Line 4 after recovery");
        assert.strictEqual(logsAfterSuccess[3].sequence, 4);

        console.log("   ✓ Failed batch preserved, sequence numbers gap-free, and re-flushed successfully\n");
      } finally {
        prisma.buildLog.createMany = originalCreateMany;
      }
    }

    // ----------------------------------------------------------------
    // TEST 9: DOCKER INSPECT / DELETE SPAWN ERROR EVENT HANDLING
    // ----------------------------------------------------------------
    console.log("[TEST 9/9] Docker Inspect / Delete Spawn Error Event Handling");
    {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const cp = require("child_process");
      const originalSpawn = cp.spawn;

      try {
        const { EventEmitter } = await import("events");

        cp.spawn = () => {
          const fakeChild: any = new EventEmitter();
          fakeChild.stdout = new EventEmitter();
          fakeChild.stderr = new EventEmitter();
          setImmediate(() => {
            fakeChild.emit("error", new Error("spawn ENOENT: docker not found"));
          });
          return fakeChild;
        };

        // 1. Verify inspectDockerImageSize rejects cleanly on spawn error without crashing process
        await assert.rejects(
          async () => inspectDockerImageSize("test-tag:missing"),
          /Failed to spawn docker inspect for test-tag:missing: spawn ENOENT/
        );

        // 2. Verify deleteDockerImage catches spawn error and resolves without throwing unhandled error
        await deleteDockerImage("test-tag:missing");

        console.log("   ✓ Child process spawn errors handled gracefully without unhandled exceptions");

        // 3. Verify inspectDockerImageSize rejects cleanly on timeout without hanging
        cp.spawn = () => {
          const fakeChild: any = new EventEmitter();
          fakeChild.stdout = new EventEmitter();
          fakeChild.stderr = new EventEmitter();
          // Simulates unresponsive/hung child process that never emits error or close
          return fakeChild;
        };

        await assert.rejects(
          async () => inspectDockerImageSize("test-tag:hung", 100),
          /docker inspect for test-tag:hung timed out/
        );

        // 4. Verify deleteDockerImage resolves gracefully on timeout without hanging
        await deleteDockerImage("test-tag:hung", 100);

        console.log("   ✓ Process timeouts for inspect and delete handled deterministically without process hang\n");
      } finally {
        cp.spawn = originalSpawn;
      }
    }

    // ----------------------------------------------------------------
    // TEST 10: BATCHER FLUSH CADENCE & 50-ENTRY THRESHOLD FLUSH
    // ----------------------------------------------------------------
    console.log("[TEST 10/10] BuildLogBatcher Flush Interval & 50-Entry Immediate Flush");
    {
      assert(
        BUILD_LOG_FLUSH_INTERVAL_MS >= 500 && BUILD_LOG_FLUSH_INTERVAL_MS <= 1000,
        `BUILD_LOG_FLUSH_INTERVAL_MS (${BUILD_LOG_FLUSH_INTERVAL_MS}ms) must be within 500-1000ms`
      );
      assert.strictEqual(BuildLogBatcher.FLUSH_BATCH_THRESHOLD, 50);

      const batchDeployment = await prisma.deployment.create({
        data: {
          projectId: testProject.id,
          repositoryName: "test/repo-batch-threshold",
          repositoryUrl: "https://github.com/test/repo-batch-threshold",
          branch: "main",
          status: "BUILDING",
        },
      });
      const ws = path.resolve(SCRATCH_ROOT_DIR, batchDeployment.id);
      const repo = path.join(ws, "repo");
      await fs.promises.mkdir(repo, { recursive: true });
      await fs.promises.writeFile(path.join(repo, "Dockerfile"), "FROM alpine:latest\n");

      const ctx: BuildContext = {
        deploymentId: batchDeployment.id,
        workspaceDir: ws,
        repoDir: repo,
        dockerfilePath: "Dockerfile",
        commitSha: "3333333333333333333333333333333333333333",
        commitMsg: "Batch threshold test",
        commitAuthor: "Tester <test@example.com>",
        imageTag: `cloudforge/deployment-${batchDeployment.id}:batch`,
      };

      const origCreateMany = prisma.buildLog.createMany.bind(prisma.buildLog);
      const batchSizes: number[] = [];
      (prisma.buildLog as any).createMany = async (args: any) => {
        if (Array.isArray(args?.data)) {
          batchSizes.push(args.data.length);
        }
        return origCreateMany(args);
      };

      try {
        await executeDockerBuild(ctx, undefined, {
          verifyDaemonOverride: async () => {},
          inspectSizeOverride: async () => 512,
          spawnOverride: (_cmd, _args, opts) =>
            spawn(
              process.execPath,
              [
                "-e",
                "for(let i=1;i<=60;i++) console.log('burst-line-'+i); setTimeout(()=>process.exit(0), 60);",
              ],
              {
                cwd: opts.cwd,
                env: opts.env,
                shell: false,
                windowsHide: true,
                detached: opts.detached,
              }
            ),
        });

        assert(
          batchSizes.includes(50),
          `Expected immediate 50-entry batch flush during 60-line burst; observed batch sizes: ${JSON.stringify(batchSizes)}`
        );
        const totalPersisted = await prisma.buildLog.count({
          where: { deploymentId: batchDeployment.id },
        });
        assert(totalPersisted >= 62, `Expected >= 62 logs persisted (60 stdout + system logs), got ${totalPersisted}`);
        console.log(`   ✓ 50-entry threshold immediate flush & ${BUILD_LOG_FLUSH_INTERVAL_MS}ms cadence verified (batches: ${JSON.stringify(batchSizes)})\n`);
      } finally {
        (prisma.buildLog as any).createMany = origCreateMany;
        await fs.promises.rm(ws, { recursive: true, force: true }).catch(() => {});
        await prisma.deployment.deleteMany({ where: { id: batchDeployment.id } }).catch(() => {});
      }
    }

    // ----------------------------------------------------------------
    // TEST 10: CONTAINER & BUILD HARDENING FLAGS & PRODUCTION GUARD
    // ----------------------------------------------------------------
    console.log("[TEST 10/10] Container Hardening Flags, Build Network & Production Guard");
    {
      const runArgs = buildApplicationContainerArgs({
        deploymentId: "dep-hardened-1",
        projectId: "proj-hardened-1",
        imageTag: "cloudforge/deployment-dep-hardened-1:abc1234",
        internalPort: 8080,
        containerUser: "10001:10001",
        network: "havn-isolated-net",
        envVars: {
          NODE_ENV: "production",
          "BAD;KEY": "evil",
        },
      });

      assert(runArgs.includes("--cap-drop=ALL"), "Must drop all Linux capabilities");
      assert(runArgs.includes("no-new-privileges:true"), "Must enforce no-new-privileges");
      assert(runArgs.includes("--read-only"), "Must enforce read-only rootfs by default");
      assert(runArgs.includes("/tmp:rw,noexec,nosuid,size=64m"), "Must mount bounded noexec /tmp");
      assert(runArgs.includes("/var/tmp:rw,noexec,nosuid,size=32m"), "Must mount bounded noexec /var/tmp");
      assert(runArgs.includes("/run:rw,noexec,nosuid,size=16m"), "Must mount bounded noexec /run");
      assert(runArgs.includes("10001:10001"), "Must support non-root --user");
      assert(runArgs.includes("havn-isolated-net"), "Must support isolated --network");
      assert(runArgs.includes("127.0.0.1::8080"), "Must bind loopback-only dynamic port");
      assert(runArgs.includes("--memory") && runArgs.includes("--cpus") && runArgs.includes("--pids-limit"), "Must preserve resource quotas");
      assert(!runArgs.some((a) => a.includes("BAD;KEY")), "Must reject invalid env var keys");
      assert(!runArgs.some((a) => a.includes("docker.sock")), "Must never mount Docker socket");
      assert(!runArgs.includes("--privileged"), "Must never use --privileged");

      const buildArgs = buildDockerBuildArgs({
        repoDir: path.resolve(SCRATCH_ROOT_DIR, "dep-hardened-1", "repo"),
        dockerfilePath: "Dockerfile",
        imageTag: "cloudforge/deployment-dep-hardened-1:abc1234",
        deploymentId: "dep-hardened-1",
        projectId: "proj-hardened-1",
        buildNetwork: "none",
        builder: "havn-isolated",
      });
      assert.strictEqual(buildArgs[0], "buildx", "Builds must use Buildx");
      assert.strictEqual(buildArgs[1], "build", "Buildx build subcommand must be selected");
      const builderIdx = buildArgs.indexOf("--builder");
      assert.strictEqual(buildArgs[builderIdx + 1], "havn-isolated", "Explicit builder must be selected");
      const netIdx = buildArgs.indexOf("--network");
      assert.strictEqual(buildArgs[netIdx + 1], "none", "Build network override must be respected");

      const originalNodeEnv = process.env.NODE_ENV;
      const originalBuilder = process.env.HAVN_DOCKER_BUILDER;
      try {
        process.env.NODE_ENV = "production";
        delete process.env.HAVN_DOCKER_BUILDER;
        assert.throws(
          () => buildDockerBuildArgs({
            repoDir: path.resolve(SCRATCH_ROOT_DIR, "dep-hardened-1", "repo"),
            dockerfilePath: "Dockerfile",
            imageTag: "cloudforge/deployment-dep-hardened-1:abc1234",
            deploymentId: "dep-hardened-1",
          }),
          /SECURITY_GUARD.*HAVN_DOCKER_BUILDER/
        );
        process.env.HAVN_DOCKER_BUILDER = "havn-isolated";
        const productionArgs = buildDockerBuildArgs({
          repoDir: path.resolve(SCRATCH_ROOT_DIR, "dep-hardened-1", "repo"),
          dockerfilePath: "Dockerfile",
          imageTag: "cloudforge/deployment-dep-hardened-1:abc1234",
          deploymentId: "dep-hardened-1",
        });
        assert.strictEqual(productionArgs[productionArgs.indexOf("--builder") + 1], "havn-isolated");
      } finally {
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;
        if (originalBuilder === undefined) delete process.env.HAVN_DOCKER_BUILDER;
        else process.env.HAVN_DOCKER_BUILDER = originalBuilder;
      }

      // Fail-closed production untrusted-workload guard
      assert.throws(
        () => assertUntrustedDockerExecutionAllowed({ NODE_ENV: "production" }),
        /SECURITY_GUARD/
      );
      assert.doesNotThrow(() =>
        assertUntrustedDockerExecutionAllowed({
          NODE_ENV: "production",
          ALLOW_UNTRUSTED_DOCKER_WORKLOADS: "true",
        })
      );
      assert.doesNotThrow(() => assertUntrustedDockerExecutionAllowed({ NODE_ENV: "test" }));
      console.log("   ✓ Container hardening flags, build network config, and fail-closed prod guard verified\n");
    }
  } finally {
    for (const tag of createdImageTags) {
      await deleteDockerImage(tag).catch(() => {});
    }
    try {
      if (testProject?.id) {
        await prisma.buildLog.deleteMany({ where: { deployment: { projectId: testProject.id } } });
        await prisma.deployment.deleteMany({ where: { projectId: testProject.id } });
        await prisma.project.deleteMany({ where: { id: testProject.id } });
      }
      if (testUser?.id) {
        await prisma.user.deleteMany({ where: { id: testUser.id } });
      }
    } catch (cleanupErr) {
      console.warn("Cleanup warning:", cleanupErr);
    }
    await prisma.$disconnect().catch(() => {});
  }

  console.log("==================================================================");
  console.log("  ALL 9 PHASE 1.3 VERIFICATION TEST SUITES PASSED SUCCESSFULLY!   ");
  console.log("==================================================================");
}

runTests().catch(async (err) => {
  console.error("\n❌ Test execution failed:", err);
  process.exit(1);
});
