LOCK TABLE "Email", "EvidenceBinding", "FinancialTransaction", "FinancialTransactionAllocation", "RecordKey", "SourceOccurrence" IN SHARE MODE;
LOCK TABLE "ScopeState" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
WITH deploy AS (SELECT clock_timestamp() + interval '15 minutes' AS until),
open_questions AS MATERIALIZED (
  SELECT DISTINCT s."scopeKind", s."scopeKey", gap->>'input' AS question
  FROM "ScopeState" s CROSS JOIN LATERAL jsonb_array_elements(s.gaps) gap
  WHERE s."mergedIntoKey" IS NULL AND s.stage IN ('needs_you', 'waiting')
    AND gap->>'actor' = 'you' AND gap->>'kind' = 'decision'
    AND jsonb_array_length(coalesce(gap->'actions', '[]'::jsonb)) > 0
    AND s."scopeKind" IN ('purchaseEvent', 'bankEvent', 'emailState')
), outstanding AS (
  SELECT q."scopeKind", q."scopeKey"
  FROM open_questions q JOIN "FinancialTransaction" charge ON charge.id::text = q."scopeKey"
  WHERE q."scopeKind" = 'purchaseEvent' AND charge."deletedAt" IS NULL AND charge."ledgerTransferId" IS NULL
    AND (q.question LIKE 'whether this charge matches one of % candidate Purchases'
      OR q.question = 'whether this charge and the candidate Purchase are the same or distinct'
      OR q.question LIKE 'A confirmed % before booking spending%'
      OR q.question = 'The merchant needs a supported business name before a Vendor can be created.')
    AND NOT EXISTS (
      SELECT FROM "FinancialTransactionAllocation" a
      WHERE a."transactionId" = charge.id AND a."deletedAt" IS NULL
    )
  UNION
  SELECT q."scopeKind", q."scopeKey"
  FROM open_questions q JOIN "SourceOccurrence" o ON o.id::text = q."scopeKey"
  WHERE q."scopeKind" = 'bankEvent'
    AND q.question = 'whether this statement charge and the existing transaction are the same or distinct'
    AND o."acceptedTransactionId" IS NULL AND o."deletedAt" IS NULL
  UNION
  SELECT q."scopeKind", q."scopeKey" FROM open_questions q
  WHERE q."scopeKind" = 'purchaseEvent'
    AND (q.question = 'whether these order records are the same'
      OR (q."scopeKey" LIKE 'payment:%' AND q.question LIKE 'which bank charge pays this order%'))
  UNION
  SELECT q."scopeKind", q."scopeKey"
  FROM open_questions q JOIN "Email" e ON e.id::text = q."scopeKey"
  WHERE q."scopeKind" = 'emailState' AND e.status = 'unsettled' AND e."deletedAt" IS NULL
    AND q.question LIKE 'Which member bought this order from %'
)
INSERT INTO "ScopeDirty" (
  "scopeKind", "scopeKey", lane, reason, "availableAt", "admittedAt", "claimToken", "claimDeadline"
)
SELECT q."scopeKind", q."scopeKey", 'money', 'follow-up',
  deploy.until, now(), gen_random_uuid(), deploy.until
FROM outstanding q CROSS JOIN deploy
WHERE NOT EXISTS (
  SELECT FROM "RecordKey" k
  WHERE k."scopeKind" = q."scopeKind" AND k."scopeKey" = q."scopeKey"
    AND k.entity IN ('financialTransaction', 'purchase', 'expense')
    AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
)
AND NOT EXISTS (
  SELECT FROM "EvidenceBinding" b
  WHERE b."scopeKind" = q."scopeKind" AND b."scopeKey" = q."scopeKey"
    AND b.basis IN ('decision', 'proven')
)
ORDER BY q."scopeKind", q."scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
--> statement-breakpoint
-- A payment scope can own other accepted bindings. Refresh its cached question
-- without making those accepted inputs eligible for a new reconciliation.
WITH changed AS (
  SELECT s."scopeKey", jsonb_agg(
    CASE WHEN g.input IS NULL THEN gap.value ELSE
      (gap.value - 'holdKind') || jsonb_build_object(
        'kind', CASE WHEN g.card THEN 'evidence' ELSE 'decision' END,
        'input', CASE WHEN g.card THEN 'the card digits valid on the charge account on the posting date, or a corrected order payment'
          ELSE 'Find complete payment evidence for the retained order and charge.' END,
        'actor', CASE WHEN g.card THEN 'source:the bank' ELSE 'agent' END,
        'workClass', CASE WHEN g.card THEN 'evidence_wait' ELSE 'agent_work' END,
        'relatedSubjects', (
          SELECT jsonb_agg(DISTINCT a->>'field') FROM jsonb_array_elements(gap.value->'actions') a
          WHERE a->>'kind' = 'same' AND a->>'channel' = 'identity'
        ),
        'actions', '[]'::jsonb
      )
    END ORDER BY gap.ordinal
  ) AS gaps
  FROM "ScopeState" s
  CROSS JOIN LATERAL jsonb_array_elements(s.gaps) WITH ORDINALITY gap(value, ordinal)
  LEFT JOIN LATERAL (
    SELECT gap.value->>'input' AS input, (gap.value->>'input') LIKE '%card digits are missing from the charge account' AS card
    WHERE gap.value->>'actor' = 'you'
      AND gap.value->>'input' LIKE 'which bank charge pays this order%'
      AND (SELECT count(DISTINCT a->>'field') FROM jsonb_array_elements(gap.value->'actions') a
        WHERE a->>'kind' = 'same' AND a->>'channel' = 'identity') = 1
  ) g ON true
  WHERE s."scopeKind" = 'purchaseEvent' AND s."scopeKey" LIKE 'payment:%' AND s."mergedIntoKey" IS NULL
    AND s.stage IN ('needs_you', 'waiting')
    AND NOT EXISTS (SELECT FROM "ScopeDirty" d WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
    AND EXISTS (
      SELECT FROM "EvidenceBinding" b
      WHERE b."scopeKind" = s."scopeKind" AND b."scopeKey" = s."scopeKey"
        AND b.basis IN ('decision', 'proven')
    )
  GROUP BY s."scopeKey" HAVING bool_or(g.input IS NOT NULL)
)
UPDATE "ScopeState" s SET gaps = changed.gaps,
  stage = CASE WHEN changed.gaps @> '[{"actor":"you"}]' THEN 'needs_you' ELSE 'waiting' END,
  "nextActor" = changed.gaps->0->>'actor', "firstGap" = changed.gaps->0->>'input'
FROM changed WHERE s."scopeKind" = 'purchaseEvent' AND s."scopeKey" = changed."scopeKey";
