CREATE TABLE "ShopOrder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"linkedPurchaseId" uuid,
	"vendorId" uuid,
	"shopOrderId" text NOT NULL,
	"source" text NOT NULL,
	"displayName" text NOT NULL,
	"sellerName" text,
	"sellerDomain" text,
	"myshopifyDomain" text,
	"shopifyShopId" text,
	"shopifyOrderId" text,
	"orderStatusToken" text,
	"placedAt" timestamp,
	"status" text,
	"deliveryStatus" text,
	"paymentStatus" text,
	"currency" text,
	"totalMinor" bigint,
	"lineSumMinor" bigint,
	"unitemizedDeltaMinor" bigint,
	"financialChecksum" text,
	"rawPayload" jsonb NOT NULL,
	"firstSeenAt" timestamp DEFAULT now() NOT NULL,
	"lastSyncedAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "ShopOrder_source_check" CHECK ("source" IN ('shopify','email','shipment'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ShopOrder_shortcode_unique" ON "ShopOrder" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "ShopOrder_member_order_key" ON "ShopOrder" ("ledgerPartyId","shopOrderId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "ShopOrder_ledgerPartyId_idx" ON "ShopOrder" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "ShopOrder_linkedPurchaseId_idx" ON "ShopOrder" ("linkedPurchaseId");--> statement-breakpoint
CREATE INDEX "ShopOrder_vendorId_idx" ON "ShopOrder" ("vendorId");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_linkedPurchaseId_Purchase_id_fk" FOREIGN KEY ("linkedPurchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Run" DROP CONSTRAINT "Run_purpose_check", ADD CONSTRAINT "Run_purpose_check" CHECK ("purpose" IN ('shop_sync', 'account_sync', 'mail_import', 'purchase_validation', 'product_enrichment', 'agent_work', 'member_session', 'photo_inventory', 'ai_suggest', 'ai_refresh', 'background', 'file_import', 'mail_search', 'mail_discovery', 'mail_reclassify', 'connection_discovery', 'maintenance', 'derived_refresh', 'sweep'));--> statement-breakpoint
ALTER TABLE "Ask" DROP CONSTRAINT "Ask_waitCause_check", ADD CONSTRAINT "Ask_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'rate_limited', 'device'));--> statement-breakpoint
ALTER TABLE "EntityExternalId" DROP CONSTRAINT "EntityExternalId_kind_check", ADD CONSTRAINT "EntityExternalId_kind_check" CHECK (("entityKind", "kind") IN (('product', 'asin'), ('product', 'retailer_sku'), ('product', 'internet_number'), ('product', 'item_number'), ('product', 'catalog_number'), ('product', 'manufacturer_part'), ('product', 'gtin_14'), ('purchase', 'platform_order_id'), ('purchase', 'order_status_token'), ('purchase', 'invoice_number'), ('vendor', 'shopify_domain'), ('vendor', 'shopify_shop_id'), ('vendor', 'platform_shop_id'), ('project', 'folder')));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_kind_check", ADD CONSTRAINT "Entity_kind_check" CHECK ("kind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'ledgerParty', 'ledgerTransfer', 'project', 'task', 'vendor', 'purchase', 'financialAccount', 'financialTransaction', 'expense', 'image', 'planting', 'gardenEntry', 'vendorAccount', 'productCategory', 'run', 'device', 'plant', 'spendingCategory', 'email', 'imageJob', 'sourceTransactionRecord', 'transactionImport', 'shipment', 'sourceOccurrence', 'shopOrder'));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_shortcode_prefix_check", ADD CONSTRAINT "Entity_shortcode_prefix_check" CHECK ("shortcode" IS NULL OR CASE "kind" WHEN 'product' THEN "shortcode" LIKE 'PRD-%' WHEN 'recipe' THEN "shortcode" LIKE 'RCP-%' WHEN 'ingredient' THEN "shortcode" LIKE 'ING-%' WHEN 'cookbook' THEN "shortcode" LIKE 'CKB-%' WHEN 'location' THEN "shortcode" LIKE 'LOC-%' WHEN 'inventory' THEN "shortcode" LIKE 'INV-%' WHEN 'meal' THEN "shortcode" LIKE 'MEL-%' WHEN 'ledgerParty' THEN "shortcode" LIKE 'LPY-%' WHEN 'ledgerTransfer' THEN "shortcode" LIKE 'LTR-%' WHEN 'project' THEN "shortcode" LIKE 'PRJ-%' WHEN 'task' THEN "shortcode" LIKE 'TSK-%' WHEN 'vendor' THEN "shortcode" LIKE 'VEN-%' WHEN 'purchase' THEN "shortcode" LIKE 'PUR-%' WHEN 'financialAccount' THEN "shortcode" LIKE 'FAC-%' WHEN 'financialTransaction' THEN "shortcode" LIKE 'FTX-%' WHEN 'expense' THEN "shortcode" LIKE 'EXP-%' WHEN 'image' THEN "shortcode" LIKE 'IMG-%' WHEN 'planting' THEN "shortcode" LIKE 'PLT-%' WHEN 'gardenEntry' THEN "shortcode" LIKE 'GDE-%' WHEN 'vendorAccount' THEN "shortcode" LIKE 'VACCT-%' WHEN 'productCategory' THEN "shortcode" LIKE 'CAT-%' WHEN 'run' THEN "shortcode" LIKE 'RUN-%' WHEN 'device' THEN "shortcode" LIKE 'DEV-%' WHEN 'plant' THEN "shortcode" LIKE 'PLANT-%' WHEN 'spendingCategory' THEN "shortcode" LIKE 'SPC-%' WHEN 'email' THEN "shortcode" LIKE 'EML-%' WHEN 'imageJob' THEN "shortcode" LIKE 'IPR-%' WHEN 'sourceTransactionRecord' THEN "shortcode" LIKE 'STR-%' WHEN 'transactionImport' THEN "shortcode" LIKE 'TIM-%' WHEN 'shipment' THEN "shortcode" LIKE 'SHIP-%' WHEN 'sourceOccurrence' THEN "shortcode" LIKE 'SOC-%' WHEN 'shopOrder' THEN "shortcode" LIKE 'SHO-%' ELSE false END);--> statement-breakpoint
ALTER TABLE "Pass" DROP CONSTRAINT "Pass_waitCause_check", ADD CONSTRAINT "Pass_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'rate_limited', 'device'));--> statement-breakpoint
ALTER TABLE "ScopeDirty" DROP CONSTRAINT "ScopeDirty_waitCause_check", ADD CONSTRAINT "ScopeDirty_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'rate_limited', 'device'));--> statement-breakpoint
ALTER TABLE "ImportPreparedOrder" DROP CONSTRAINT "ImportPreparedOrder_source_kind_check", ADD CONSTRAINT "ImportPreparedOrder_source_kind_check" CHECK ("sourceKind" IN ('browser_order', 'mail_message', 'mail_attachment', 'receipt_photo', 'vendor_export', 'shop_order'));--> statement-breakpoint
ALTER TABLE "ImportSourceClaim" DROP CONSTRAINT "ImportSourceClaim_kind_check", ADD CONSTRAINT "ImportSourceClaim_kind_check" CHECK ("kind" IN ('browser_order', 'mail_message', 'mail_attachment', 'receipt_photo', 'vendor_export', 'shop_order'));