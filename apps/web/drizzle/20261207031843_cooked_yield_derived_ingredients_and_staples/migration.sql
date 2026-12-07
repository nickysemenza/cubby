ALTER TABLE "Ingredient" ADD COLUMN "derivedFromIngredientId" uuid;--> statement-breakpoint
ALTER TABLE "Ingredient" ADD COLUMN "yieldFactor" double precision;--> statement-breakpoint
ALTER TABLE "Ingredient" ADD COLUMN "nutritionMode" text;--> statement-breakpoint
ALTER TABLE "Recipe" ADD COLUMN "isStaple" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "retainedFraction" double precision;--> statement-breakpoint
CREATE INDEX "Ingredient_derivedFromIngredientId_idx" ON "Ingredient" ("derivedFromIngredientId");--> statement-breakpoint
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_derivedFromIngredientId_Ingredient_id_fk" FOREIGN KEY ("derivedFromIngredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_derived_transform_check" CHECK (("derivedFromIngredientId" IS NULL AND "yieldFactor" IS NULL AND "nutritionMode" IS NULL) OR ("derivedFromIngredientId" IS NOT NULL AND "derivedFromIngredientId" <> "id" AND "recipeId" IS NULL AND "yieldFactor" IS NOT NULL AND "yieldFactor" > 0 AND "yieldFactor" < 'Infinity'::double precision AND "nutritionMode" IN ('conserved', 'override')));--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD CONSTRAINT "RecipeSectionIngredient_retainedFraction_check" CHECK ("retainedFraction" IS NULL OR ("retainedFraction" > 0 AND "retainedFraction" <= 1));