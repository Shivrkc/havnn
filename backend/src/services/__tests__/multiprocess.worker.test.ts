import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import path from "path";
import { spawn, ChildProcess } from "child_process";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { generateToken } from "../../utils/jwt";
import { encryptToken } from "../../utils/crypto";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

function spawnTsxProcess(
  args: string[],
  extraEnv: Record<string, string> = {}
): { child: ChildProcess; getOutput: () => string } {
  const backendRoot = path.resolve(__dirname, "../../..");
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "test",
    ...extraEnv,
  };
  // Unset parent's already-rewritten DATABASE_URL so child's testDbGuard validates .env vs .env.test cleanly
  delete childEnv.DATABASE_URL;

  const child = spawn(process.execPath, ["--import", "tsx", ...args], {
    cwd: backendRoot,
    env: childEnv,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });

  return { child, getOutput: () => output };
}

async function waitForCondition(
  fn: () => Promise<boolean> | boolean,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function killProcessSafe(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // ignore already exited
  }
}

async function runMultiProcessWorkerTests() {
  console.log("==================================================================");
  console.log("  PHASE 6 (GAP A): MULTI-PROCESS API + WORKER OS PROCESS TESTS    ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const children: ChildProcess[] = [];

  const backendRoot = path.resolve(__dirname, "../../..");
  const scratchDir = path.join(backendRoot, "scratch");
  const pidFile = path.join(scratchDir, "worker.pid");
  const stopFile = path.join(scratchDir, "worker.stop");

  let apiProc: ChildProcess | null = null;

  try {
    await verifyTestDatabaseIdentity(prisma);

    // ------------------------------------------------------------------------
    // 1. Spawn real API server OS process (ENABLE_DEPLOYMENT_WORKER=false)
    // ------------------------------------------------------------------------
    console.log("[1/5] Spawning standalone API OS process (src/server.ts)...");
    const apiPort = await getFreePort();
    const apiSpawn = spawnTsxProcess(["src/server.ts"], {
      PORT: String(apiPort),
      ENABLE_DEPLOYMENT_WORKER: "false",
    });
    apiProc = apiSpawn.child;
    children.push(apiProc);

    await waitForCondition(async () => {
      if (apiProc && apiProc.exitCode !== null) {
        throw new Error(`API server exited early (${apiProc.exitCode}): ${apiSpawn.getOutput()}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${apiPort}/api/health/ready`);
        return res.status === 200;
      } catch {
        return false;
      }
    }, 20_000, "API /api/health/ready");

    const readyRes = await fetch(`http://127.0.0.1:${apiPort}/api/health/ready`);
    assert.strictEqual(readyRes.status, 200);
    assert.deepStrictEqual(await readyRes.json(), { status: "ready", database: "connected" });
    console.log(`   ✓ API OS process (pid=${apiProc.pid}) ready on port ${apiPort}`);

    // ------------------------------------------------------------------------
    // 2. Spawn real standalone worker OS process (src/worker.ts) & graceful stop
    // ------------------------------------------------------------------------
    console.log("[2/5] Spawning standalone Worker OS process (src/worker.ts) & testing graceful stop...");
    const workerSpawn = spawnTsxProcess(["src/worker.ts"], {
      ENABLE_DEPLOYMENT_WORKER: "true",
    });
    children.push(workerSpawn.child);

    await waitForCondition(() => {
      if (workerSpawn.child.exitCode !== null) {
        throw new Error(
          `Worker exited early (${workerSpawn.child.exitCode}): ${workerSpawn.getOutput()}`
        );
      }
      return workerSpawn.getOutput().includes("active with local Docker daemon verified");
    }, 25_000, "standalone worker startup");

    assert.ok(fs.existsSync(pidFile), "worker.pid must exist while standalone worker runs");
    assert.strictEqual(
      fs.readFileSync(pidFile, "utf8").trim(),
      String(workerSpawn.child.pid),
      "worker.pid must match child OS PID"
    );

    // Trigger cross-platform graceful shutdown via stopFile (same mechanism worker.ts polls)
    const workerExitPromise = new Promise<number | null>((resolve) => {
      workerSpawn.child.once("exit", (code) => resolve(code));
    });
    fs.writeFileSync(stopFile, "stop", "utf8");
    const workerExitCode = await Promise.race([
      workerExitPromise,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Standalone worker graceful stop timed out")), 15_000)
      ),
    ]);
    assert.strictEqual(workerExitCode, 0, "Standalone worker must exit cleanly with code 0");
    assert.strictEqual(fs.existsSync(pidFile), false, "worker.pid must be cleaned on graceful exit");
    console.log("   ✓ Standalone Worker OS process started, wrote worker.pid, and exited cleanly");

    // ------------------------------------------------------------------------
    // 3. Multi-process FOR UPDATE SKIP LOCKED exclusive claim across 2 worker OS processes
    // ------------------------------------------------------------------------
    console.log("[3/5] Testing cross-process FOR UPDATE SKIP LOCKED duplicate-claim exclusion...");
    const user = await prisma.user.create({
      data: {
        name: "MultiProcess Test User",
        email: `mp-worker-${runId}@example.com`,
        provider: "credentials",
        emailVerified: true,
      },
    });
    createdUserIds.push(user.id);
    await prisma.githubAccount.create({
      data: {
        userId: user.id,
        githubUserId: `gh-mp-${runId}`,
        githubUsername: `mpuser-${runId}`,
        accessToken: encryptToken(`ghp_mp_${runId}`),
        scope: "repo",
      },
    });
    const token = generateToken({ id: user.id, email: user.email, tokenVersion: user.tokenVersion });

    const project = await prisma.project.create({
      data: {
        userId: user.id,
        name: `mp-proj-${runId}`,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
      },
    });
    createdProjectIds.push(project.id);

    // Enqueue 1 deployment via real API OS process HTTP endpoint
    const enqueueRes = await fetch(`http://127.0.0.1:${apiPort}/api/projects/${project.id}/deployments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });
    assert.strictEqual(enqueueRes.status, 201);
    const enqueueJson: any = await enqueueRes.json();
    const depId1 = enqueueJson.deployment.id as string;

    // Two independent OS processes race to claim the same queued deployment
    const claimScript = `
      import "./src/utils/setupTestEnv";
      import prismaMod from "./src/lib/prisma";
      import { DeploymentWorker } from "./src/services/deployment.worker";
      const prisma = (prismaMod as any).default ?? prismaMod;
      const w = new DeploymentWorker(process.env.TEST_WORKER_ID);
      const claimed = await w.claimNextDeployment();
      console.log("CLAIM_RESULT:" + JSON.stringify({ workerId: w.workerId, id: claimed?.id || null }));
      await prisma.$disconnect();
    `;
    const racer1 = spawnTsxProcess(["-e", claimScript], { TEST_WORKER_ID: `mp-racer-1-${runId}` });
    const racer2 = spawnTsxProcess(["-e", claimScript], { TEST_WORKER_ID: `mp-racer-2-${runId}` });
    children.push(racer1.child, racer2.child);

    await Promise.all([
      new Promise<void>((res, rej) =>
        racer1.child.once("exit", (c) => (c === 0 ? res() : rej(new Error(racer1.getOutput()))))
      ),
      new Promise<void>((res, rej) =>
        racer2.child.once("exit", (c) => (c === 0 ? res() : rej(new Error(racer2.getOutput()))))
      ),
    ]);

    const parseClaim = (out: string) => {
      const line = out.split(/\r?\n/).find((l) => l.startsWith("CLAIM_RESULT:"));
      assert.ok(line, `Missing CLAIM_RESULT in output: ${out}`);
      return JSON.parse(line.replace("CLAIM_RESULT:", ""));
    };
    const res1 = parseClaim(racer1.getOutput());
    const res2 = parseClaim(racer2.getOutput());
    const winners = [res1, res2].filter((r) => r.id === depId1);
    assert.strictEqual(winners.length, 1, `Exactly 1 worker OS process may claim ${depId1}`);
    console.log(`   ✓ Exactly 1 of 2 OS worker processes claimed job (${winners[0].workerId})`);

    // ------------------------------------------------------------------------
    // 4. Cross-process API POST /cancel -> Worker OS process heartbeat abort
    // ------------------------------------------------------------------------
    console.log("[4/5] Testing cross-process API cancel -> Worker OS heartbeat abort...");
    const cancelDep = await prisma.deployment.create({
      data: {
        projectId: project.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "QUEUED",
      },
    });

    const cancelWorkerScript = `
      import "./src/utils/setupTestEnv";
      import prismaMod from "./src/lib/prisma";
      import { DeploymentWorker } from "./src/services/deployment.worker";
      const prisma = (prismaMod as any).default ?? prismaMod;
      const w = new DeploymentWorker(process.env.TEST_WORKER_ID);
      const claimed = await w.claimNextDeployment();
      if (!claimed) throw new Error("Expected to claim cancelDep");
      const controller = new AbortController();
      (w as any).activeAborts.set(claimed.id, controller);
      console.log("CLAIMED_FOR_CANCEL:" + claimed.id);
      for (let i = 0; i < 60; i++) {
        await w.pulseHeartbeat(claimed.id);
        if (controller.signal.aborted) {
          console.log("ABORTED_BY_HEARTBEAT:" + claimed.id);
          await prisma.$disconnect();
          process.exit(0);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      await prisma.$disconnect();
      process.exit(2);
    `;
    const cancelWorker = spawnTsxProcess(["-e", cancelWorkerScript], {
      TEST_WORKER_ID: `mp-cancel-worker-${runId}`,
    });
    children.push(cancelWorker.child);

    await waitForCondition(() => {
      if (cancelWorker.child.exitCode !== null) {
        throw new Error(`Cancel worker exited early: ${cancelWorker.getOutput()}`);
      }
      return cancelWorker.getOutput().includes(`CLAIMED_FOR_CANCEL:${cancelDep.id}`);
    }, 15_000, "cancel worker claim");

    const cancelWorkerExitPromise = new Promise<number | null>((res) => {
      if (cancelWorker.child.exitCode !== null) {
        res(cancelWorker.child.exitCode);
      } else {
        cancelWorker.child.once("exit", res);
      }
    });

    const cancelApiRes = await fetch(
      `http://127.0.0.1:${apiPort}/api/deployments/${cancelDep.id}/cancel`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    assert.strictEqual(cancelApiRes.status, 200);

    const cancelWorkerCode = await Promise.race([
      cancelWorkerExitPromise,
      new Promise<never>((_, rej) =>
        setTimeout(
          () =>
            rej(
              new Error(
                `Cancel worker did not observe abort in time. Output: ${cancelWorker.getOutput()}`
              )
            ),
          25_000
        )
      ),
    ]);
    assert.strictEqual(cancelWorkerCode, 0);
    assert.ok(cancelWorker.getOutput().includes(`ABORTED_BY_HEARTBEAT:${cancelDep.id}`));
    console.log("   ✓ Cross-process API cancel aborted active worker OS process via heartbeat");

    // ------------------------------------------------------------------------
    // 5. SIGKILL worker crash mid-build -> restarted worker OS process stale lease recovery
    // ------------------------------------------------------------------------
    console.log("[5/5] Testing SIGKILL worker crash & recovery by restarted worker OS process...");
    const crashDep = await prisma.deployment.create({
      data: {
        projectId: project.id,
        repositoryName: "octocat/Hello-World",
        repositoryUrl: "https://github.com/octocat/Hello-World",
        branch: "main",
        status: "BUILDING",
        workerId: `mp-crashed-${runId}`,
        startedAt: new Date(Date.now() - 120_000),
        heartbeatAt: new Date(Date.now() - 120_000),
      },
    });

    const crashChild = spawnTsxProcess(["-e", "setInterval(() => {}, 1000);"]);
    children.push(crashChild.child);
    crashChild.child.kill("SIGKILL");
    await new Promise<void>((res) => crashChild.child.once("exit", () => res()));

    const recoveryScript = `
      import "./src/utils/setupTestEnv";
      import prismaMod from "./src/lib/prisma";
      import { DeploymentWorker } from "./src/services/deployment.worker";
      const prisma = (prismaMod as any).default ?? prismaMod;
      const w = new DeploymentWorker(process.env.TEST_WORKER_ID);
      const recovered = await w.recoverStaleDeployments();
      console.log("RECOVERED_COUNT:" + recovered);
      await prisma.$disconnect();
    `;
    const recoveryProc = spawnTsxProcess(["-e", recoveryScript], {
      TEST_WORKER_ID: `mp-recovery-${runId}`,
    });
    children.push(recoveryProc.child);
    const recoveryCode = await new Promise<number | null>((res) =>
      recoveryProc.child.once("exit", res)
    );
    assert.strictEqual(recoveryCode, 0, `Recovery worker failed: ${recoveryProc.getOutput()}`);

    const afterCrashDep = await prisma.deployment.findUnique({
      where: { id: crashDep.id },
      select: { status: true, errorMessage: true },
    });
    assert.strictEqual(afterCrashDep?.status, "FAILED");
    assert.ok(
      afterCrashDep?.errorMessage && afterCrashDep.errorMessage.length > 0,
      `Expected recovery errorMessage, got: ${afterCrashDep?.errorMessage}`
    );
    console.log("   ✓ Restarted worker OS process recovered stale crashed deployment to FAILED\n");

    console.log("==================================================================");
    console.log("  ALL MULTI-PROCESS WORKER OS PROCESS TESTS PASSED!               ");
    console.log("==================================================================");
  } finally {
    for (const c of children) {
      killProcessSafe(c);
    }
    fs.rmSync(pidFile, { force: true });
    fs.rmSync(stopFile, { force: true });

    try {
      if (createdProjectIds.length > 0) {
        await prisma.buildLog.deleteMany({
          where: { deployment: { projectId: { in: createdProjectIds } } },
        });
        await prisma.deployment.deleteMany({ where: { projectId: { in: createdProjectIds } } });
        await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
      }
      if (createdUserIds.length > 0) {
        await prisma.githubAccount.deleteMany({ where: { userId: { in: createdUserIds } } });
        await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      }
    } catch (cleanupErr) {
      console.warn("Cleanup warning:", cleanupErr);
    }
    await prisma.$disconnect().catch(() => {});
  }
}

runMultiProcessWorkerTests().catch((err) => {
  console.error("❌ Multi-process worker test failed:", err);
  process.exit(1);
});
