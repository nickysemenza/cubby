CREATE TABLE "ProductCatalogEntry" (
	"productId" uuid PRIMARY KEY,
	"groupKey" uuid,
	"facts" jsonb DEFAULT '{}' NOT NULL,
	"factsHash" text NOT NULL,
	"answerHash" text,
	"runId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "ProductCatalogEntry_groupKey_idx" ON "ProductCatalogEntry" ("groupKey") WHERE "groupKey" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductCatalogEntry" ADD CONSTRAINT "ProductCatalogEntry_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;