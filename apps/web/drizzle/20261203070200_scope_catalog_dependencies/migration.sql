LOCK TABLE "ScopeDep", "ScopeDirty" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "Product" IN SHARE MODE;
--> statement-breakpoint
-- Keep legitimate queued work and accepted bases. Refresh affected field
-- subscriptions against stored answers when their ordinary claim runs.
UPDATE "ScopeDirty" q
SET reason = 'stored-answer-follow-up', seq = q.seq + 1
WHERE q."scopeKind" = 'fields'
  AND q.reason <> 'stored-answer-follow-up';
--> statement-breakpoint
-- Install selected Brand subscriptions even for records with no pending work.
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT 'fields', dep."scopeKey", 'row:Vendor:' || p."brandId"::text
FROM (
  SELECT DISTINCT "scopeKey" FROM "ScopeDep"
  WHERE "scopeKind" = 'fields' AND key LIKE 'column:Vendor:%'
    AND "scopeKey" LIKE 'product:%'
) dep
JOIN "Product" p ON 'product:' || p.id::text = dep."scopeKey"
WHERE p."brandId" IS NOT NULL AND p."deletedAt" IS NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DELETE FROM "ScopeDep"
WHERE key ~ '^(column|table):' AND (
  ("scopeKind" = 'fields' AND split_part(key, ':', 2) IN (
    'Vendor', 'ProductCategory', 'Location', 'FinancialAccount', 'LedgerParty',
    'SpendingCategory', 'Product', 'Ingredient', 'Plant', 'Project', 'Task',
    'AuditLog', 'Decision'
  ))
  OR ("scopeKind" = 'emailState' AND split_part(key, ':', 2) IN ('Vendor', 'LedgerParty'))
);
