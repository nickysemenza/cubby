-- Recheck routine insert proposals against live same-source owners.
-- The money reconciler owns the duplicate decision and preserves queued work.
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason)
SELECT d."scopeKind", d."scopeKey", 'money', 'self-follow-up'
FROM "Drift" d
JOIN "ScopeState" state USING ("scopeKind", "scopeKey")
JOIN "SourceOccurrence" incoming ON incoming.id::text = d."scopeKey"
JOIN "SourceTransactionRecord" observation ON observation.id = incoming."currentObservationId"
WHERE d."scopeKind" = 'bankEvent'
  AND state."mergedIntoKey" IS NULL
  AND state.gaps @> '[{"input":"approval of the change to accepted records"}]'::jsonb
  AND NOT d.difference @> '{"memberSweep":true}'::jsonb
  AND incoming."deletedAt" IS NULL
  AND incoming."withdrawnAt" IS NULL
  AND incoming."supersededByOccurrenceId" IS NULL
  AND incoming."acceptedTransactionId" IS NULL
  AND observation."deletedAt" IS NULL
  AND EXISTS (
    SELECT
    FROM jsonb_array_elements(d.difference->'inserts') proposed
    JOIN "SourceOccurrence" accepted ON accepted.source = incoming.source
      AND accepted.id <> incoming.id
      AND accepted."deletedAt" IS NULL
      AND accepted."withdrawnAt" IS NULL
      AND accepted."supersededByOccurrenceId" IS NULL
    JOIN "FinancialTransaction" booked ON booked.id = accepted."acceptedTransactionId"
      AND booked."deletedAt" IS NULL
      AND booked."accountId"::text = proposed#>>'{values,accountId}'
    WHERE proposed->>'table' = 'FinancialTransaction'
      AND abs(booked."amountMinor") = abs(observation."providerAmountMinor")
      AND coalesce(booked."transactionDate", booked."postedDate")
        BETWEEN observation."statementDate" - 3 AND observation."statementDate" + 3
  )
ORDER BY d."scopeKind", d."scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
