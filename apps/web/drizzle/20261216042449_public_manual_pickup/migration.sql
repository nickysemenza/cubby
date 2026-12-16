CREATE TABLE "PublicManualPickup" (
	"runId" uuid PRIMARY KEY,
	"userId" text NOT NULL,
	"productId" uuid NOT NULL,
	"brand" text NOT NULL,
	"model" text NOT NULL,
	"productUpdatedAt" timestamp NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"claim" uuid,
	"expiresAt" timestamp with time zone,
	"evidenceUrl" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "PublicManualPickup_status_check" CHECK ("status" IN ('pending', 'candidate', 'manual')),
	CONSTRAINT "PublicManualPickup_lease_check" CHECK (("claim" IS NULL AND "expiresAt" IS NULL) OR
    ("claim" IS NOT NULL AND "expiresAt" IS NOT NULL AND "status" = 'pending')),
	CONSTRAINT "PublicManualPickup_evidence_check" CHECK (("status" = 'candidate') = ("evidenceUrl" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "PublicManualPickupGrant" (
	"userId" text PRIMARY KEY,
	"runner" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "PublicManualPickup_active_product_idx" ON "PublicManualPickup" ("productId") WHERE "status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "PublicManualPickup_claim_idx" ON "PublicManualPickup" ("claim") WHERE "claim" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "PublicManualPickup_owner_idx" ON "PublicManualPickup" ("userId","status","createdAt");--> statement-breakpoint
CREATE INDEX "PublicManualPickupGrant_runner_idx" ON "PublicManualPickupGrant" ("runner");--> statement-breakpoint
ALTER TABLE "PublicManualPickup" ADD CONSTRAINT "PublicManualPickup_run_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PublicManualPickup" ADD CONSTRAINT "PublicManualPickup_user_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PublicManualPickup" ADD CONSTRAINT "PublicManualPickup_product_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PublicManualPickupGrant" ADD CONSTRAINT "PublicManualPickupGrant_user_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;