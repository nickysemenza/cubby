ALTER TABLE "ImageProcessingOrphan" ADD COLUMN "claimToken" uuid;--> statement-breakpoint
ALTER TABLE "ImageProcessingOrphan" ADD COLUMN "claimedUntil" timestamp;--> statement-breakpoint
ALTER TABLE "DeviceAlertDelivery" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "DeviceAlertDelivery" ADD COLUMN "deadAt" timestamp;--> statement-breakpoint
DROP INDEX "Vendor_name_live_key";--> statement-breakpoint
CREATE UNIQUE INDEX "Vendor_name_live_key" ON "Vendor" (lower(btrim("name", E' \t\r\n'))) WHERE "deletedAt" IS NULL;--> statement-breakpoint
DROP INDEX "AiAnalysis_active_key";--> statement-breakpoint
CREATE UNIQUE INDEX "AiAnalysis_active_key" ON "AiAnalysis" ("entityKind",coalesce("entityId", '00000000-0000-0000-0000-000000000000'::uuid),"feature","model","promptVersion","inputFingerprint",coalesce("provider", ''),coalesce("resultSchemaRevision", 0)) WHERE "deletedAt" IS NULL;--> statement-breakpoint
DROP INDEX "DeviceAlertDelivery_pending_idx";--> statement-breakpoint
CREATE INDEX "DeviceAlertDelivery_pending_idx" ON "DeviceAlertDelivery" ("availableAt") WHERE "acceptedAt" IS NULL AND "deadAt" IS NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "BrowserProductEvidence_productId_idx" ON "BrowserProductEvidence" ("productId");--> statement-breakpoint
-- cubby:post-tx-index
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "ProductCategory_root_name_key" ON "ProductCategory" ("name") WHERE "deletedAt" IS NULL AND "parentId" IS NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SourceOrderObservation_vendorId_idx" ON "SourceOrderObservation" ("vendorId") WHERE "vendorId" IS NOT NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "OrderMail_ledgerPartyId_idx" ON "OrderMail" ("ledgerPartyId");--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "OrderMail_vendorId_idx" ON "OrderMail" ("vendorId") WHERE "vendorId" IS NOT NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ImageProcessingSubmissionJob_jobId_idx" ON "ImageProcessingSubmissionJob" ("jobId");--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ShipmentItem_productId_idx" ON "ShipmentItem" ("productId");--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ShipmentItem_expenseId_idx" ON "ShipmentItem" ("expenseId") WHERE "expenseId" IS NOT NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ShipmentObservation_sourcePackage_idx" ON "ShipmentObservation" ("sourcePackageId");--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ShipmentObservation_supersededBy_idx" ON "ShipmentObservation" ("supersededById") WHERE "supersededById" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" DROP CONSTRAINT "BrowserOrderLocator_vendorId_Vendor_id_fk", ADD CONSTRAINT "BrowserOrderLocator_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_runId_Run_id_fk", ADD CONSTRAINT "BrowserRepairProposal_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_purchaseId_Purchase_id_fk", ADD CONSTRAINT "BrowserRepairProposal_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_vendorAccountId_VendorAccount_id_fk", ADD CONSTRAINT "BrowserRepairProposal_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_productId_Product_id_fk", ADD CONSTRAINT "BrowserRepairProposal_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_userId_user_id_fk", ADD CONSTRAINT "BrowserRepairProposal_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ShipmentItem" DROP CONSTRAINT "ShipmentItem_productId_Product_id_fk", ADD CONSTRAINT "ShipmentItem_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "NeedsYouQuestion" ADD CONSTRAINT "NeedsYouQuestion_secondary_all_or_none_check" CHECK (num_nonnulls("secondaryEntity", "secondaryEntityId", "secondaryShortcode") IN (0, 3));--> statement-breakpoint
ALTER TABLE "AiUsage" ADD CONSTRAINT "AiUsage_entity_pair_check" CHECK (("entityId" IS NULL) = ("entityKind" IS NULL));--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" ADD CONSTRAINT "FinancialEvidenceAlias_owner_check" CHECK (num_nonnulls("observationId", "eventId", "historicalTransactionId") >= 1);--> statement-breakpoint
ALTER TABLE "PurchasePaymentEvidence" ADD CONSTRAINT "PurchasePaymentEvidence_owner_check" CHECK (num_nonnulls("purchaseId", "sourceClaimId", "orderObservationId") >= 1);--> statement-breakpoint
ALTER TABLE "DeviceAlertDelivery" ADD CONSTRAINT "DeviceAlertDelivery_attempts_check" CHECK ("attempts" >= 0);--> statement-breakpoint
ALTER TABLE "LedgerSourceClaim" DROP CONSTRAINT "LedgerSourceClaim_reconciliation_check", ADD CONSTRAINT "LedgerSourceClaim_reconciliation_check" CHECK (abs("targetAmountMinor") <= 100000000000000
          AND coalesce(jsonb_typeof("normalizedEvidence"->'amount') = 'number', false)
          AND ("normalizedEvidence"->>'amount')::numeric * 100 = trunc(("normalizedEvidence"->>'amount')::numeric * 100)
          AND abs(("normalizedEvidence"->>'amount')::numeric * 100) <= 100000000000000
          AND (("reconciliationDecision" = 'amounts_match'
            AND "reconciliationNote" IS NULL
            AND ("normalizedEvidence"->>'amount')::numeric * 100 = "targetAmountMinor")
          OR ("reconciliationDecision" = 'accept_target_amount'
            AND "reconciliationNote" IS NOT NULL
            AND length(btrim("reconciliationNote", E' \t\r\n')) > 0
            AND ("normalizedEvidence"->>'amount')::numeric * 100 <> "targetAmountMinor")));--> statement-breakpoint
ALTER TABLE "MealFoodEntry" DROP CONSTRAINT "MealFoodEntry_amount_check", ADD CONSTRAINT "MealFoodEntry_amount_check" CHECK (
  ("amountValue" IS NULL AND "amountUnit" IS NULL) OR (
    "amountValue" IS NOT NULL AND "amountUnit" IS NOT NULL
    AND "amountValue" > 0 AND "amountValue" < 'Infinity'::double precision
    AND length(btrim("amountUnit", E' \t\r\n')) > 0 AND "amountUnit" = btrim("amountUnit", E' \t\r\n')
  )
);--> statement-breakpoint
ALTER TABLE "MealFoodEntry" DROP CONSTRAINT "MealFoodEntry_source_check", ADD CONSTRAINT "MealFoodEntry_source_check" CHECK (("sourceKind" = 'ingredient' AND "ingredientId" IS NOT NULL AND "productId" IS NULL AND "amountValue" IS NOT NULL AND "name" IS NULL AND "nutrients" IS NULL) OR ("sourceKind" = 'product' AND "ingredientId" IS NULL AND "productId" IS NOT NULL AND "amountValue" IS NOT NULL AND "name" IS NULL AND "nutrients" IS NULL) OR ("sourceKind" = 'manual' AND "ingredientId" IS NULL AND "productId" IS NULL AND length(btrim("name", E' \t\r\n')) > 0 AND "name" IS NOT NULL AND "nutrients" IS NOT NULL AND jsonb_typeof("nutrients") = 'object' AND "nutrients" <> '{}'::jsonb));--> statement-breakpoint
ALTER TABLE "MealRecipePortion" DROP CONSTRAINT "MealRecipePortion_amount_check", ADD CONSTRAINT "MealRecipePortion_amount_check" CHECK (
  ("amountValue" IS NULL AND "amountUnit" IS NULL) OR (
    "amountValue" IS NOT NULL AND "amountUnit" IS NOT NULL
    AND "amountValue" > 0 AND "amountValue" < 'Infinity'::double precision
    AND length(btrim("amountUnit", E' \t\r\n')) > 0 AND "amountUnit" = btrim("amountUnit", E' \t\r\n')
  )
);