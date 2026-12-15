-- cubby:contract Browser Companion 0.15.0 retires the legacy background task queue; non-graceful deploy updates Worker and clients together.
DROP TABLE "BrowserCaptureCoordination";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP CONSTRAINT "MemberBrowserCompanionSettings_backgroundDailyCap_check";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 removes per-VendorAccount override columns; non-graceful deploy updates Worker and clients together.
ALTER TABLE "VendorAccount" DROP COLUMN "browserPassiveCaptureOverride";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 removes per-VendorAccount override columns; non-graceful deploy updates Worker and clients together.
ALTER TABLE "VendorAccount" DROP COLUMN "browserQuietBackfillOverride";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 removes per-VendorAccount override columns; non-graceful deploy updates Worker and clients together.
ALTER TABLE "VendorAccount" DROP COLUMN "browserBackgroundFetchOverride";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "passiveOrderCapture";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "quietOrderListBackfill";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "checkoutBadgeDetection";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "livePopupMemory";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "downloadPdfPrompt";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "aiReceiptAutoSettle";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "backgroundProductEnrichment";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "backgroundOrderFetch";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "backgroundDailyCap";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 simplifies settings to deniedDomains only; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "macSignInNotifications";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP CONSTRAINT IF EXISTS "MemberBrowserCompanionSettings_domains_check";--> statement-breakpoint
-- cubby:contract Browser Companion 0.15.0 removes approvedDomains allowlist; non-graceful deploy updates Worker and clients together.
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "approvedDomains";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" ADD CONSTRAINT "MemberBrowserCompanionSettings_domains_check" CHECK (jsonb_typeof("deniedDomains") = 'array');
