CREATE TABLE "BrowserRunScreenshot" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"userId" text NOT NULL,
	"imageShortcode" text NOT NULL,
	"storageKey" text NOT NULL,
	"contentType" text NOT NULL,
	"pageUrl" text NOT NULL,
	"title" text NOT NULL,
	"note" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "BrowserRunScreenshot_pageUrl_check" CHECK ("pageUrl" LIKE 'https://%')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserRunScreenshot_run_shortcode_key" ON "BrowserRunScreenshot" ("runId","imageShortcode");--> statement-breakpoint
CREATE INDEX "BrowserRunScreenshot_runId_idx" ON "BrowserRunScreenshot" ("runId");--> statement-breakpoint
ALTER TABLE "BrowserRunScreenshot" ADD CONSTRAINT "BrowserRunScreenshot_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRunScreenshot" ADD CONSTRAINT "BrowserRunScreenshot_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserRunScreenshot" ADD CONSTRAINT "BrowserRunScreenshot_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_status_check", ADD CONSTRAINT "BrowserRepairProposal_status_check" CHECK ("status" IN ('proposed', 'approved', 'rejected', 'applied', 'partially_applied', 'failed', 'findings_only', 'reverted', 'expired'));