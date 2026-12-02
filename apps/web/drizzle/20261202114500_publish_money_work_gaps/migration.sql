LOCK TABLE "Expense", "FinancialEvidenceAlias", "FinancialTransaction", "FinancialTransactionAllocation", "Product", "Purchase", "QualitySnapshot" IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE "ScopeDirty", "ScopeState" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- Existing work only. The new keys cannot own any financial records.
WITH quality_gaps AS (
  SELECT 'purchaseEvent' AS kind, 'work:purchase:' || p.id::text AS key, 25 AS version,
    CASE check_name WHEN 'paperwork_mismatch' THEN 'purchasesNotReconciling'
      ELSE 'purchaseFinancialSettlementMismatches' END AS cohort,
    CASE check_name WHEN 'paperwork_mismatch' THEN 'Review the difference between stated order total and Expense lines.'
      ELSE 'Compare the incurred Expense lines with the posted transactions and their allocations to find the settlement difference.' END AS input,
    q."computedAt" AS since, '[]'::jsonb AS related,
    CASE WHEN check_name = 'settlement_mismatch' THEN
      ((posting.day + CASE extract(isodow FROM posting.day) WHEN 4 THEN 4 WHEN 5 THEN 4 WHEN 6 THEN 3 ELSE 2 END + 1)::timestamp
        AT TIME ZONE 'America/Los_Angeles') END AS until
  FROM "QualitySnapshot" q JOIN "Purchase" p ON p.id = q."entityId" AND p."deletedAt" IS NULL
  CROSS JOIN (VALUES ('paperwork_mismatch'), ('settlement_mismatch')) checks(check_name)
  LEFT JOIN LATERAL (
    SELECT coalesce(max(coalesce(ft."transactionDate", ft."postedDate",
          (ft."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date)),
      p.date, (p."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date) AS day
    FROM "FinancialTransactionAllocation" a
    JOIN "FinancialTransaction" ft ON ft.id = a."transactionId" AND ft."deletedAt" IS NULL
    WHERE a."purchaseId" = p.id AND a."deletedAt" IS NULL AND ft.status <> 'void'
      AND ft.kind IN ('purchase', 'refund', 'adjustment', 'fee', 'interest', 'income')
  ) posting ON check_name = 'settlement_mismatch'
  WHERE q.kind = 'purchase' AND q.checks->>check_name = 'gap'
), allocation_gaps AS (
  SELECT 'bankEvent' AS kind, 'work:financialTransaction:' || ft.id::text AS key, 11 AS version,
    'financialTransactionAllocationDefects' AS cohort,
    'Review the settlement split. The ' || ft.kind || ' is for ' ||
      (ft."amountMinor" / 100.0)::numeric(30,2) || ', and its ' || count(a.id) ||
      ' allocations add up to ' || (sum(a."amountMinor") / 100.0)::numeric(30,2) || '.' AS input,
    ft."createdAt" AS since, '[]'::jsonb AS related, NULL::timestamptz AS until
  FROM "FinancialTransaction" ft JOIN "FinancialTransactionAllocation" a
    ON a."transactionId" = ft.id AND a."deletedAt" IS NULL
  WHERE ft."deletedAt" IS NULL
  GROUP BY ft.id
  HAVING sum(a."amountMinor") IS DISTINCT FROM ft."amountMinor"
     OR ft.kind NOT IN ('purchase', 'refund', 'adjustment', 'fee', 'interest', 'income')
     OR (ft.kind IN ('purchase', 'fee', 'interest') AND ft."amountMinor" <= 0)
     OR (ft.kind IN ('refund', 'income') AND ft."amountMinor" >= 0)
     OR bool_or(sign(a."amountMinor") <> sign(ft."amountMinor"))
), orphans AS MATERIALIZED (
  SELECT e.id, e.name, e.date, e."costMinor", e."createdAt"
  FROM "Expense" e WHERE e."deletedAt" IS NULL AND NOT e.future AND e."purchaseId" IS NULL
    AND e."costMinor" IS NOT NULL AND e."costMinor" <> 0
), purchase_totals AS MATERIALIZED (
  SELECT p.id, p.shortcode, p.date, p."statedTotalMinor", sum(e."costMinor") AS expense_total
  FROM "Purchase" p JOIN "Expense" e ON e."purchaseId" = p.id AND e."deletedAt" IS NULL
  WHERE p."deletedAt" IS NULL
    AND EXISTS (SELECT 1 FROM orphans o WHERE p.date BETWEEN o.date - 7 AND o.date + 7)
  GROUP BY p.id
), scored AS (
  SELECT o.id, o."createdAt", p.id AS purchase_id, p.shortcode, abs(o.date-p.date) AS days,
    max(greatest(word_similarity(o.name, line.name), word_similarity(o.name, coalesce(product.name, '')))) AS similarity
  FROM orphans o JOIN purchase_totals p ON p.date BETWEEN o.date - 7 AND o.date + 7
    AND (o."costMinor" = coalesce(p.expense_total, 0) OR o."costMinor" = p."statedTotalMinor")
  JOIN "Expense" line ON line."purchaseId" = p.id AND line."deletedAt" IS NULL
  LEFT JOIN "Product" product ON product.id = line."productId" AND product."deletedAt" IS NULL
  GROUP BY o.id, o."createdAt", p.id, p.shortcode, abs(o.date-p.date)
), duplicates AS (
  SELECT DISTINCT ON (id) 'purchaseEvent' AS kind, 'work:expense:' || id::text AS key,
    25 AS version, 'duplicateSpendCandidates' AS cohort,
    'Possible duplicate expense and Purchase ' || shortcode || ', ' || days || ' days apart.' AS input,
    "createdAt" AS since,
    jsonb_build_array('purchase:' || purchase_id::text) AS related, NULL::timestamptz AS until
  FROM scored WHERE similarity >= 0.15
  ORDER BY id, similarity DESC, days, purchase_id
), gaps AS (
  SELECT * FROM quality_gaps
  UNION ALL SELECT * FROM allocation_gaps
  UNION ALL SELECT * FROM duplicates
), scopes AS (
  SELECT kind, key, version, jsonb_agg(jsonb_build_object(
    'kind', CASE WHEN until > now() THEN 'time' ELSE 'decision' END,
    'actor', CASE WHEN until > now() THEN 'time' ELSE 'agent' END,
    'input', CASE WHEN until > now() THEN 'the posted statement confirming the Purchase settlement amounts by ' || (until AT TIME ZONE 'America/Los_Angeles')::date::text ELSE input END, 'cohort', cohort,
    'since', to_char(since, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'until', CASE WHEN until > now() THEN to_char(until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'actions', '[]'::jsonb, 'inputHash', NULL
  ) || CASE WHEN related <> '[]'::jsonb THEN jsonb_build_object('relatedSubjects', related) ELSE '{}'::jsonb END
  ORDER BY (cohort <> 'purchasesNotReconciling'), cohort) AS gaps
  FROM gaps GROUP BY kind, key, version
), seeded AS (
  INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
  SELECT kind, key, version, 'work-cutover', 'waiting', gaps->0->>'actor', gaps->0->>'input', gaps, now()
  FROM scopes ORDER BY kind, key
  ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING
  RETURNING "scopeKind", "scopeKey"
)
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, "availableAt", "admittedAt", "claimToken")
SELECT "scopeKind", "scopeKey", 'money', 'Financial work handoff', now() + interval '15 minutes', now(), 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid
FROM seeded ORDER BY "scopeKind", "scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
--> statement-breakpoint
-- The new bank reconciler checks and offers the exact claimant roster.
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, "availableAt", "admittedAt", "claimToken")
SELECT 'bankEvent', 'work:transaction-ref:' || encode(convert_to(jsonb_build_array(a.source, a.value)::text, 'UTF8'), 'hex'),
  'money', 'Bank reference question handoff', now() + interval '15 minutes', now(), 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid
FROM "FinancialEvidenceAlias" a
JOIN "FinancialTransaction" ft ON ft.id = a."historicalTransactionId" AND ft."deletedAt" IS NULL
WHERE a.kind = 'transaction_ref' AND a."deletedAt" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "FinancialEvidenceAlias" o
    WHERE o.source = a.source AND o.value = a.value AND o."observationId" IS NOT NULL
  )
GROUP BY a.source, a.value HAVING count(DISTINCT ft.id) > 1
ORDER BY a.source, a.value
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
