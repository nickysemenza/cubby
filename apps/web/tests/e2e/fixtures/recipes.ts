import type { Page } from "@playwright/test";
import { openFixtureDb, fixtureUserId, createFixtureGraph } from "./core";

/**
 * An ingredient priced by one linked product: 1 cup = $2.50 and 100 g = $1.50.
 * Recipe cost assertions depend on these exact mappings (2 cups → $5.00, and
 * 333 g through the chained cup → g conversion).
 */
export async function seedCostedIngredientPrerequisite(
  page: Page,
  name: string,
) {
  return createFixtureGraph(page, async (create, db) => {
    const { resolveProductBrandName } =
      await import("~/domains/vendor/server/repo/product-brand");
    const ingredient = await create("ingredient", { name });
    const brandId = await resolveProductBrandName(db, "E2E fixture");
    const product = await create("product", {
      brandId,
      name: `${name} Brand Product`,
      ingredientId: ingredient.id,
      unitMappings: [
        {
          a: { value: 1, unit: "cup" },
          b: { value: 2.5, unit: "dollar" },
          source: "E2E fixture",
        },
        {
          a: { value: 100, unit: "grams" },
          b: { value: 1.5, unit: "dollar" },
          source: "E2E fixture",
        },
      ],
    });
    return { ingredient, product };
  });
}

export async function seedMealNutritionPrerequisite(page: Page, name: string) {
  const [
    { resolveProductBrandName },
    { householdLocalDate },
    { saveMealFoodInput },
    { saveMealFood },
    { requireActor },
    { createTestRequestContext },
  ] = await Promise.all([
    import("~/domains/vendor/server/repo/product-brand"),
    import("~/lib/household-date"),
    import("@cubby/schemas/meal"),
    import("~/domains/meal/server/repo/food"),
    import("~/server/http/request-context"),
    import("~/server/testing/request-context"),
  ]);
  const { member, guest, ingredient, product, today, meal } =
    await createFixtureGraph(page, async (create, db) => {
      const member = await create("ledgerParty", {
        name: `${name} member`,
        kind: "member",
      });
      const guest = await create("ledgerParty", {
        name: `${name} guest`,
        kind: "guest",
      });
      const ingredient = await create("ingredient", {
        name: `${name} snack ingredient`,
      });
      const brandId = await resolveProductBrandName(db, "E2E fixture");
      const product = await create("product", {
        brandId,
        name: `${name} snack`,
        ingredientId: ingredient.id,
        labelNutrition: {
          servingGrams: 30,
          nutrients: { kcal: 120, protein: 3, carbs: 20, fat: 4 },
          source: "E2E package label",
        },
      });
      const today = householdLocalDate();
      const meal = await create("meal", {
        date: today,
        name: `${name} meal`,
        mealType: "snack",
        mealKind: "other",
        recipes: [],
      });
      return { member, guest, ingredient, product, today, meal };
    });
  const db = await openFixtureDb();
  const context = requireActor(
    createTestRequestContext(db, {
      auth: { userId: await fixtureUserId(page) },
    }),
  );
  await saveMealFood(
    db,
    saveMealFoodInput.parse({
      mealId: meal.id,
      ledgerPartyId: guest.id,
      sourceKind: "manual",
      name: `${name} manual snack`,
      nutrients: { kcal: 250, protein: 20, carbs: 0 },
    }),
    context.actorContext,
  );
  return {
    member,
    guest,
    product,
    ingredient,
    meal,
    today,
    manualFoodName: `${name} manual snack`,
  };
}
