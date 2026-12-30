import { resolveProductBrandName } from "~/domains/vendor/server/repo/product-brand";
import { saveMealFoodInput } from "@cubby/schemas/meal";
import type { Page } from "@playwright/test";
import { saveMealFood } from "~/domains/meal/server/repo/food";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";
import { householdLocalDate } from "~/lib/household-date";
import { getFixtureDb, fixtureUserId, createFixtureGraph } from "./core";

/**
 * An ingredient priced by one linked product: $2.50 per 1 cup (saved Price)
 * and 1 cup = 166.5 g. Recipe cost assertions depend on these exact values
 * (2 cups → $5.00, and 333 g through the cup → g conversion).
 */
export async function seedCostedIngredientPrerequisite(
  page: Page,
  name: string,
) {
  return createFixtureGraph(page, async (create, db) => {
    const ingredient = await create("ingredient", { name });
    const brandId = await resolveProductBrandName(db, "E2E fixture");
    const product = await create("product", {
      brandId,
      name: `${name} Brand Product`,
      ingredientId: ingredient.id,
      unitMappings: [
        {
          a: { value: 1, unit: "cup" },
          b: { value: 166.5, unit: "grams" },
          source: "E2E fixture",
        },
      ],
    });
    await create("price", {
      productId: product.id,
      vendorId: null,
      seenOn: householdLocalDate(),
      price: 2.5,
      amount: { value: 1, unit: "cup" },
      estimated: false,
      sourceUrl: null,
    });
    return { ingredient, product };
  });
}

export async function seedMealNutritionPrerequisite(page: Page, name: string) {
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
  const db = getFixtureDb();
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
