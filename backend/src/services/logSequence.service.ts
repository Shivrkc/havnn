import prisma from "../lib/prisma";

const PG_INT4_MAX = 2_147_483_647;

/**
 * Atomically reserves `count` consecutive BuildLog sequence numbers for a deployment
 * using a single parameterized PostgreSQL UPDATE on Deployment.nextLogSequence.
 *
 * Returns the first allocated sequence (`first..first + count - 1`),
 * or `null` if the deployment record does not exist.
 */
export async function allocateLogSequenceRange(
  deploymentId: string,
  count: number
): Promise<number | null> {
  if (!deploymentId || typeof deploymentId !== "string" || deploymentId.trim().length === 0) {
    throw new Error("Invalid deploymentId for BuildLog sequence allocation.");
  }
  if (!Number.isSafeInteger(count) || count < 1 || count > PG_INT4_MAX) {
    throw new Error(`Invalid BuildLog sequence allocation count: ${count}`);
  }

  const rows = await prisma.$queryRaw<Array<{ firstSequence: number | bigint }>>`
    UPDATE "Deployment"
    SET "nextLogSequence" = "nextLogSequence" + ${count}::integer
    WHERE "id" = ${deploymentId}
    RETURNING ("nextLogSequence" - ${count}::integer) AS "firstSequence";
  `;

  if (!rows || rows.length === 0) {
    return null;
  }

  return Number(rows[0].firstSequence);
}

/**
 * Atomically allocates a single BuildLog sequence number for a deployment.
 * Returns `null` if the deployment record does not exist.
 */
export async function allocateLogSequence(deploymentId: string): Promise<number | null> {
  return allocateLogSequenceRange(deploymentId, 1);
}
