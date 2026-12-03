LOCK TABLE "FinancialTransaction", "FinancialTransactionAllocation", "ScopeState" IN SHARE MODE;
--> statement-breakpoint
-- Only live bank charge scopes already asking about an exact duplicate roster.
-- Allow the deploy to replace the old reconciler before it can claim this work.
-- A follow-up computes even if the held scope already recorded its inputs.
WITH deploy AS (SELECT clock_timestamp() + interval '15 minutes' AS until)
INSERT INTO "ScopeDirty" (
  "scopeKind", "scopeKey", lane, reason, "availableAt", "admittedAt", "claimToken", "claimDeadline"
)
SELECT s."scopeKind", s."scopeKey", 'money', 'follow-up',
  deploy.until, now(), gen_random_uuid(), deploy.until
FROM "ScopeState" s
JOIN "FinancialTransaction" charge ON charge.id::text = s."scopeKey"
CROSS JOIN deploy
WHERE s."scopeKind" = 'purchaseEvent'
  AND s."mergedIntoKey" IS NULL AND s.stage = 'waiting'
  AND s.gaps @> '[{"workClass":"member_hold","holdKind":"duplicate"}]'::jsonb
  AND s."firstGap" LIKE 'whether this charge matches one of % candidate Purchases'
  AND charge.kind = 'purchase' AND charge.status = 'posted'
  AND charge."amountMinor" > 0 AND charge."deletedAt" IS NULL
  AND charge."ledgerTransferId" IS NULL
  AND NOT EXISTS (
    SELECT FROM "FinancialTransactionAllocation" a
    WHERE a."transactionId" = charge.id AND a."deletedAt" IS NULL
  )
ORDER BY s."scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
  seq = "ScopeDirty".seq + 1, reason = excluded.reason,
  "availableAt" = greatest("ScopeDirty"."availableAt", excluded."availableAt"),
  "claimToken" = excluded."claimToken", "claimDeadline" = excluded."claimDeadline", "claimedSeq" = NULL;
--> statement-breakpoint
-- Resume only selections parked by the former daily cap. Daylight, funding
-- and evidence waits have their own signals and keep their schedules.
UPDATE "Pass" SET "availableAt" = least("availableAt", now() + interval '15 minutes'),
  "wakeVersion" = "wakeVersion" + 1
WHERE name = 'statement.classify-history' AND "doneAt" IS NULL
  AND "claimToken" IS NULL AND "admittedAt" IS NOT NULL AND "waitCause" IS NULL
  AND "availableAt" > now() AND cursor->>'active' IS NULL
  AND cursor->>'evidenceWait' = 'false'
  AND cursor ? 'used' AND cursor->>'stoppedError' IS NULL
  AND (("availableAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Los_Angeles')::time = time '07:00';
