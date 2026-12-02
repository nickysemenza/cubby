-- Rekey coordinator execution and its Ask waiters together. The primary keys
-- reject a collision instead of replacing either cursor or its retained work.
LOCK TABLE "Pass", "AskScope" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- Keep unfinished rows outside the old Worker's claim window during deploy.
UPDATE "Pass"
SET name = 'run.execute',
    cursor = coalesce(nullif(cursor, 'null'::jsonb), '{}'::jsonb) || '{"coordinator":true}'::jsonb,
    "claimToken" = NULL,
    "claimDeadline" = NULL,
    "claimPartition" = NULL,
    "availableAt" = CASE WHEN "doneAt" IS NULL AND "cancelledAt" IS NULL
      THEN greatest("availableAt", clock_timestamp() + interval '10 minutes')
      ELSE "availableAt" END
WHERE name = 'purchase.dispatch';
--> statement-breakpoint
UPDATE "AskScope"
SET "scopeKey" = 'run.execute:' || substr("scopeKey", length('purchase.dispatch:') + 1)
WHERE "scopeKind" = 'pass' AND starts_with("scopeKey", 'purchase.dispatch:');
--> statement-breakpoint
ALTER TABLE "AskScope" ADD CONSTRAINT "AskScope_retired_pass_check" CHECK ("scopeKind" <> 'pass' OR NOT starts_with("scopeKey", 'purchase.dispatch:'));--> statement-breakpoint
ALTER TABLE "Pass" DROP CONSTRAINT "Pass_retired_name_check", ADD CONSTRAINT "Pass_retired_name_check" CHECK ("name" NOT IN ('version.sweep', 'drift.reclassify', 'purchase.dispatch'));
