ALTER TABLE "Purchase" ADD COLUMN "lifecycleDisposition" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "Recipe" ADD COLUMN "cookbookSourceRecipeId" text;--> statement-breakpoint
ALTER TABLE "Recipe" ADD COLUMN "cookbookExtractionRevision" text;--> statement-breakpoint
CREATE INDEX "Recipe_cookbookId_sourceRecipeId_idx" ON "Recipe" ("cookbookId","cookbookSourceRecipeId") WHERE "cookbookId" IS NOT NULL AND "cookbookSourceRecipeId" IS NOT NULL AND "deletedAt" IS NULL;--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_lifecycleDisposition_check" CHECK ("lifecycleDisposition" IN ('active', 'cancelled', 'refunded'));