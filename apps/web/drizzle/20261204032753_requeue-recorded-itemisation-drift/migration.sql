-- Revisit routine holds that still point to the accepted itemisation.
-- The normal reconciler retires stale proposals and preserves existing work.
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason)
SELECT d."scopeKind", d."scopeKey", 'money', 'self-follow-up'
FROM "Drift" d
JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
WHERE d."scopeKind" = 'purchaseEvent'
  AND s."mergedIntoKey" IS NULL
  AND s.gaps @> '[{"input":"approval of the change to accepted records"}]'::jsonb
  AND NOT d.difference @> '{"memberSweep":true}'::jsonb
  AND d.difference->'removals' = '[]'::jsonb
  AND EXISTS (
    SELECT FROM jsonb_array_elements(d.difference->'inserts') item
    WHERE item->>'table' = 'ExpenseAttribution'
      AND item#>>'{values,role}' = 'beneficiary'
      AND (item->>'naturalKey' LIKE 'legacy:%' OR item->>'naturalKey' LIKE 'line:%')
  )
  AND EXISTS (
    SELECT
    FROM "RecordKey" owner
    JOIN "Purchase" purchase ON purchase.id = owner."entityId"
      AND purchase."deletedAt" IS NULL
    JOIN "ImportSourceOrder" source ON source."purchaseId" = purchase.id
    JOIN "Decision" receipt ON receipt.subject = 'purchase:' || purchase.id::text
      AND receipt.value#>>'{review,proposedFix,observationId}' = source."acceptedObservationId"::text
    JOIN "RecordKey" share ON (share."scopeKind", share."scopeKey") = (owner."scopeKind", owner."scopeKey")
      AND share.entity = 'ExpenseAttribution' AND share."mergedAt" IS NULL AND share."rejectedAt" IS NULL
      AND starts_with(share."naturalKey", 'review:' || source."acceptedObservationId"::text || ':')
    JOIN "ExpenseAttribution" attribution ON attribution.id = share."entityId"
      AND attribution."deletedAt" IS NULL
    WHERE (owner."scopeKind", owner."scopeKey") = (d."scopeKind", d."scopeKey")
      AND owner.entity = 'purchase' AND owner."mergedAt" IS NULL AND owner."rejectedAt" IS NULL
      AND receipt.field = 'importReview' AND receipt.channel = 'assignment' AND receipt.kind = 'set'
      AND receipt."actorKind" = 'system'
      AND receipt.value->>'status' = 'applied'
      AND receipt.value#>>'{review,proposedFix,kind}' = 'reconcile_source_order'
      AND receipt.value#>>'{answers,0,authority}' = 'automatic'
  )
ORDER BY d."scopeKind", d."scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
