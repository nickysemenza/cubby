CREATE TABLE "ProductCatalogLookup" (
	"productId" uuid PRIMARY KEY,
	"evidence" text NOT NULL,
	"requestId" uuid DEFAULT gen_random_uuid() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"nextAttemptAt" timestamp DEFAULT now(),
	"requestedAt" timestamp DEFAULT now() NOT NULL,
	"attemptedAt" timestamp,
	"outcome" jsonb
);
--> statement-breakpoint
CREATE INDEX "ProductCatalogLookup_due_idx" ON "ProductCatalogLookup" ("nextAttemptAt") WHERE "nextAttemptAt" is not null;--> statement-breakpoint
ALTER TABLE "ProductCatalogLookup" ADD CONSTRAINT "ProductCatalogLookup_productId_Entity_id_fk" FOREIGN KEY ("productId") REFERENCES "Entity"("id") ON DELETE CASCADE;