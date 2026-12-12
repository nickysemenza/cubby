CREATE TABLE "RetailerOrderSummary" (
	"externalKey" text PRIMARY KEY,
	"grantId" uuid NOT NULL,
	"summary" jsonb NOT NULL,
	"needsReceipt" boolean DEFAULT true NOT NULL,
	"observedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "RetailerOrderSummary_grantId_idx" ON "RetailerOrderSummary" ("grantId");--> statement-breakpoint
ALTER TABLE "RetailerOrderSummary" ADD CONSTRAINT "RetailerOrderSummary_grantId_RetailerCaptureGrant_id_fkey" FOREIGN KEY ("grantId") REFERENCES "RetailerCaptureGrant"("id") ON DELETE CASCADE;