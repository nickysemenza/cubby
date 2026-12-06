CREATE TABLE "RecipeSectionIngredientOption" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"recipeSectionIngredientId" uuid NOT NULL,
	"sortOrder" integer DEFAULT 0 NOT NULL,
	"ingredientId" uuid NOT NULL,
	"amounts" jsonb DEFAULT '[]' NOT NULL,
	"quantity" jsonb,
	"modifier" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
ALTER TABLE "Recipe" ADD COLUMN "defaultSubstituteIngredientId" uuid;--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD COLUMN "decisions" jsonb;--> statement-breakpoint
CREATE INDEX "Recipe_defaultSubstituteIngredientId_idx" ON "Recipe" ("defaultSubstituteIngredientId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredientOption_lineId_idx" ON "RecipeSectionIngredientOption" ("recipeSectionIngredientId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredientOption_ingredientId_idx" ON "RecipeSectionIngredientOption" ("ingredientId");--> statement-breakpoint
CREATE UNIQUE INDEX "RecipeSectionIngredientOption_line_ingredient_key" ON "RecipeSectionIngredientOption" ("recipeSectionIngredientId","ingredientId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_defaultSubstituteIngredientId_Ingredient_id_fk" FOREIGN KEY ("defaultSubstituteIngredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD CONSTRAINT "RecipeSectionIngredientOption_recipeSectionIngredientId_RecipeS" FOREIGN KEY ("recipeSectionIngredientId") REFERENCES "RecipeSectionIngredient"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD CONSTRAINT "RecipeSectionIngredientOption_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
INSERT INTO "RecipeSectionIngredientOption" ("recipeSectionIngredientId", "sortOrder", "ingredientId")
SELECT rsi.id, (alt.ord - 1)::integer, i.id
FROM "RecipeSectionIngredient" rsi
CROSS JOIN LATERAL jsonb_array_elements_text(rsi."alternateIngredientIds") WITH ORDINALITY AS alt(code, ord)
JOIN "Ingredient" i ON i.shortcode = alt.code AND i."deletedAt" IS NULL
WHERE rsi."deletedAt" IS NULL
  AND rsi."alternateIngredientIds" IS NOT NULL
  AND jsonb_array_length(rsi."alternateIngredientIds") > 0
ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" DROP COLUMN "alternateIngredientIds";