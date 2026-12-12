CREATE TABLE "RetailerCaptureGrant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"vendorId" uuid NOT NULL,
	"vendorAccountId" uuid NOT NULL,
	"retailer" text NOT NULL,
	"tokenHash" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"revokedAt" timestamp,
	"lastCaptureAt" timestamp,
	"captureCount" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "RetailerCaptureGrant_retailer_check" CHECK ("retailer" IN ('amazon')),
	CONSTRAINT "RetailerCaptureGrant_tokenHash_check" CHECK ("tokenHash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "RetailerCaptureGrant_tokenHash_key" ON "RetailerCaptureGrant" ("tokenHash");--> statement-breakpoint
CREATE UNIQUE INDEX "RetailerCaptureGrant_live_account_key" ON "RetailerCaptureGrant" ("userId","vendorAccountId") WHERE "revokedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "RetailerCaptureGrant_userId_idx" ON "RetailerCaptureGrant" ("userId");--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" ADD CONSTRAINT "RetailerCaptureGrant_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" ADD CONSTRAINT "RetailerCaptureGrant_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" ADD CONSTRAINT "RetailerCaptureGrant_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" ADD CONSTRAINT "RetailerCaptureGrant_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id");