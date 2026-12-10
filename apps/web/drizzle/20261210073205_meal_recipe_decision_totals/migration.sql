ALTER TABLE "MealRecipe" ADD COLUMN "decisionTotals" jsonb;--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD COLUMN "decisionTotalsComputedAt" timestamp;--> statement-breakpoint
CREATE INDEX "MealRecipe_decisionTotals_stale_idx" ON "MealRecipe" ("id") WHERE "decisions" IS NOT NULL AND "decisionTotalsComputedAt" IS NULL AND "deletedAt" IS NULL;