CREATE TABLE "CatalogTable" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"categoryId" uuid NOT NULL,
	"title" text NOT NULL,
	"columns" jsonb DEFAULT '[]' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"runId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ProductCatalogEntry" ADD COLUMN "tableId" uuid;--> statement-breakpoint
ALTER TABLE "ProductCatalogEntry" ADD COLUMN "cells" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductCatalogEntry" ADD COLUMN "cellsHash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductCatalogEntry" ADD COLUMN "catalogAnswerHash" text;--> statement-breakpoint
ALTER TABLE "ProductCatalogEntry" ADD COLUMN "catalogRunId" uuid;--> statement-breakpoint
CREATE INDEX "CatalogTable_categoryId_idx" ON "CatalogTable" ("categoryId","position");--> statement-breakpoint
CREATE INDEX "ProductCatalogEntry_tableId_idx" ON "ProductCatalogEntry" ("tableId") WHERE "tableId" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "CatalogTable" ADD CONSTRAINT "CatalogTable_categoryId_ProductCategory_id_fk" FOREIGN KEY ("categoryId") REFERENCES "ProductCategory"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProductCatalogEntry" ADD CONSTRAINT "ProductCatalogEntry_tableId_CatalogTable_id_fk" FOREIGN KEY ("tableId") REFERENCES "CatalogTable"("id") ON DELETE SET NULL;