CREATE TABLE "ProductCoverLookup" (
	"productId" uuid PRIMARY KEY,
	"requestId" uuid DEFAULT gen_random_uuid() NOT NULL,
	"gtin" text NOT NULL,
	"lookupCode" text NOT NULL,
	"galleryFingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"nextAttemptAt" timestamp,
	"lastError" text,
	"sourceUrl" text,
	"imageId" uuid,
	"requestedAt" timestamp DEFAULT now() NOT NULL,
	"completedAt" timestamp,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ProductCoverLookup_status_check" CHECK ("status" IN ('pending', 'attached', 'no_image', 'failed', 'cancelled')),
	CONSTRAINT "ProductCoverLookup_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "ProductCoverLookup_due_idx" ON "ProductCoverLookup" ("nextAttemptAt") WHERE "status" = 'pending';--> statement-breakpoint
ALTER TABLE "ProductCoverLookup" ADD CONSTRAINT "ProductCoverLookup_productId_Entity_id_fk" FOREIGN KEY ("productId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProductCoverLookup" ADD CONSTRAINT "ProductCoverLookup_imageId_Entity_id_fk" FOREIGN KEY ("imageId") REFERENCES "Entity"("id") ON DELETE SET NULL;