LOCK TABLE "Decision", "FactKey", "Product", "ScopeDirty", "ScopeState" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO "FactKey" (key, "factKind", "factId")
SELECT 'index:product.fieldIdentityName:' || name, 'index:Product', id::text
FROM "Product" WHERE "deletedAt" IS NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE "ScopeDirty" d SET attempts = 0, conflicts = 0, seq = d.seq + 1,
  "claimToken" = NULL, "claimDeadline" = NULL, "claimedSeq" = NULL,
  "availableAt" = now(), "waitCause" = NULL, "lastError" = NULL, "updatedAt" = now()
FROM "ScopeState" s, "Product" p
WHERE d."scopeKind" = 'fields' AND d."scopeKey" = 'product:' || p.id::text
  AND p."deletedAt" IS NULL AND d.attempts > 0
  AND s."scopeKind" = d."scopeKind" AND s."scopeKey" = d."scopeKey"
  AND s."errorClass" IN ('failed', 'isolated')
  AND position('Product_name_brandId_key' IN d."lastError") > 0
  AND coalesce((SELECT choice.kind FROM "Decision" choice
    WHERE choice.subject = d."scopeKey" AND choice.channel = 'assignment' AND choice.slot = 'brandId'
    ORDER BY choice.at DESC, choice.id DESC LIMIT 1), 'release') = 'release'
  AND (d."claimToken" IS NULL OR d."claimDeadline" <= now());
