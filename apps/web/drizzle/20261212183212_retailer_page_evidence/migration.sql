CREATE TABLE "RetailerPageEvidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"externalKey" text NOT NULL,
	"grantId" uuid NOT NULL,
	"kind" text NOT NULL,
	"identity" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"hold" text,
	"observedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "RetailerPageEvidence_kind_check" CHECK ("kind" IN ('product', 'shipment', 'return', 'gift_card'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "RetailerPageEvidence_accepted_key" ON "RetailerPageEvidence" ("externalKey","kind","identity") WHERE "hold" IS NULL;--> statement-breakpoint
CREATE INDEX "RetailerPageEvidence_externalKey_idx" ON "RetailerPageEvidence" ("externalKey");--> statement-breakpoint
CREATE INDEX "RetailerPageEvidence_grantId_idx" ON "RetailerPageEvidence" ("grantId");--> statement-breakpoint
ALTER TABLE "RetailerPageEvidence" ADD CONSTRAINT "RetailerPageEvidence_grantId_RetailerCaptureGrant_id_fkey" FOREIGN KEY ("grantId") REFERENCES "RetailerCaptureGrant"("id") ON DELETE CASCADE;