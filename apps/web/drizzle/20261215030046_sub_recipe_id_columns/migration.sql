-- Recipe lines and options name their sub-recipe directly. Until now a
-- sub-recipe was reached through a stand-in Ingredient row carrying
-- "recipeId"; this moves every such reference onto "subRecipeId" in place
-- (line and option IDs, order and amounts are untouched, so recorded
-- MealRecipe.decisions keep naming the same lines and option positions) and
-- then removes the stand-ins.
--
-- Tables this migration only reads, held still for the checks below.
LOCK TABLE "MealFoodEntry", "Plant", "Product", "MealRecipe", "DataException", "ImageEvidence", "EntityLink", "EntityAttachment", "EntityExternalId", "AiAnalysis", "AiUsage" IN SHARE MODE;--> statement-breakpoint
LOCK TABLE "Entity", "QualitySnapshot", "SearchDocument" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- Refuse before changing anything if a stand-in holds something this migration
-- has no destination for.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "MealFoodEntry" x JOIN "Ingredient" p ON p.id = x."ingredientId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a MealFoodEntry uses one as its ingredient';
  END IF;
  IF EXISTS (SELECT 1 FROM "Product" x JOIN "Ingredient" p ON p.id = x."ingredientId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a Product is linked to one';
  END IF;
  IF EXISTS (SELECT 1 FROM "Plant" x JOIN "Ingredient" p ON p.id = x."ingredientId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a Plant is linked to one';
  END IF;
  IF EXISTS (SELECT 1 FROM "Recipe" x JOIN "Ingredient" p ON p.id = x."defaultSubstituteIngredientId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a Recipe uses one as its default substitute';
  END IF;
  IF EXISTS (SELECT 1 FROM "Ingredient" x JOIN "Ingredient" p ON p.id = x."derivedFromIngredientId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: an Ingredient is derived from one';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "MealRecipe" m
    CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(m.decisions) = 'object' THEN m.decisions ELSE '{}'::jsonb END) AS d(key, value)
    JOIN "Ingredient" p ON LOWER(d.value->>'substituteIngredientId') = LOWER(p.shortcode)
    WHERE p."recipeId" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a MealRecipe decision substitutes one';
  END IF;
  IF EXISTS (SELECT 1 FROM "DataException" x JOIN "Ingredient" p ON p.id = x."entityId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a DataException is recorded on one';
  END IF;
  IF EXISTS (SELECT 1 FROM "ImageEvidence" x JOIN "Ingredient" p ON p.id = x."entityId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: ImageEvidence is recorded on one';
  END IF;
  IF EXISTS (SELECT 1 FROM "EntityAttachment" x JOIN "Ingredient" p ON p.id = x."entityId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: an EntityAttachment is recorded on one';
  END IF;
  IF EXISTS (SELECT 1 FROM "EntityExternalId" x JOIN "Ingredient" p ON p.id = x."entityId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: an EntityExternalId is recorded on one';
  END IF;
  IF EXISTS (SELECT 1 FROM "AiUsage" x JOIN "Ingredient" p ON p.id = x."entityId" WHERE p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: AiUsage is recorded on one';
  END IF;
  IF EXISTS (SELECT 1 FROM "EntityLink" x JOIN "Ingredient" p ON p.id IN (x."fromEntityId", x."toEntityId") WHERE x."deletedAt" IS NULL AND p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a live EntityLink names one';
  END IF;
  IF EXISTS (SELECT 1 FROM "AiAnalysis" x JOIN "Ingredient" p ON p.id = x."entityId" WHERE x."deletedAt" IS NULL AND p."recipeId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a live AiAnalysis is recorded on one';
  END IF;
  IF EXISTS (SELECT 1 FROM "Ingredient" p WHERE p."recipeId" IS NOT NULL AND (cardinality(p.aliases) > 0 OR cardinality(p."naKinds") > 0 OR p."usuallyOnHand")) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: one carries aliases, not-applicable kinds or an on-hand flag';
  END IF;
  IF EXISTS (SELECT 1 FROM "RecipeSectionIngredient" l JOIN "Ingredient" p ON p.id = l."ingredientId" WHERE p."recipeId" IS NOT NULL AND p."deletedAt" IS NOT NULL AND l."deletedAt" IS NULL)
    OR EXISTS (SELECT 1 FROM "RecipeSectionIngredientOption" o JOIN "Ingredient" p ON p.id = o."ingredientId" WHERE p."recipeId" IS NOT NULL AND p."deletedAt" IS NOT NULL AND o."deletedAt" IS NULL) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a live recipe line or option uses a deleted one';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "RecipeSectionIngredientOption" o
    JOIN "Ingredient" p ON p.id = o."ingredientId"
    WHERE p."recipeId" IS NOT NULL AND o."deletedAt" IS NULL
    GROUP BY o."recipeSectionIngredientId", p."recipeId"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a recipe line offers the same sub-recipe as two live options';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "RecipeSectionIngredientOption" o
    JOIN "Ingredient" op ON op.id = o."ingredientId"
    JOIN "RecipeSectionIngredient" l ON l.id = o."recipeSectionIngredientId"
    JOIN "Ingredient" lp ON lp.id = l."ingredientId"
    WHERE o."deletedAt" IS NULL AND op."recipeId" IS NOT NULL AND op."recipeId" = lp."recipeId"
  ) THEN
    RAISE EXCEPTION 'Cannot remove sub-recipe stand-ins: a live option offers the same sub-recipe as its own line';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD COLUMN "subRecipeId" uuid, ALTER COLUMN "ingredientId" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD COLUMN "subRecipeId" uuid, ALTER COLUMN "ingredientId" DROP NOT NULL;--> statement-breakpoint
CREATE TEMP TABLE _ptr_ingredients ON COMMIT DROP AS
SELECT id, "recipeId" FROM "Ingredient" WHERE "recipeId" IS NOT NULL;--> statement-breakpoint
CREATE TEMP TABLE _expected_rsi ON COMMIT DROP AS
SELECT l.id, p."recipeId" AS "subRecipeId"
FROM "RecipeSectionIngredient" l JOIN _ptr_ingredients p ON p.id = l."ingredientId";--> statement-breakpoint
CREATE TEMP TABLE _expected_rsio ON COMMIT DROP AS
SELECT o.id, p."recipeId" AS "subRecipeId"
FROM "RecipeSectionIngredientOption" o JOIN _ptr_ingredients p ON p.id = o."ingredientId";--> statement-breakpoint
-- Live and deleted rows alike: a deleted line keeps its target too.
UPDATE "RecipeSectionIngredient" l
SET "subRecipeId" = p."recipeId", "ingredientId" = NULL
FROM _ptr_ingredients p
WHERE l."ingredientId" = p.id;--> statement-breakpoint
UPDATE "RecipeSectionIngredientOption" o
SET "subRecipeId" = p."recipeId", "ingredientId" = NULL
FROM _ptr_ingredients p
WHERE o."ingredientId" = p.id;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM _expected_rsi e FULL JOIN (SELECT * FROM "RecipeSectionIngredient" WHERE "subRecipeId" IS NOT NULL) l ON l.id = e.id
    WHERE l."subRecipeId" IS DISTINCT FROM e."subRecipeId" OR l."ingredientId" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Sub-recipe lines did not move onto RecipeSectionIngredient.subRecipeId as expected';
  END IF;
  IF EXISTS (
    SELECT 1 FROM _expected_rsio e FULL JOIN (SELECT * FROM "RecipeSectionIngredientOption" WHERE "subRecipeId" IS NOT NULL) o ON o.id = e.id
    WHERE o."subRecipeId" IS DISTINCT FROM e."subRecipeId" OR o."ingredientId" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Sub-recipe options did not move onto RecipeSectionIngredientOption.subRecipeId as expected';
  END IF;
  IF EXISTS (SELECT 1 FROM "RecipeSectionIngredient" l JOIN _ptr_ingredients p ON p.id = l."ingredientId")
    OR EXISTS (SELECT 1 FROM "RecipeSectionIngredientOption" o JOIN _ptr_ingredients p ON p.id = o."ingredientId") THEN
    RAISE EXCEPTION 'A recipe line or option still uses a sub-recipe stand-in';
  END IF;
END $$;--> statement-breakpoint
DELETE FROM "QualitySnapshot" WHERE kind = 'ingredient' AND "entityId" IN (SELECT id FROM _ptr_ingredients);--> statement-breakpoint
-- Soft-deleted, not removed: a document with "embeddedAt" still owes its
-- Vectorize entry a cleanup.
UPDATE "SearchDocument"
SET "deletedAt" = COALESCE("deletedAt", now() AT TIME ZONE 'UTC')
WHERE "entityKind" = 'ingredient' AND "entityId" IN (SELECT id FROM _ptr_ingredients);--> statement-breakpoint
DELETE FROM "Ingredient" WHERE "recipeId" IS NOT NULL;--> statement-breakpoint
UPDATE "Entity"
SET "deletedAt" = COALESCE("deletedAt", now() AT TIME ZONE 'UTC')
WHERE kind = 'ingredient' AND id IN (SELECT id FROM _ptr_ingredients);--> statement-breakpoint
DROP INDEX "Ingredient_name_key";--> statement-breakpoint
CREATE UNIQUE INDEX "Ingredient_name_key" ON "Ingredient" (lower("name")) WHERE "deletedAt" IS NULL;--> statement-breakpoint
ALTER TABLE "Ingredient" DROP CONSTRAINT "Ingredient_derived_transform_check";--> statement-breakpoint
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_derived_transform_check" CHECK (("derivedFromIngredientId" IS NULL AND "yieldFactor" IS NULL AND "nutritionMode" IS NULL AND "derivedPart" IS NULL) OR ("derivedFromIngredientId" IS NOT NULL AND "derivedFromIngredientId" <> "id" AND "yieldFactor" IS NOT NULL AND "yieldFactor" > 0 AND "yieldFactor" < 'Infinity'::double precision AND "nutritionMode" IN ('conserved', 'override') AND ("derivedPart" IS NULL OR "derivedPart" IN ('whole', 'zest', 'juice', 'flesh', 'peel', 'yolk', 'white', 'seed', 'leaf', 'stem', 'skin', 'bone'))));--> statement-breakpoint
DROP INDEX IF EXISTS "Ingredient_recipeId_key";--> statement-breakpoint
DROP INDEX IF EXISTS "Ingredient_recipeId_idx";--> statement-breakpoint
ALTER TABLE "Ingredient" DROP CONSTRAINT IF EXISTS "Ingredient_recipeId_Recipe_id_fk";--> statement-breakpoint
-- cubby:contract Non-graceful deploy: this release migrates all sub-recipe links to RecipeSectionIngredient.subRecipeId and RecipeSectionIngredientOption.subRecipeId and removes the last readers and writers of Ingredient.recipeId.
ALTER TABLE "Ingredient" DROP COLUMN "recipeId";--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredient_subRecipeId_idx" ON "RecipeSectionIngredient" ("subRecipeId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredientOption_subRecipeId_idx" ON "RecipeSectionIngredientOption" ("subRecipeId");--> statement-breakpoint
CREATE UNIQUE INDEX "RecipeSectionIngredientOption_line_subRecipe_key" ON "RecipeSectionIngredientOption" ("recipeSectionIngredientId","subRecipeId") WHERE "deletedAt" IS NULL AND "subRecipeId" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD CONSTRAINT "RecipeSectionIngredient_subRecipeId_Recipe_id_fk" FOREIGN KEY ("subRecipeId") REFERENCES "Recipe"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD CONSTRAINT "RecipeSectionIngredientOption_subRecipeId_Recipe_id_fk" FOREIGN KEY ("subRecipeId") REFERENCES "Recipe"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD CONSTRAINT "RecipeSectionIngredient_target_xor_check" CHECK (("ingredientId" IS NULL) <> ("subRecipeId" IS NULL));--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD CONSTRAINT "RecipeSectionIngredientOption_target_xor_check" CHECK (("ingredientId" IS NULL) <> ("subRecipeId" IS NULL));
