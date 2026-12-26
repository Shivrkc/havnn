import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import { LogStream } from "@prisma/client";
import { allocateLogSequence, allocateLogSequenceRange } from "../logSequence.service";
import { BuildLogBatcher } from "../docker.service";
import { DeploymentWorker } from "../deployment.worker";

async function runLogSequenceTests() {
  console.log("==================================================================");
  console.log("  PHASE 2: ATOMIC BUILDLOG SEQUENCE ALLOCATOR REGRESSION SUITE    ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const originalCreateMany = prisma.buildLog.createMany;
  let testUser: { id: string } | null = null;
  let testProject: { id: string } | null = null;
  const createdWorkers: DeploymentWorker[] = [];

  try {
    await verifyTestDatabaseIdentity(prisma);

    testUser = await prisma.user.create({
      data: {
        name: "Sequence Allocator Tester",
        email: `seq-alloc-${runId}@example.com`,
      },
    });

    testProject = await prisma.project.create({
      data: {
        name: `seq-alloc-proj-${runId}`,
        userId: testUser.id,
      },
    });

    const createTestDeployment = async (suffix: string) =>
      prisma.deployment.create({
        data: {
          projectId: testProject!.id,
          repositoryName: `org/seq-${suffix}`,
          repositoryUrl: `https://github.com/org/seq-${suffix}`,
          branch: "main",
          status: "BUILDING",
        },
      });

    // ----------------------------------------------------------------
    // TEST 1: Single-log allocation & input guard validation
    // ----------------------------------------------------------------
    console.log("[TEST 1/10] Single-log atomic allocation...");
    {
      const dep = await createTestDeployment("single");
      assert.strictEqual(await allocateLogSequence(dep.id), 1);
      assert.strictEqual(await allocateLogSequence(dep.id), 2);
      assert.strictEqual(await allocateLogSequence(dep.id), 3);

      const updated = await prisma.deployment.findUnique({
        where: { id: dep.id },
        select: { nextLogSequence: true },
      });
      assert.strictEqual(updated?.nextLogSequence, 4);

      await assert.rejects(() => allocateLogSequenceRange(dep.id, 0), /Invalid BuildLog sequence allocation count/);
      await assert.rejects(() => allocateLogSequenceRange(dep.id, -2), /Invalid BuildLog sequence allocation count/);
      await assert.rejects(() => allocateLogSequenceRange(dep.id, 1.5), /Invalid BuildLog sequence allocation count/);
      await assert.rejects(() => allocateLogSequenceRange("", 1), /Invalid deploymentId/);
      console.log("   ✓ Single-log allocation monotonic (1, 2, 3) and invalid inputs rejected\n");
    }

    // ----------------------------------------------------------------
    // TEST 2: Batch allocation of consecutive sequences
    // ----------------------------------------------------------------
    console.log("[TEST 2/10] Batch atomic allocation of consecutive sequences...");
    {
      const dep = await createTestDeployment("batch");
      const firstBatchStart = await allocateLogSequenceRange(dep.id, 25);
      assert.strictEqual(firstBatchStart, 1);

      const secondBatchStart = await allocateLogSequenceRange(dep.id, 10);
      assert.strictEqual(secondBatchStart, 26);

      const updated = await prisma.deployment.findUnique({
        where: { id: dep.id },
        select: { nextLogSequence: true },
      });
      assert.strictEqual(updated?.nextLogSequence, 36);
      console.log("   ✓ Batch reservations returned contiguous ranges (1..25, 26..35) with counter at 36\n");
    }

    // ----------------------------------------------------------------
    // TEST 3: Concurrent allocation from multiple simulated writers
    // ----------------------------------------------------------------
    console.log("[TEST 3/10] Concurrent allocation across parallel single & batch writers...");
    {
      const dep = await createTestDeployment("concurrent-alloc");
      const batchSizes = [1, 5, 1, 12, 3, 1, 8, 1, 20, 1, 7, 1, 15, 2, 1];
      const expectedTotal = batchSizes.reduce((s, n) => s + n, 0);

      const ranges = await Promise.all(
        batchSizes.map((size) =>
          size === 1
            ? allocateLogSequence(dep.id).then((start) => ({ start, size }))
            : allocateLogSequenceRange(dep.id, size).then((start) => ({ start, size }))
        )
      );

      const allAllocated: number[] = [];
      for (const { start, size } of ranges) {
        assert.notStrictEqual(start, null);
        for (let offset = 0; offset < size; offset++) {
          allAllocated.push(start! + offset);
        }
      }

      assert.strictEqual(allAllocated.length, expectedTotal);
      assert.strictEqual(
        new Set(allAllocated).size,
        expectedTotal,
        "Concurrent allocator calls must never produce duplicate sequence numbers"
      );

      allAllocated.sort((a, b) => a - b);
      for (let i = 0; i < expectedTotal; i++) {
        assert.strictEqual(allAllocated[i], i + 1, `Expected gap-free sequence ${i + 1}, got ${allAllocated[i]}`);
      }

      const depAfter = await prisma.deployment.findUnique({
        where: { id: dep.id },
        select: { nextLogSequence: true },
      });
      assert.strictEqual(depAfter?.nextLogSequence, expectedTotal + 1);
      console.log(`   ✓ ${batchSizes.length} concurrent writers produced gapless unique 1..${expectedTotal}\n`);
    }

    // ----------------------------------------------------------------
    // TEST 4: Concurrent worker appendSystemLog & multiple BuildLogBatchers writing DB rows
    // ----------------------------------------------------------------
    console.log("[TEST 4/10] Concurrent single system writes & batcher flushes into BuildLog...");
    {
      const dep = await createTestDeployment("concurrent-writers");
      const workerA = new DeploymentWorker(`seq-worker-a-${runId}`);
      const workerB = new DeploymentWorker(`seq-worker-b-${runId}`);
      createdWorkers.push(workerA, workerB);

      const batcherA = new BuildLogBatcher(dep.id);
      const batcherB = new BuildLogBatcher(dep.id);

      for (let i = 1; i <= 35; i++) {
        batcherA.pushLine(`BatcherA line ${i}`, LogStream.STDOUT);
      }
      for (let i = 1; i <= 30; i++) {
        batcherB.pushLine(`BatcherB line ${i}`, LogStream.STDERR);
      }

      await Promise.all([
        batcherA.flushAll(),
        batcherB.flushAll(),
        workerA.appendSystemLog(dep.id, "[SYSTEM] Concurrent event 1"),
        workerB.appendSystemLog(dep.id, "[SYSTEM] Concurrent event 2"),
        workerA.appendSystemLog(dep.id, "[SYSTEM] Concurrent event 3"),
        workerB.appendSystemLog(dep.id, "[SYSTEM] Concurrent event 4"),
      ]);

      const persisted = await prisma.buildLog.findMany({
        where: { deploymentId: dep.id },
        orderBy: { sequence: "asc" },
      });

      assert.strictEqual(persisted.length, 69, "All 35 + 30 + 4 logs must persist without P2002 loss");
      const seqs = persisted.map((r) => r.sequence);
      assert.strictEqual(new Set(seqs).size, 69, "All persisted sequences must be unique");
      assert.strictEqual(seqs[0], 1);
      assert.strictEqual(seqs[seqs.length - 1], 69);

      // Relative emission order per batcher must remain strictly increasing
      const aSeqs = persisted.filter((l) => l.line.startsWith("BatcherA ")).map((l) => l.sequence);
      const bSeqs = persisted.filter((l) => l.line.startsWith("BatcherB ")).map((l) => l.sequence);
      assert.strictEqual(aSeqs.length, 35);
      assert.strictEqual(bSeqs.length, 30);
      for (let i = 1; i < aSeqs.length; i++) assert(aSeqs[i] > aSeqs[i - 1]);
      for (let i = 1; i < bSeqs.length; i++) assert(bSeqs[i] > bSeqs[i - 1]);
      console.log("   ✓ Concurrent BuildLogBatcher + appendSystemLog writers persisted 69 unique contiguous rows\n");
    }

    // ----------------------------------------------------------------
    // TEST 5: Existing deployment backfill SQL semantics & sequence preservation
    // ----------------------------------------------------------------
    console.log("[TEST 5/10] Existing deployment backfill SQL & existing sequence preservation...");
    {
      const existingDep = await createTestDeployment("backfill-existing");
      // Seed historical logs simulating pre-migration non-contiguous sequences [1, 2, 10]
      await prisma.buildLog.createMany({
        data: [
          { deploymentId: existingDep.id, line: "hist-1", stream: LogStream.SYSTEM, sequence: 1 },
          { deploymentId: existingDep.id, line: "hist-2", stream: LogStream.STDOUT, sequence: 2 },
          { deploymentId: existingDep.id, line: "hist-10", stream: LogStream.STDERR, sequence: 10 },
        ],
      });

      // Execute the exact migration backfill UPDATE scoped to existingDep
      await prisma.$executeRaw`
        UPDATE "public"."Deployment" AS d
        SET "nextLogSequence" = COALESCE(
          (
            SELECT MAX(bl."sequence")
            FROM "public"."BuildLog" AS bl
            WHERE bl."deploymentId" = d."id"
          ),
          0
        ) + 1
        WHERE d."id" = ${existingDep.id};
      `;

      const depAfterBackfill = await prisma.deployment.findUnique({
        where: { id: existingDep.id },
        select: { nextLogSequence: true },
      });
      assert.strictEqual(depAfterBackfill?.nextLogSequence, 11);

      const nextSeq = await allocateLogSequence(existingDep.id);
      assert.strictEqual(nextSeq, 11, "First allocation after backfill must resume at MAX(seq)+1 = 11");

      const logsAfter = await prisma.buildLog.findMany({
        where: { deploymentId: existingDep.id },
        orderBy: { sequence: "asc" },
      });
      assert.deepStrictEqual(
        logsAfter.map((l) => l.sequence),
        [1, 2, 10],
        "Existing BuildLog sequence values must remain completely unchanged"
      );
      console.log("   ✓ Backfill set nextLogSequence=11, preserved [1, 2, 10], allocated next=11\n");
    }

    // ----------------------------------------------------------------
    // TEST 6: Deployment with no existing logs starts at sequence 1
    // ----------------------------------------------------------------
    console.log("[TEST 6/10] Deployment with no existing logs...");
    {
      const emptyDep = await createTestDeployment("no-logs");
      assert.strictEqual(emptyDep.nextLogSequence, 1, "Default nextLogSequence on new deployment must be 1");

      await prisma.$executeRaw`
        UPDATE "public"."Deployment" AS d
        SET "nextLogSequence" = COALESCE(
          (
            SELECT MAX(bl."sequence")
            FROM "public"."BuildLog" AS bl
            WHERE bl."deploymentId" = d."id"
          ),
          0
        ) + 1
        WHERE d."id" = ${emptyDep.id};
      `;

      const afterBackfill = await prisma.deployment.findUnique({
        where: { id: emptyDep.id },
        select: { nextLogSequence: true },
      });
      assert.strictEqual(afterBackfill?.nextLogSequence, 1);

      const firstAllocated = await allocateLogSequence(emptyDep.id);
      assert.strictEqual(firstAllocated, 1);
      console.log("   ✓ Empty deployment starts and backfills to 1, first allocation returns 1\n");
    }

    // ----------------------------------------------------------------
    // TEST 7: Missing deployment ID handling
    // ----------------------------------------------------------------
    console.log("[TEST 7/10] Missing deployment ID safety...");
    {
      const missingId = `nonexistent-dep-${runId}`;
      assert.strictEqual(await allocateLogSequence(missingId), null);
      assert.strictEqual(await allocateLogSequenceRange(missingId, 10), null);

      const worker = new DeploymentWorker(`seq-worker-missing-${runId}`);
      createdWorkers.push(worker);
      // appendSystemLog must silently ignore missing deployment without throwing
      await worker.appendSystemLog(missingId, "[SYSTEM] orphan log should not crash");

      // BuildLogBatcher must reject cleanly without hanging
      const missingBatcher = new BuildLogBatcher(missingId);
      missingBatcher.pushLine("line for missing dep", LogStream.STDOUT);
      await assert.rejects(
        () => missingBatcher.flush(),
        /not found while allocating BuildLog sequence range/
      );
      console.log("   ✓ Missing deployment ID safely handled by allocator, appendSystemLog, and batcher\n");
    }

    // ----------------------------------------------------------------
    // TEST 8: Failed batch writes preserve allocated sequences across retries & concurrent writers
    // ----------------------------------------------------------------
    console.log("[TEST 8/10] Failed batch writes, no duplicate allocation on retry, and concurrent safety...");
    {
      const failDep = await createTestDeployment("retry-fail");
      const batcher = new BuildLogBatcher(failDep.id);
      const worker = new DeploymentWorker(`seq-worker-retry-${runId}`);
      createdWorkers.push(worker);

      batcher.pushLine("Batch line 1", LogStream.STDOUT);
      batcher.pushLine("Batch line 2", LogStream.STDOUT);
      batcher.pushLine("Batch line 3", LogStream.STDERR);

      let createManyCalls = 0;
      (prisma.buildLog as any).createMany = async (args: any) => {
        createManyCalls += 1;
        if (createManyCalls <= 2) {
          throw new Error(`Simulated DB write error #${createManyCalls}`);
        }
        return (originalCreateMany as any).call(prisma.buildLog, args);
      };

      // Fail #1: allocates 1..3 cleanly, then fails createMany
      await assert.rejects(() => batcher.flush(), /Simulated DB write error #1/);
      const depAfterFail1 = await prisma.deployment.findUnique({
        where: { id: failDep.id },
        select: { nextLogSequence: true },
      });
      assert.strictEqual(
        depAfterFail1?.nextLogSequence,
        4,
        "Reserved sequence range 1..3 advances counter permanently to 4"
      );

      // Fail #2: retry of batch 1..3 MUST reuse already-stamped 1..3 without re-allocating
      await assert.rejects(() => batcher.flush(), /Simulated DB write error #2/);
      const depAfterFail2 = await prisma.deployment.findUnique({
        where: { id: failDep.id },
        select: { nextLogSequence: true },
      });
      assert.strictEqual(
        depAfterFail2?.nextLogSequence,
        4,
        "Repeated failed batch write must NOT allocate duplicate sequences"
      );

      // Concurrent external log while batch 1..3 sits waiting for retry gets seq 4
      await worker.appendSystemLog(failDep.id, "[SYSTEM] Interleaved external log");

      // Push new line and retry: Batch line 1..3 keep 1..3, Batch line 4 gets seq 5!
      batcher.pushLine("Batch line 4", LogStream.STDOUT);
      await batcher.flushAll();

      prisma.buildLog.createMany = originalCreateMany;

      const rows = await prisma.buildLog.findMany({
        where: { deploymentId: failDep.id },
        orderBy: { sequence: "asc" },
      });
      assert.deepStrictEqual(
        rows.map((r) => ({ seq: r.sequence, line: r.line })),
        [
          { seq: 1, line: "Batch line 1" },
          { seq: 2, line: "Batch line 2" },
          { seq: 3, line: "Batch line 3" },
          { seq: 4, line: "[SYSTEM] Interleaved external log" },
          { seq: 5, line: "Batch line 4" },
        ]
      );
      console.log("   ✓ Failed batch writes kept sequences 1..3 across retries and avoided colliding with concurrent seq 4\n");
    }

    // ----------------------------------------------------------------
    // TEST 9: Ordering preservation across STDOUT, STDERR, and SYSTEM across multi-batch flushes
    // ----------------------------------------------------------------
    console.log("[TEST 9/10] Multi-batch stream & emission order preservation (STDOUT/STDERR/SYSTEM)...");
    {
      const orderDep = await createTestDeployment("stream-order");
      const batcher = new BuildLogBatcher(orderDep.id);
      const total = 120; // spans 3 batches: 50 + 50 + 20
      const expectedStreams: LogStream[] = [];

      for (let i = 1; i <= total; i++) {
        const stream =
          i % 10 === 0 ? LogStream.SYSTEM : i % 2 === 0 ? LogStream.STDERR : LogStream.STDOUT;
        expectedStreams.push(stream);
        batcher.pushLine(`Ordered message ${i}`, stream);
      }

      await batcher.flushAll();

      const rows = await prisma.buildLog.findMany({
        where: { deploymentId: orderDep.id },
        orderBy: { sequence: "asc" },
      });
      assert.strictEqual(rows.length, total);
      for (let i = 0; i < total; i++) {
        assert.strictEqual(rows[i].sequence, i + 1);
        assert.strictEqual(rows[i].stream, expectedStreams[i]);
        assert.strictEqual(rows[i].line, `Ordered message ${i + 1}`);
      }
      console.log("   ✓ 120 mixed STDOUT/STDERR/SYSTEM logs persisted in exact 1..120 order\n");
    }

    // ----------------------------------------------------------------
    // TEST 10: Unique constraint (deploymentId, sequence) enforcement under DB constraint
    // ----------------------------------------------------------------
    console.log("[TEST 10/10] Enforcing DB @@unique([deploymentId, sequence]) invariant...");
    {
      const uniqDep = await createTestDeployment("unique-constraint");
      const seq1 = await allocateLogSequence(uniqDep.id);
      assert.strictEqual(seq1, 1);

      await prisma.buildLog.create({
        data: {
          deploymentId: uniqDep.id,
          line: "Unique owner line",
          stream: LogStream.SYSTEM,
          sequence: seq1!,
        },
      });

      await assert.rejects(
        () =>
          prisma.buildLog.create({
            data: {
              deploymentId: uniqDep.id,
              line: "Duplicate sequence attempt",
              stream: LogStream.SYSTEM,
              sequence: seq1!,
            },
          }),
        (err: any) => err?.code === "P2002"
      );
      console.log("   ✓ Unique constraint (deploymentId, sequence) intact and enforced by PostgreSQL\n");
    }

    console.log("==================================================================");
    console.log("  ALL 10 ATOMIC LOG SEQUENCE ALLOCATOR REGRESSION TESTS PASSED!   ");
    console.log("==================================================================");
  } finally {
    prisma.buildLog.createMany = originalCreateMany;
    for (const w of createdWorkers) {
      w.stop();
    }
    try {
      if (testProject?.id) {
        await prisma.buildLog.deleteMany({
          where: { deployment: { projectId: testProject.id } },
        });
        await prisma.deployment.deleteMany({
          where: { projectId: testProject.id },
        });
        await prisma.project.deleteMany({
          where: { id: testProject.id },
        });
      }
      if (testUser?.id) {
        await prisma.user.deleteMany({
          where: { id: testUser.id },
        });
      }
    } catch (cleanupErr) {
      console.error("Test cleanup error (non-fatal):", cleanupErr);
    }
    await prisma.$disconnect().catch(() => {});
  }
}

runLogSequenceTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\n❌ ATOMIC LOG SEQUENCE ALLOCATOR TESTS FAILED:", err);
    process.exit(1);
  });
