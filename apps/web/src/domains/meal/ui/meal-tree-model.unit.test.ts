import {
  shoppingListContribution,
  shoppingListDecisionNode,
  shoppingListItem,
  shoppingListOut,
} from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMealDetailTree,
  buildShoppingByMealTree,
} from "./meal-tree-model";

const MEL_1 = testShortcode("meal", "MEL-1");
const RCP_MAIN = testShortcode("recipe", "RCP-1");
const RCP_STOCK = testShortcode("recipe", "RCP-2");
const ING_CHICKEN = testShortcode("ingredient", "ING-1");
const ING_NOODLES = testShortcode("ingredient", "ING-2");
const MR_1 = "00000000-0000-4000-8000-000000000001";

function syntheticShopping(options?: { stockOnHand?: boolean }) {
  const stockOnHand = options?.stockOnHand ?? false;
  return shoppingListOut.parse({
    from: "2026-06-15",
    to: "2026-06-15",
    meals: [{ id: MEL_1, displayName: "Synthetic dinner", date: "2026-06-15" }],
    items: [
      shoppingListItem.parse({
        ingredientId: ING_NOODLES,
        name: "Synthetic rice noodles",
        categoryName: null,
        basisUnit: "g",
        needValue: 200,
        haveValue: 0,
        shortfall: 200,
        status: "missing",
        estimatedCost: 2.5,
        checkoutCost: 3.5,
        presentation: null,
        usuallyOnHand: false,
        covered: false,
        availabilitySource: "inventory",
        quantityIssues: [],
        membership: "buy",
        perMeal: [
          shoppingListContribution.parse({
            mealId: MEL_1,
            mealName: "Synthetic dinner",
            date: "2026-06-15",
            mealRecipeId: MR_1,
            recipeId: RCP_MAIN,
            recipeName: "Synthetic soup",
            scale: 1,
            needValue: 200,
            amount: { value: 200, unit: "g" },
            lineIndex: 0,
            via: [],
          }),
        ],
      }),
      ...(stockOnHand
        ? []
        : [
            shoppingListItem.parse({
              ingredientId: ING_CHICKEN,
              name: "Synthetic broth bones",
              categoryName: null,
              basisUnit: "g",
              needValue: 500,
              haveValue: 500,
              shortfall: 0,
              status: "ok",
              estimatedCost: null,
              checkoutCost: null,
              presentation: null,
              usuallyOnHand: false,
              covered: true,
              availabilitySource: "inventory",
              quantityIssues: [],
              membership: "covered",
              perMeal: [
                shoppingListContribution.parse({
                  mealId: MEL_1,
                  mealName: "Synthetic dinner",
                  date: "2026-06-15",
                  mealRecipeId: MR_1,
                  recipeId: RCP_MAIN,
                  recipeName: "Synthetic soup",
                  scale: 1,
                  needValue: 500,
                  amount: { value: 500, unit: "g" },
                  lineIndex: 0,
                  via: [{ recipeId: RCP_STOCK, name: "Synthetic stock" }],
                }),
              ],
            }),
          ]),
    ],
    estimatedTotal: 2.5,
    checkoutTotal: 3.5,
    pricedItems: 1,
    unexpanded: [],
    decisionNodes: [
      shoppingListDecisionNode.parse({
        mealId: MEL_1,
        mealName: "Synthetic dinner",
        date: "2026-06-15",
        mealRecipeId: MR_1,
        recipeId: RCP_MAIN,
        recipeName: "Synthetic soup",
        linePath: "line-stock",
        lineId: "line-stock",
        via: [],
        name: "Synthetic stock",
        optional: false,
        excluded: false,
        subRecipeId: RCP_STOCK,
        subRecipeMode: stockOnHand ? "on_hand" : "expand",
        activeOptionIndex: 0,
        decisionSource: stockOnHand ? "decision" : "primary",
        options: [
          {
            optionIndex: 0,
            kind: "recipe",
            targetId: RCP_STOCK,
            name: "Synthetic stock",
            modifier: "",
            amount: { value: 700, unit: "g" },
            isRecipeDefault: false,
          },
        ],
        currentDecisions: stockOnHand
          ? { "line-stock": { subRecipeMode: "on_hand" } }
          : {},
      }),
    ],
    omittedMeals: [],
  });
}

describe("meal-tree-model", () => {
  it("builds Recipe -> Sub-recipe -> Ingredient hierarchy with rolled-up counts", () => {
    const shopping = syntheticShopping();
    const [recipeRow] = buildMealDetailTree({
      mealId: MEL_1,
      recipes: [
        {
          id: MR_1,
          recipeId: RCP_MAIN,
          scale: 1,
          decisions: {},
          recipe: { id: RCP_MAIN, name: "Synthetic soup" },
        } as never,
      ],
      shopping,
    });

    expect(recipeRow?.kind).toBe("recipe");
    if (recipeRow?.kind !== "recipe") return;
    expect(recipeRow.ingredientCount).toBe(2);
    expect(recipeRow.buyCount).toBe(1);
    expect(recipeRow.subRows.map((r) => r.kind)).toEqual([
      "subrecipe",
      "ingredient",
    ]);

    const sub = recipeRow.subRows[0]!;
    expect(sub.kind).toBe("subrecipe");
    if (sub.kind !== "subrecipe") return;
    expect(sub.name).toBe("Synthetic stock");
    expect(sub.decisionNode?.linePath).toBe("line-stock");
    expect(sub.subRows).toHaveLength(1);
    expect(sub.subRows[0]?.kind).toBe("ingredient");
  });

  it("retains sub-recipe nodes marked Already made so users can toggle them back", () => {
    const shopping = syntheticShopping({ stockOnHand: true });
    const [mealRow] = buildShoppingByMealTree({
      data: shopping,
      excluded: new Set(),
      checked: new Set(),
    });

    expect(mealRow?.kind).toBe("meal");
    if (mealRow?.kind !== "meal") return;
    expect(mealRow.recipeCount).toBe(1);
    expect(mealRow.buyCount).toBe(1);
    const recipe = mealRow.subRows[0]!;
    expect(recipe.kind).toBe("recipe");
    if (recipe.kind !== "recipe") return;
    const sub = recipe.subRows.find((r) => r.kind === "subrecipe");
    expect(sub).toBeDefined();
    if (sub?.kind !== "subrecipe") return;
    expect(sub.isOnHand).toBe(true);
    expect(sub.subRows).toHaveLength(0);
  });

  it.each([true, false])(
    "attributes repeated subrecipes safely with occurrence path present: %s",
    (withPath) => {
      const fixture = syntheticShopping();
      const [stock] = fixture.decisionNodes;
      const [noodles, bones] = fixture.items;
      const shopping = shoppingListOut.parse({
        ...fixture,
        decisionNodes: [
          { ...stock, subRecipeMode: "on_hand" },
          { ...stock, lineId: "line-stock-2", linePath: "line-stock-2" },
        ],
        items: [
          noodles,
          {
            ...bones,
            haveValue: 0,
            shortfall: 500,
            status: "missing",
            estimatedCost: 4,
            checkoutCost: 6,
            covered: false,
            membership: "buy",
            perMeal: bones!.perMeal.map((line) => ({
              ...line,
              linePath: withPath ? "line-stock-2/line-bones" : undefined,
            })),
          },
        ],
      });

      const [meal] = buildShoppingByMealTree({
        data: shopping,
        excluded: new Set(),
        checked: new Set(),
      });
      const recipe = meal?.subRows[0];
      const branches = recipe?.subRows.filter(
        (row) => row.kind === "subrecipe",
      );
      const onHand = branches?.find((row) => row.isOnHand);
      const expanded = branches?.find(
        (row) => row.decisionNode?.linePath === "line-stock-2",
      );
      expect(onHand).toMatchObject({ subRows: [], usedCost: null });
      expect(expanded).toMatchObject(
        withPath ? { usedCost: 4, checkoutCost: 6 } : { usedCost: null },
      );
      const carrying = branches?.find((row) => row.subRows.length > 0);
      expect(carrying?.decisionNode?.linePath).toBe(
        withPath ? "line-stock-2" : undefined,
      );
      expect(carrying?.subRows).toMatchObject([
        { name: "Synthetic broth bones", contributionNeedValue: 500 },
      ]);
      expect(branches).toHaveLength(withPath ? 2 : 3);
      expect(recipe).toMatchObject({ usedCost: 6.5, checkoutCost: 9.5 });
    },
  );

  it("renders a synthetic recipe_default decision node as an interactive decision row with the default amount", () => {
    const shopping = shoppingListOut.parse({
      ...syntheticShopping({ stockOnHand: true }),
      decisionNodes: [
        shoppingListDecisionNode.parse({
          mealId: MEL_1,
          mealName: "Synthetic dinner",
          date: "2026-06-15",
          mealRecipeId: MR_1,
          recipeId: RCP_MAIN,
          recipeName: "Synthetic soup",
          linePath: "line-stock",
          lineId: "line-stock",
          via: [],
          name: "Store-bought stock",
          optional: false,
          excluded: false,
          subRecipeId: RCP_STOCK,
          subRecipeMode: "expand",
          activeOptionIndex: null,
          decisionSource: "recipe_default",
          options: [
            {
              optionIndex: 0,
              kind: "recipe",
              targetId: RCP_STOCK,
              name: "Synthetic stock",
              modifier: null,
              amount: { value: 450, unit: "g" },
              isRecipeDefault: false,
            },
            {
              optionIndex: null,
              kind: "ingredient",
              targetId: testShortcode("ingredient", "ING-3"),
              name: "Store-bought stock",
              modifier: null,
              amount: { value: 700, unit: "g" },
              isRecipeDefault: true,
            },
          ],
          currentDecisions: {},
        }),
      ],
    });

    const [mealRow] = buildShoppingByMealTree({
      data: shopping,
      excluded: new Set(),
      checked: new Set(),
    });
    expect(mealRow?.kind).toBe("meal");
    if (mealRow?.kind !== "meal") return;
    const recipe = mealRow.subRows[0]!;
    expect(recipe.kind).toBe("recipe");
    if (recipe.kind !== "recipe") return;
    const decision = recipe.subRows.find((r) => r.kind === "decision");
    expect(decision).toBeDefined();
    if (decision?.kind !== "decision") return;
    expect(decision.node.decisionSource).toBe("recipe_default");
    expect(decision.node.activeOptionIndex).toBeNull();
    expect(decision.amountLabel).toBe("700 g");
  });
});
