LOCK TABLE "Pass", "Run" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
UPDATE "Pass" p
SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL,
  "claimPartition" = NULL, "updatedAt" = now()
WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL
  AND (
    p.name = 'agent-work.admission'
    OR EXISTS (SELECT FROM "Run" r WHERE r.id = p."runId" AND r.purpose = 'agent_work')
  );
--> statement-breakpoint
UPDATE "Run"
SET status = 'failed', "endedAt" = coalesce("endedAt", now()), "updatedAt" = now(),
  "failureCode" = 'work_retired'
WHERE purpose = 'agent_work' AND status IN ('running', 'paused', 'paused_auth', 'paused_offline');
