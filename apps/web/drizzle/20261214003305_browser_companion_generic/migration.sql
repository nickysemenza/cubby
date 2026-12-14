CREATE TABLE "BrowserOrderLocator" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"vendorId" uuid NOT NULL,
	"orderKey" text NOT NULL,
	"orderId" text,
	"purchaseId" uuid,
	"detailUrl" text,
	"verifiedAt" timestamp,
	"receiptFingerprint" text,
	"fingerprintedAt" timestamp,
	"lineLinkProposals" jsonb DEFAULT '[]' NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "BrowserOrderLocator_orderKey_check" CHECK ("orderKey" ~ '^(order|page):.+'),
	CONSTRAINT "BrowserOrderLocator_lineLinkProposals_check" CHECK (jsonb_typeof("lineLinkProposals") = 'array'),
	CONSTRAINT "BrowserOrderLocator_detailUrl_check" CHECK ("detailUrl" IS NULL OR ("detailUrl" LIKE 'https://%' AND "verifiedAt" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "BrowserProductEvidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"vendorId" uuid NOT NULL,
	"productId" uuid NOT NULL,
	"url" text NOT NULL,
	"sku" text,
	"observedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "BrowserProductEvidence_url_check" CHECK ("url" LIKE 'https://%')
);
--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" ADD COLUMN "expectedHost" text;--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" ADD COLUMN "expectedUrl" text;--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" ADD COLUMN "expectedOrderId" text;--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" ALTER COLUMN "approvedDomains" SET DEFAULT '[]';--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserOrderLocator_order_key" ON "BrowserOrderLocator" ("ledgerPartyId","vendorId","orderKey");--> statement-breakpoint
CREATE INDEX "BrowserOrderLocator_detailUrl_idx" ON "BrowserOrderLocator" ("ledgerPartyId","detailUrl");--> statement-breakpoint
CREATE INDEX "BrowserOrderLocator_vendorId_idx" ON "BrowserOrderLocator" ("vendorId");--> statement-breakpoint
CREATE INDEX "BrowserOrderLocator_purchaseId_idx" ON "BrowserOrderLocator" ("purchaseId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserProductEvidence_member_product_url_key" ON "BrowserProductEvidence" ("ledgerPartyId","productId","url");--> statement-breakpoint
CREATE INDEX "BrowserProductEvidence_vendor_sku_idx" ON "BrowserProductEvidence" ("vendorId","sku");--> statement-breakpoint
CREATE INDEX "BrowserProductEvidence_url_idx" ON "BrowserProductEvidence" ("url");--> statement-breakpoint
CREATE INDEX "BrowserProductEvidence_ledgerPartyId_idx" ON "BrowserProductEvidence" ("ledgerPartyId");--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" ADD CONSTRAINT "BrowserOrderLocator_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" ADD CONSTRAINT "BrowserOrderLocator_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" ADD CONSTRAINT "BrowserOrderLocator_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "BrowserProductEvidence" ADD CONSTRAINT "BrowserProductEvidence_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserProductEvidence" ADD CONSTRAINT "BrowserProductEvidence_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserProductEvidence" ADD CONSTRAINT "BrowserProductEvidence_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" DROP CONSTRAINT "BrowserCaptureCoordination_reason_check", ADD CONSTRAINT "BrowserCaptureCoordination_reason_check" CHECK ("reason" IS NULL OR "reason" IN ('login_required', 'captcha', 'not_found', 'layout_changed', 'network', 'denied_domain', 'held_for_review', 'identity_mismatch', 'other'));