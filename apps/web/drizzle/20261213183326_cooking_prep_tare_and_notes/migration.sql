ALTER TABLE "Product" ADD COLUMN "tareGrams" real;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "usableCapacityMl" real;--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD COLUMN "yieldDetails" jsonb;--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD COLUMN "cookNote" text;--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD COLUMN "sharedGrams" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD COLUMN "closedAt" timestamp;--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD CONSTRAINT "MealRecipe_sharedGrams_check" CHECK ("sharedGrams" >= 0);