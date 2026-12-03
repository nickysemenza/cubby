LOCK TABLE "FinancialTransaction", "FinancialTransactionAllocation", "ScopeState" IN SHARE MODE;
--> statement-breakpoint
-- Only live bank charge scopes already asking about an exact duplicate roster.
-- Allow the deploy to replace the old reconciler before it can claim this work.
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, "availableAt", "admittedAt", "claimToken")
SELECT s."scopeKind", s."scopeKey", 'money', 'Review ordered charge settlement',
  now() + interval '15 minutes', now(), 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid
FROM "ScopeState" s
JOIN "FinancialTransaction" charge ON charge.id::text = s."scopeKey"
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
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
--> statement-breakpoint
-- Resume only selections parked by the former daily cap. Daylight, funding
-- and evidence waits have their own signals and keep their schedules.
UPDATE "Pass" SET "availableAt" = least("availableAt", now() + interval '15 minutes'),
  "wakeVersion" = "wakeVersion" + 1
WHERE name = 'statement.classify-history' AND "doneAt" IS NULL
  AND "claimToken" IS NULL AND "admittedAt" IS NOT NULL AND "waitCause" IS NULL
  AND "availableAt" > now() AND cursor->>'active' IS NULL
  AND coalesce(cursor->>'evidenceWait', 'false') = 'false'
  AND cursor ? 'used' AND cursor->>'stoppedError' IS NULL
  AND "availableAt" = CASE WHEN pg_input_is_valid(cursor->>'day', 'date') THEN
    (((cursor->>'day')::date + 1 + time '07:00') AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'UTC'
  END;
