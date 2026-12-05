ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "parserVersion" text;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "optional" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "usage" text;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "form" text;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "densityQualifier" text;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "itemsRelation" text;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "alternateIngredientIds" jsonb;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "quantity" jsonb;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "parseQuality" jsonb;--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredient_parserVersion_idx" ON "RecipeSectionIngredient" ("parserVersion");