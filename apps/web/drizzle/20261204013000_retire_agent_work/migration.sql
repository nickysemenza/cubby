LOCK TABLE "Pass", "Run", "ScopeState" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
UPDATE "Pass" p
SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL,
  "claimPartition" = NULL, "updatedAt" = now()
WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL
  AND (
    p.name = 'agent-work.admission'
    OR EXISTS (SELECT FROM "Run" r WHERE r.id = p."runId" AND (r.purpose = 'agent_work' OR (r.purpose = 'sweep' AND EXISTS (SELECT FROM "Run" parent WHERE parent.id = r."parentRunId" AND parent.purpose = 'agent_work'))))
  );
--> statement-breakpoint
UPDATE "Run"
SET status = 'failed', "endedAt" = coalesce("endedAt", now()), "updatedAt" = now(),
  "failureCode" = 'work_retired'
WHERE (purpose = 'agent_work' OR (purpose = 'sweep' AND EXISTS (
  SELECT FROM "Run" parent WHERE parent.id = "Run"."parentRunId" AND parent.purpose = 'agent_work'
))) AND status IN ('running', 'paused', 'paused_auth', 'paused_offline');
--> statement-breakpoint
UPDATE "ScopeState"
SET gaps = jsonb_set(gaps, '{0}', gaps->0 || jsonb_build_object(
      'kind', 'evidence', 'actor', 'source:member approval', 'workClass', 'evidence_wait',
      'input', 'Prepared, waiting for a member to approve and import')),
    "nextActor" = 'source:member approval',
    "firstGap" = 'Prepared, waiting for a member to approve and import'
WHERE "scopeKind" = 'preparedImport' AND rules = 'work-publication'
  AND "mergedIntoKey" IS NULL AND gaps->0->>'workClass' = 'agent_work';
