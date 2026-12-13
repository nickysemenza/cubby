CREATE OR REPLACE TRIGGER "MealRecipePortion_derived_capture_insert" AFTER INSERT ON "MealRecipePortion" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","mealRecipeId"}', '{}', '{"mealId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "MealRecipePortion_derived_capture_update" AFTER UPDATE ON "MealRecipePortion" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","mealRecipeId"}', '{}', '{"mealId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "MealRecipePortion_derived_capture_delete" AFTER DELETE ON "MealRecipePortion" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","mealRecipeId"}', '{}', '{"mealId"}');
--> statement-breakpoint
INSERT INTO "DerivedWrite" ("table", op) VALUES ('sweep:meal.dataQuality', 'sweep');
