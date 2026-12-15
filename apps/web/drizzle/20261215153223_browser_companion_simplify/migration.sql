DROP TABLE "BrowserCaptureCoordination";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP CONSTRAINT "MemberBrowserCompanionSettings_backgroundDailyCap_check";--> statement-breakpoint
ALTER TABLE "VendorAccount" DROP COLUMN "browserPassiveCaptureOverride";--> statement-breakpoint
ALTER TABLE "VendorAccount" DROP COLUMN "browserQuietBackfillOverride";--> statement-breakpoint
ALTER TABLE "VendorAccount" DROP COLUMN "browserBackgroundFetchOverride";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "passiveOrderCapture";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "quietOrderListBackfill";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "checkoutBadgeDetection";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "livePopupMemory";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "downloadPdfPrompt";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "aiReceiptAutoSettle";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "backgroundProductEnrichment";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "backgroundOrderFetch";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "backgroundDailyCap";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "macSignInNotifications";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP CONSTRAINT IF EXISTS "MemberBrowserCompanionSettings_domains_check";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" DROP COLUMN "approvedDomains";--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" ADD CONSTRAINT "MemberBrowserCompanionSettings_domains_check" CHECK (jsonb_typeof("deniedDomains") = 'array');