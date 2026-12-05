ALTER TABLE "applications" ADD COLUMN "reconciliationRequired" BOOLEAN NOT NULL DEFAULT false;
-- Preserve existing ambiguous outcomes conservatively; a person must check these.
UPDATE "applications" SET "reconciliationRequired" = true
WHERE status IN ('SUBMITTING', 'NEEDS_HUMAN');
-- Repair the known failure mode without losing confirmation evidence.
UPDATE "applications" SET status = 'SUBMITTED', "reconciliationRequired" = false,
  "nextRetryAt" = NULL WHERE "submittedAt" IS NOT NULL;
