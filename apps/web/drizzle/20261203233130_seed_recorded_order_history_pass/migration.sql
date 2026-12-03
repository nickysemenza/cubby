INSERT INTO "Pass" (name, key)
SELECT 'purchase.recorded-order-history', 'default'
WHERE EXISTS (
  SELECT FROM "ScopeState"
  WHERE "scopeKind" = 'importReview'
    AND "mergedIntoKey" IS NULL
    AND gaps #>> '{0,review,proposedFix,kind}' = 'reconcile_source_order'
    AND gaps #>> '{0,review,proposedFix,observationId}' IS NOT NULL
)
ON CONFLICT (name, key) DO NOTHING;
