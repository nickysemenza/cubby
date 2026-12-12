CREATE TABLE "RetailerOrderSummary" (
	"externalKey" text PRIMARY KEY,
	"grantId" uuid NOT NULL,
	"summary" jsonb NOT NULL,
	"needsReceipt" boolean DEFAULT true NOT NULL,
	"observedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "RetailerTenderEvidence" (
	"externalKey" text NOT NULL,
	"grantId" uuid NOT NULL,
	"giftHold" text,
	"refunds" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "RetailerOrderSummary_grantId_idx" ON "RetailerOrderSummary" ("grantId");--> statement-breakpoint
CREATE UNIQUE INDEX "RetailerTenderEvidence_order" ON "RetailerTenderEvidence" ("externalKey");--> statement-breakpoint
ALTER TABLE "RetailerOrderSummary" ADD CONSTRAINT "RetailerOrderSummary_grantId_RetailerCaptureGrant_id_fkey" FOREIGN KEY ("grantId") REFERENCES "RetailerCaptureGrant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "RetailerTenderEvidence" ADD CONSTRAINT "RetailerTenderEvidence_grantId_RetailerCaptureGrant_id_fkey" FOREIGN KEY ("grantId") REFERENCES "RetailerCaptureGrant"("id");