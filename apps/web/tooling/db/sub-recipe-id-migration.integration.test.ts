import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import { expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const predecessor = "20261215013055_health_sync_run";
const migration = "20261215030046_sub_recipe_id_columns";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const recipes = { parent: id(101), sauce: id(102), retiredGlaze: id(103) };
const ingredients = {
  flour: id(201),
  /** Stand-ins: `sauceOld` is an earlier, soft-deleted one for the same recipe. */
  sauce: id(202),
  sauceOld: id(203),
  retiredGlaze: id(204),
};
const section = id(301);
const lines = {
  flour: id(401),
  sauce: id(402),
  retiredGlaze: id(403),
  deletedSauceOld: id(404),
};
const options = {
  flourAlternative: id(501),
  sauceAlternative: id(502),
  deletedSauceOld: id(503),
};
const meal = { meal: id(601), mealRecipe: id(602), eater: id(603) };
const product = id(701);

const sauceCode = "ING-SAUCE";
const decisions = {
  // `<parentLineId>/<childLineId>` with a position in the line's options.
  [`${lines.sauce}/${lines.flour}`]: { optionIndex: 2 },
  [lines.flour]: { optionIndex: 1 },
};

/** Sub-recipes in the retired shape: reached through stand-in Ingredients. */
async function seed(client: Client) {
  await client.query(
    `INSERT INTO "Entity" (id, kind, shortcode, "deletedAt") VALUES
      ('${recipes.parent}', 'recipe', 'RCP-PARENT', NULL),
      ('${recipes.sauce}', 'recipe', 'RCP-SAUCE', NULL),
      ('${recipes.retiredGlaze}', 'recipe', 'RCP-GLAZE', '2026-01-02'),
      ('${ingredients.flour}', 'ingredient', 'ING-FLOUR', NULL),
      ('${ingredients.sauce}', 'ingredient', '${sauceCode}', NULL),
      ('${ingredients.sauceOld}', 'ingredient', 'ING-SAUCEOLD', '2026-01-03'),
      ('${ingredients.retiredGlaze}', 'ingredient', 'ING-GLAZE', NULL),
      ('${meal.meal}', 'meal', 'MEL-SYNTH', NULL),
      ('${meal.eater}', 'ledgerParty', 'LPY-SYNTH', NULL),
      ('${product}', 'product', 'PRD-SYNTH', NULL);
    INSERT INTO "Recipe" (id, shortcode, name, "deletedAt") VALUES
      ('${recipes.parent}', 'RCP-PARENT', 'Synthetic supper', NULL),
      ('${recipes.sauce}', 'RCP-SAUCE', 'Synthetic sauce', NULL),
      ('${recipes.retiredGlaze}', 'RCP-GLAZE', 'Synthetic glaze', '2026-01-02');
    INSERT INTO "Ingredient" (id, shortcode, name, "recipeId", "deletedAt") VALUES
      ('${ingredients.flour}', 'ING-FLOUR', 'synthetic flour', NULL, NULL),
      ('${ingredients.sauce}', '${sauceCode}', 'Recipe: Synthetic sauce', '${recipes.sauce}', NULL),
      ('${ingredients.sauceOld}', 'ING-SAUCEOLD', 'Recipe: Synthetic sauce', '${recipes.sauce}', '2026-01-03'),
      ('${ingredients.retiredGlaze}', 'ING-GLAZE', 'Recipe: Synthetic glaze', '${recipes.retiredGlaze}', NULL);
    INSERT INTO "RecipeSection" (id, "recipeId") VALUES ('${section}', '${recipes.parent}');
    INSERT INTO "RecipeSectionIngredient"
      (id, "recipeSectionId", "ingredientId", "rawLine", "sortOrder", "deletedAt") VALUES
      ('${lines.flour}', '${section}', '${ingredients.flour}', '1 cup synthetic flour', 0, NULL),
      ('${lines.sauce}', '${section}', '${ingredients.sauce}', '2 tbsp synthetic sauce', 1, NULL),
      ('${lines.retiredGlaze}', '${section}', '${ingredients.retiredGlaze}', '1 tsp synthetic glaze', 2, NULL),
      ('${lines.deletedSauceOld}', '${section}', '${ingredients.sauceOld}', 'old sauce line', 3, '2026-01-04');
    INSERT INTO "RecipeSectionIngredientOption"
      (id, "recipeSectionIngredientId", "ingredientId", "sortOrder", modifier, "deletedAt") VALUES
      ('${options.sauceAlternative}', '${lines.flour}', '${ingredients.sauce}', 0, 'warmed', NULL),
      ('${options.flourAlternative}', '${lines.sauce}', '${ingredients.flour}', 0, NULL, NULL),
      ('${options.deletedSauceOld}', '${lines.flour}', '${ingredients.sauceOld}', 1, NULL, '2026-01-04');
    INSERT INTO "LedgerParty" (id, shortcode, kind, name) VALUES
      ('${meal.eater}', 'LPY-SYNTH', 'member', 'Synthetic member');
    INSERT INTO "Product" (id, shortcode, name) VALUES
      ('${product}', 'PRD-SYNTH', 'Synthetic product');
    INSERT INTO "Meal" (id, shortcode, date) VALUES ('${meal.meal}', 'MEL-SYNTH', '2026-01-05');
    INSERT INTO "QualitySnapshot" ("entityId", kind, "rulesVersion", checks) VALUES
      ('${ingredients.flour}', 'ingredient', 1, '[]'),
      ('${ingredients.sauce}', 'ingredient', 1, '[]');
    INSERT INTO "SearchDocument"
      ("entityId", "entityKind", title, body, "normalizedText", "searchVector", "sourceHash", "embeddedAt", "deletedAt") VALUES
      ('${ingredients.flour}', 'ingredient', 'synthetic flour', '', '', '', 'a', '2026-01-06', NULL),
      ('${ingredients.sauce}', 'ingredient', 'Recipe: Synthetic sauce', '', '', '', 'b', '2026-01-06', NULL),
      ('${ingredients.sauceOld}', 'ingredient', 'Recipe: Synthetic sauce', '', '', '', 'c', '2026-01-06', '2026-01-03');`,
  );
  await client.query(
    `INSERT INTO "MealRecipe" (id, "mealId", "recipeId", decisions) VALUES ($1, $2, $3, $4)`,
    [
      meal.mealRecipe,
      meal.meal,
      recipes.parent,
      JSON.stringify({ ...decisions }),
    ],
  );
}

const withPredecessor = (
  run: (client: Client, advance: () => Promise<void>) => Promise<void>,
) =>
  withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { through: predecessor });
    await seed(client);
    await run(client, () => migrateDatabase(db, { through: migration }));
  });

/** Every column of a table but the ones the migration rewrites, by row ID. */
const rowsWithout = async (
  client: Client,
  table: string,
  dropped: readonly string[],
) =>
  (
    await client.query<{ row: Record<string, unknown> }>(
      `SELECT to_jsonb(t) - $1::text[] AS row FROM "${table}" t ORDER BY t.id`,
      [dropped],
    )
  ).rows.map(({ row }) => row);

const targets = async (client: Client, table: string) =>
  Object.fromEntries(
    (
      await client.query<{
        id: string;
        ingredientId: string | null;
        subRecipeId: string | null;
      }>(`SELECT id, "ingredientId", "subRecipeId" FROM "${table}"`)
    ).rows.map((row) => [row.id, [row.ingredientId, row.subRecipeId]]),
  );

it("moves every line and option onto subRecipeId and removes the stand-in ingredients", async () => {
  await withPredecessor(async (client, advance) => {
    const moved = ["ingredientId", "subRecipeId"];
    const before = {
      lines: await rowsWithout(client, "RecipeSectionIngredient", moved),
      options: await rowsWithout(
        client,
        "RecipeSectionIngredientOption",
        moved,
      ),
      mealRecipes: await rowsWithout(client, "MealRecipe", []),
    };

    await advance();

    expect({
      lines: await rowsWithout(client, "RecipeSectionIngredient", moved),
      options: await rowsWithout(
        client,
        "RecipeSectionIngredientOption",
        moved,
      ),
      mealRecipes: await rowsWithout(client, "MealRecipe", []),
    }).toEqual(before);
    expect(before.mealRecipes[0]?.decisions).toEqual(decisions);
    expect(await targets(client, "RecipeSectionIngredient")).toEqual({
      [lines.flour]: [ingredients.flour, null],
      [lines.sauce]: [null, recipes.sauce],
      [lines.retiredGlaze]: [null, recipes.retiredGlaze],
      [lines.deletedSauceOld]: [null, recipes.sauce],
    });
    expect(await targets(client, "RecipeSectionIngredientOption")).toEqual({
      [options.sauceAlternative]: [null, recipes.sauce],
      [options.flourAlternative]: [ingredients.flour, null],
      [options.deletedSauceOld]: [null, recipes.sauce],
    });

    const { rows: remaining } = await client.query(
      `SELECT id FROM "Ingredient"`,
    );
    expect(remaining).toEqual([{ id: ingredients.flour }]);
    const { rows: identities } = await client.query(
      `SELECT shortcode, "deletedAt" IS NOT NULL AS deleted,
        "deletedAt" = '2026-01-03' AS kept
      FROM "Entity" WHERE kind = 'ingredient' ORDER BY shortcode`,
    );
    expect(identities).toEqual([
      { shortcode: "ING-FLOUR", deleted: false, kept: null },
      { shortcode: "ING-GLAZE", deleted: true, kept: false },
      { shortcode: sauceCode, deleted: true, kept: false },
      { shortcode: "ING-SAUCEOLD", deleted: true, kept: true },
    ]);
    const { rows: documents } = await client.query(
      `SELECT "entityId", "deletedAt" IS NOT NULL AS deleted,
        "embeddedAt" = '2026-01-06' AS embedded
      FROM "SearchDocument" ORDER BY "entityId"`,
    );
    expect(documents).toEqual([
      { entityId: ingredients.flour, deleted: false, embedded: true },
      { entityId: ingredients.sauce, deleted: true, embedded: true },
      { entityId: ingredients.sauceOld, deleted: true, embedded: true },
    ]);
    const { rows: snapshots } = await client.query(
      `SELECT "entityId" FROM "QualitySnapshot"`,
    );
    expect(snapshots).toEqual([{ entityId: ingredients.flour }]);

    // The parent owes a recompute: its lines' writes were captured.
    const { rows: captured } = await client.query(
      `SELECT DISTINCT "table" FROM "DerivedWrite"
      WHERE op = 'update' AND columns @> ARRAY['subRecipeId'] ORDER BY 1`,
    );
    expect(captured).toEqual([
      { table: "RecipeSectionIngredient" },
      { table: "RecipeSectionIngredientOption" },
    ]);
  });
});

it("leaves one target per row, a name key over every live ingredient and no recipeId", async () => {
  await withPredecessor(async (client, advance) => {
    await advance();

    const { rows: columns } = await client.query(
      `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'Ingredient' AND column_name = 'recipeId'`,
    );
    expect(columns).toEqual([]);
    const { rows: schema } = await client.query<{ definition: string }>(
      `SELECT pg_get_indexdef('"Ingredient_name_key"'::regclass) AS definition
      UNION ALL
      SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conname = 'Ingredient_derived_transform_check'`,
    );
    expect(schema).toHaveLength(2);
    expect(schema[0]?.definition).toContain('WHERE ("deletedAt" IS NULL)');
    expect(schema[1]?.definition).toContain("derivedFromIngredientId");
    expect(schema[1]?.definition).not.toContain("recipeId");

    const refuses = (statement: string, constraint: string) =>
      expect(client.query(statement)).rejects.toMatchObject({ constraint });
    for (const [table, row] of [
      ["RecipeSectionIngredient", lines.flour],
      ["RecipeSectionIngredientOption", options.flourAlternative],
    ] as const) {
      await refuses(
        `UPDATE "${table}" SET "subRecipeId" = '${recipes.sauce}' WHERE id = '${row}'`,
        `${table}_target_xor_check`,
      );
      await refuses(
        `UPDATE "${table}" SET "ingredientId" = NULL WHERE id = '${row}'`,
        `${table}_target_xor_check`,
      );
      await refuses(
        `UPDATE "${table}" SET "ingredientId" = NULL, "subRecipeId" = '${id(999)}' WHERE id = '${row}'`,
        `${table}_subRecipeId_Recipe_id_fk`,
      );
    }
    await refuses(
      `INSERT INTO "RecipeSectionIngredientOption" ("recipeSectionIngredientId", "subRecipeId")
      VALUES ('${lines.flour}', '${recipes.sauce}')`,
      "RecipeSectionIngredientOption_line_subRecipe_key",
    );
    await client.query(
      `INSERT INTO "Entity" (id, kind, shortcode) VALUES ('${id(299)}', 'ingredient', 'ING-TWIN')`,
    );
    await refuses(
      `INSERT INTO "Ingredient" (id, shortcode, name) VALUES ('${id(299)}', 'ING-TWIN', 'Synthetic FLOUR')`,
      "Ingredient_name_key",
    );
  });
});

it.each([
  {
    blocker: "a direct food entry",
    setup: `INSERT INTO "MealFoodEntry"
      ("mealId", "ledgerPartyId", "sourceKind", "ingredientId", "amountValue", "amountUnit", "deletedAt")
      VALUES ('${meal.meal}', '${meal.eater}', 'ingredient', '${ingredients.sauce}', 1, 'cup', '2026-01-07')`,
    refusal: "a MealFoodEntry uses one as its ingredient",
  },
  {
    blocker: "a linked product",
    setup: `UPDATE "Product" SET "ingredientId" = '${ingredients.sauce}' WHERE id = '${product}'`,
    refusal: "a Product is linked to one",
  },
  {
    blocker: "a decision that substitutes a stand-in",
    setup: `UPDATE "MealRecipe" SET decisions = decisions || jsonb_build_object(
      '${lines.flour}', jsonb_build_object('substituteIngredientId', '${sauceCode.toLowerCase()}'))
      WHERE id = '${meal.mealRecipe}'`,
    refusal: "a MealRecipe decision substitutes one",
  },
  {
    blocker: "an alias",
    setup: `UPDATE "Ingredient" SET aliases = ARRAY['synthetic gravy'] WHERE id = '${ingredients.sauce}'`,
    refusal: "one carries aliases, not-applicable kinds or an on-hand flag",
  },
  {
    blocker: "a live line on a deleted stand-in",
    setup: `UPDATE "RecipeSectionIngredient" SET "deletedAt" = NULL WHERE id = '${lines.deletedSauceOld}'`,
    refusal: "a live recipe line or option uses a deleted one",
  },
  {
    blocker: "an option that repeats its own line",
    setup: `INSERT INTO "RecipeSectionIngredientOption" ("recipeSectionIngredientId", "ingredientId", "sortOrder")
      VALUES ('${lines.sauce}', '${ingredients.sauce}', 1)`,
    refusal: "a live option offers the same sub-recipe as its own line",
  },
])("refuses $blocker and changes nothing", async ({ setup, refusal }) => {
  await withPredecessor(async (client, advance) => {
    await client.query(setup);
    const state = async () => ({
      ingredients: await rowsWithout(client, "Ingredient", []),
      lines: await rowsWithout(client, "RecipeSectionIngredient", []),
      options: await rowsWithout(client, "RecipeSectionIngredientOption", []),
    });
    const before = await state();

    await expect(advance()).rejects.toMatchObject({
      cause: { message: `Cannot remove sub-recipe stand-ins: ${refusal}` },
    });

    expect(await state()).toEqual(before);
  });
});
