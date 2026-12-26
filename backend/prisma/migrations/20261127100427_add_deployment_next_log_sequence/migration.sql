-- AlterTable
ALTER TABLE "public"."Deployment" ADD COLUMN     "nextLogSequence" INTEGER NOT NULL DEFAULT 1;

-- Backfill existing deployments without modifying or renumbering any BuildLog records.
-- Deployments with no logs remain at sequence 1; existing deployments continue at MAX(sequence) + 1.
UPDATE "public"."Deployment" AS d
SET "nextLogSequence" = COALESCE(
  (
    SELECT MAX(bl."sequence")
    FROM "public"."BuildLog" AS bl
    WHERE bl."deploymentId" = d."id"
  ),
  0
) + 1;
