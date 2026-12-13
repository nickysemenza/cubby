-- Browser Companion: one revocable key per member Chrome installation
-- (BrowserCompanionGrant) replaces one key per retailer account
-- (RetailerCaptureGrant), with member-wide defaults
-- (MemberBrowserCompanionSettings), ephemeral background-runner state
-- (BrowserCaptureCoordination) and three nullable VendorAccount overrides
-- that inherit those defaults, plus per-key media upload reservations
-- (BrowserMediaReservation).
-- No retailer key carries over: every member signs the extension in again, so
-- a revoked, reassigned or stale credential never regains access. The retired
-- table is retained evidence: it moves to the archive schema without its
-- foreign keys or secondary indexes.
CREATE TABLE "BrowserCaptureCoordination" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"vendorAccountId" uuid,
	"targetKind" text NOT NULL,
	"targetEntityId" uuid NOT NULL,
	"targetKey" text NOT NULL,
	"claimedByGrantId" uuid,
	"claimExpiresAt" timestamp,
	"lastClaimedAt" timestamp,
	"claimHistory" timestamp[] DEFAULT '{}'::timestamp[] NOT NULL,
	"pauseScopeKey" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"reason" text,
	"notifiedAt" timestamp,
	"cooldownUntil" timestamp,
	"attemptCount" integer DEFAULT 0 NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "BrowserCaptureCoordination_targetKind_check" CHECK ("targetKind" IN ('order_detail', 'product_enrichment')),
	CONSTRAINT "BrowserCaptureCoordination_status_check" CHECK ("status" IN ('active', 'needs_human', 'cooldown')),
	CONSTRAINT "BrowserCaptureCoordination_reason_check" CHECK ("reason" IS NULL OR "reason" IN ('login_required', 'captcha', 'not_found', 'layout_changed', 'network', 'denied_domain', 'other')),
	CONSTRAINT "BrowserCaptureCoordination_pauseScopeKey_check" CHECK ("pauseScopeKey" ~ '^(account|domain):.+')
);
--> statement-breakpoint
CREATE TABLE "BrowserCompanionGrant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"deviceLabel" text NOT NULL,
	"extensionVersion" text,
	"tokenHash" text NOT NULL,
	"grantedOrigins" jsonb DEFAULT '[]' NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"revokedAt" timestamp,
	"lastSeenAt" timestamp,
	"lastCaptureAt" timestamp,
	"captureCount" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "BrowserCompanionGrant_tokenHash_check" CHECK ("tokenHash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "BrowserCompanionGrant_grantedOrigins_check" CHECK (jsonb_typeof("grantedOrigins") = 'array')
);
--> statement-breakpoint
CREATE TABLE "BrowserMediaReservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"imageId" uuid NOT NULL,
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"grantId" uuid NOT NULL,
	"contentType" text NOT NULL,
	"byteLength" integer NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"consumedAt" timestamp,
	CONSTRAINT "BrowserMediaReservation_contentType_check" CHECK ("contentType" IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
	CONSTRAINT "BrowserMediaReservation_byteLength_check" CHECK ("byteLength" BETWEEN 1 AND 26214400)
);
--> statement-breakpoint
CREATE TABLE "MemberBrowserCompanionSettings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"passiveOrderCapture" boolean DEFAULT true NOT NULL,
	"quietOrderListBackfill" boolean DEFAULT false NOT NULL,
	"checkoutBadgeDetection" boolean DEFAULT true NOT NULL,
	"livePopupMemory" boolean DEFAULT true NOT NULL,
	"downloadPdfPrompt" boolean DEFAULT true NOT NULL,
	"aiReceiptAutoSettle" boolean DEFAULT true NOT NULL,
	"backgroundProductEnrichment" boolean DEFAULT true NOT NULL,
	"backgroundOrderFetch" boolean DEFAULT true NOT NULL,
	"backgroundDailyCap" integer DEFAULT 15 NOT NULL,
	"macSignInNotifications" boolean DEFAULT true NOT NULL,
	"approvedDomains" jsonb DEFAULT '["amazon.com", "wholefoodsmarket.com"]' NOT NULL,
	"deniedDomains" jsonb DEFAULT '[]' NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "MemberBrowserCompanionSettings_backgroundDailyCap_check" CHECK ("backgroundDailyCap" BETWEEN 1 AND 50),
	CONSTRAINT "MemberBrowserCompanionSettings_domains_check" CHECK (jsonb_typeof("approvedDomains") = 'array' AND jsonb_typeof("deniedDomains") = 'array')
);
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS archive;--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" DROP CONSTRAINT "RetailerCaptureGrant_userId_user_id_fk";--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" DROP CONSTRAINT "RetailerCaptureGrant_ledgerPartyId_LedgerParty_id_fk";--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" DROP CONSTRAINT "RetailerCaptureGrant_vendorId_Vendor_id_fk";--> statement-breakpoint
ALTER TABLE "RetailerCaptureGrant" DROP CONSTRAINT "RetailerCaptureGrant_vendorAccountId_VendorAccount_id_fk";--> statement-breakpoint
DROP INDEX "RetailerCaptureGrant_tokenHash_key";--> statement-breakpoint
DROP INDEX "RetailerCaptureGrant_live_account_key";--> statement-breakpoint
DROP INDEX "RetailerCaptureGrant_userId_idx";--> statement-breakpoint
-- cubby:contract Non-graceful deploy: this release replaces every grant reader and writer with BrowserCompanionGrant; members reconnect the extension, and no retailer key carries over.
ALTER TABLE "RetailerCaptureGrant" SET SCHEMA archive;--> statement-breakpoint
ALTER TABLE "VendorAccount" ADD COLUMN "browserPassiveCaptureOverride" boolean;--> statement-breakpoint
ALTER TABLE "VendorAccount" ADD COLUMN "browserQuietBackfillOverride" boolean;--> statement-breakpoint
ALTER TABLE "VendorAccount" ADD COLUMN "browserBackgroundFetchOverride" boolean;--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserCaptureCoordination_target_key" ON "BrowserCaptureCoordination" ("ledgerPartyId","targetKind","targetKey");--> statement-breakpoint
CREATE INDEX "BrowserCaptureCoordination_vendorAccountId_idx" ON "BrowserCaptureCoordination" ("vendorAccountId");--> statement-breakpoint
CREATE INDEX "BrowserCaptureCoordination_claimedByGrantId_idx" ON "BrowserCaptureCoordination" ("claimedByGrantId");--> statement-breakpoint
CREATE INDEX "BrowserCaptureCoordination_needs_human_idx" ON "BrowserCaptureCoordination" ("ledgerPartyId","pauseScopeKey") WHERE "status" = 'needs_human';--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserCaptureCoordination_announced_scope_key" ON "BrowserCaptureCoordination" ("ledgerPartyId","pauseScopeKey") WHERE "status" = 'needs_human' AND "notifiedAt" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserCompanionGrant_tokenHash_key" ON "BrowserCompanionGrant" ("tokenHash");--> statement-breakpoint
CREATE INDEX "BrowserCompanionGrant_userId_idx" ON "BrowserCompanionGrant" ("userId");--> statement-breakpoint
CREATE INDEX "BrowserCompanionGrant_ledgerPartyId_idx" ON "BrowserCompanionGrant" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserMediaReservation_imageId_key" ON "BrowserMediaReservation" ("imageId");--> statement-breakpoint
CREATE INDEX "BrowserMediaReservation_grantId_idx" ON "BrowserMediaReservation" ("grantId");--> statement-breakpoint
CREATE INDEX "BrowserMediaReservation_ledgerPartyId_idx" ON "BrowserMediaReservation" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "MemberBrowserCompanionSettings_member_key" ON "MemberBrowserCompanionSettings" ("userId","ledgerPartyId");--> statement-breakpoint
CREATE INDEX "MemberBrowserCompanionSettings_ledgerPartyId_idx" ON "MemberBrowserCompanionSettings" ("ledgerPartyId");--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" ADD CONSTRAINT "BrowserCaptureCoordination_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" ADD CONSTRAINT "BrowserCaptureCoordination_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id");--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" ADD CONSTRAINT "BrowserCaptureCoordination_claimedByGrantId_BrowserCompanionGra" FOREIGN KEY ("claimedByGrantId") REFERENCES "BrowserCompanionGrant"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "BrowserCompanionGrant" ADD CONSTRAINT "BrowserCompanionGrant_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserCompanionGrant" ADD CONSTRAINT "BrowserCompanionGrant_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserMediaReservation" ADD CONSTRAINT "BrowserMediaReservation_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserMediaReservation" ADD CONSTRAINT "BrowserMediaReservation_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserMediaReservation" ADD CONSTRAINT "BrowserMediaReservation_grantId_BrowserCompanionGrant_id_fk" FOREIGN KEY ("grantId") REFERENCES "BrowserCompanionGrant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" ADD CONSTRAINT "MemberBrowserCompanionSettings_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" ADD CONSTRAINT "MemberBrowserCompanionSettings_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");