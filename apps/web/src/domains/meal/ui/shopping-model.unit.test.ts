import { needRowLabel } from "@cubby/schemas/availability";
import type {
  ShoppingListContribution,
  ShoppingListDecisionNode,
  ShoppingListItem,
} from "@cubby/schemas/meal";
import {
  shoppingListContribution,
  shoppingListDecisionNode,
  shoppingListItem,
} from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  inStockOrder,
  shoppingMembership,
  shoppingPurchaseCostInputs,
} from "~/lib/meal-shopping-rules";
import { computeDualCost } from "~/lib/quantity-presentation";

import { mealAllocationStart } from "../meal-search";
import { shortText } from "./meal-format";
import {
  activeDecisionNodeOption,
  buildDecisionUpdateForExcluded,
  buildDecisionUpdateForOption,
  buildDecisionUpdateForSubRecipeOnHand,
  isAssumedTapWater,
  isDecisionNodeOptionActive,
  mealShoppingItems,
  shoppingItemKey,
  type ShoppingRow,
  siblingSubRecipeLinePaths,
} from "./shopping-model";

type ContributionOverrides = Partial<
  Omit<ShoppingListContribution, "mealId" | "recipeId">
> & { mealId?: string; recipeId?: string };

type ItemOverrides = Partial<
  Omit<ShoppingListItem, "ingredientId" | "perMeal">
> & { ingredientId?: string | null; perMeal?: ShoppingListContribution[] };

let nextLine = 0;
const contribution = (
  over: ContributionOverrides = {},
): ShoppingListContribution => {
  const { mealId, recipeId, ...rest } = over;
  const input: z.input<typeof shoppingListContribution> = {
    mealId: testShortcode("meal", "MEL-1"),
    mealName: "Dinner",
    date: "2026-06-15",
    mealRecipeId: "00000000-0000-4000-8000-000000000001",
    recipeId: testShortcode("recipe", "RCP-1"),
    recipeName: "Pancakes",
    scale: 1,
    needValue: 100,
    amount: { value: 100, unit: "g" },
    lineIndex: nextLine++,
    via: [],
    ...rest,
  };
  if (mealId !== undefined) input.mealId = testShortcode("meal", mealId);
  if (recipeId !== undefined)
    input.recipeId = testShortcode("recipe", recipeId);
  return shoppingListContribution.parse(input);
};

const item = (over: ItemOverrides = {}): ShoppingListItem => {
  const { ingredientId, ...rest } = over;
  const input: z.input<typeof shoppingListItem> = {
    ingredientId: testShortcode("ingredient", "ING-1"),
    name: "flour",
    categoryName: null,
    basisUnit: "g",
    needValue: 100,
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
    membership: "buy",
    perMeal: [contribution()],
    ...rest,
  };
  if (ingredientId !== undefined) {
    input.ingredientId =
      ingredientId === null ? null : testShortcode("ingredient", ingredientId);
  }
  return shoppingListItem.parse(input);
};

const rowOf = (entry: ShoppingListItem): ShoppingRow => ({
  key: shoppingItemKey(entry),
  item: entry,
  need: entry.needValue,
  shortfall: entry.shortfall,
  status: entry.status,
  isChecked: false,
});

describe("stock by meal", () => {
  const exact = (value: number) => ({ least: value, most: value });
  const turn = (opening: number, demand: number) => {
    const used = Math.min(opening, demand);
    return contribution({
      needValue: demand,
      allocation: {
        demand: exact(demand),
        opening: exact(opening),
        used: exact(used),
        left: exact(opening - used),
        unmet: exact(demand - used),
      },
    });
  };
  const flour = (over: ItemOverrides = {}) =>
    item({
      needValue: 400,
      haveValue: 300,
      shortfall: 100,
      status: "short",
      covered: false,
      stock: [
        {
          productId: testShortcode("product", "PRD-1"),
          name: "Synthetic flour",
          quantities: {
            onHand: 350,
            reserved: exact(50),
            opening: exact(300),
            used: exact(300),
            left: exact(0),
          },
          incomparable: [],
        },
      ],
      perMeal: [turn(300, 200), turn(100, 200)],
      ...over,
    });

  it("keeps earlier meals' stock draws when scoping to one meal", () => {
    const first = testShortcode("meal", "first");
    const last = testShortcode("meal", "last");
    const shared = flour({
      perMeal: [
        { ...turn(300, 200), mealId: first },
        { ...turn(100, 200), mealId: last },
      ],
    });
    expect(mealShoppingItems([shared], first)[0]).toMatchObject({
      haveValue: 300,
      needValue: 200,
      shortfall: 0,
      membership: "covered",
    });
    expect(mealShoppingItems([shared], last)[0]).toMatchObject({
      haveValue: 100,
      needValue: 200,
      shortfall: 100,
      membership: "buy",
    });
  });

  it("serves meals by day, then slot, then the order they were read in", () => {
    const meal = (
      id: string,
      date: string,
      mealType: "breakfast" | "dinner" | null,
    ) => ({ id, date, mealType });
    const read = [
      meal("late", "2026-06-16", "breakfast"),
      meal("unslotted", "2026-06-15", null),
      meal("dinner-a", "2026-06-15", "dinner"),
      meal("breakfast", "2026-06-15", "breakfast"),
      meal("dinner-b", "2026-06-15", "dinner"),
    ];
    expect(inStockOrder(read).map((m) => m.id)).toEqual([
      "breakfast",
      "dinner-a",
      "dinner-b",
      "unslotted",
      "late",
    ]);
  });
});

describe("ranged and separate rows", () => {
  const pack = {
    family: "weight" as const,
    primary: {
      unit: "g",
      perBasis: 1,
      system: "metric" as const,
      family: "weight" as const,
    },
    secondary: null,
    equivalents: [],
    package: {
      size: { value: 200, unit: "g" },
      basisPerPackage: 200,
      noun: null,
      productId: null,
      packagePrice: 2,
      otherSizes: [],
    },
  };

  it("shows both ends of a shortfall and keeps an optional pack out of the cost", () => {
    const entry = item({
      name: "tomatoes",
      needValue: 100,
      needUpperValue: 200,
      haveValue: 120,
      shortfall: 0,
      shortfallUpper: 80,
      estimatedCost: 0.8,
      checkoutCost: 2,
      presentation: pack,
    });
    expect(shortText(rowOf(entry))).toBe("0–80 g short · optional 1 × 200 g");
    expect(shoppingPurchaseCostInputs([entry])).toEqual([]);
  });

  it("says buy when the low end is short too", () => {
    const entry = item({
      needUpperValue: 200,
      haveValue: 40,
      shortfall: 60,
      shortfallUpper: 160,
      status: "short",
      presentation: pack,
    });
    expect(shortText(rowOf(entry))).toBe("60–160 g short · buy 1 × 200 g");
    expect(shoppingPurchaseCostInputs([entry])[0]?.shortfall).toBe(160);
  });

  it("keys an exact product apart from the flexible row", () => {
    const productId = testShortcode("product", "PRD-1");
    const chosen = item({
      key: `flour|${productId}`,
      product: { id: productId, name: "Brand A" },
    });
    expect(shoppingItemKey(chosen)).toBe(`flour|${productId}`);
    expect(needRowLabel(chosen)).toBe("flour · Brand A");
  });
});

const decisionNode = (
  over: Partial<z.input<typeof shoppingListDecisionNode>> = {},
): ShoppingListDecisionNode =>
  shoppingListDecisionNode.parse({
    mealId: testShortcode("meal", "MEL-1"),
    mealName: "Dinner",
    date: "2026-06-15",
    mealRecipeId: "00000000-0000-4000-8000-000000000001",
    recipeId: testShortcode("recipe", "RCP-1"),
    recipeName: "Butter Chicken",
    linePath: "line-1",
    lineId: "line-1",
    via: [],
    name: "GARAM MASALA",
    optional: false,
    excluded: false,
    subRecipeId: testShortcode("recipe", "RCP-9"),
    subRecipeMode: "expand",
    activeOptionIndex: 0,
    decisionSource: "primary",
    options: [
      {
        optionIndex: 0,
        kind: "recipe",
        targetId: testShortcode("recipe", "RCP-9"),
        name: "GARAM MASALA",
        amount: { value: 1, unit: "tbsp" },
        modifier: null,
        isRecipeDefault: false,
      },
      {
        optionIndex: 1,
        kind: "ingredient",
        targetId: testShortcode("ingredient", "ING-9"),
        name: "garam masala",
        amount: { value: 1, unit: "tbsp" },
        modifier: null,
        isRecipeDefault: false,
      },
    ],
    currentDecisions: {},
    ...over,
  });

describe("shopping decision helpers", () => {
  it("applies option and on_hand toggles across sibling sub-recipe uses by default or single line", () => {
    const n1 = decisionNode({ linePath: "marinade/gm", lineId: "gm" });
    const n2 = decisionNode({ linePath: "sauce/gm", lineId: "gm" });
    const siblings = siblingSubRecipeLinePaths([n1, n2], n1);
    expect(siblings).toEqual(["marinade/gm", "sauce/gm"]);

    expect(buildDecisionUpdateForOption(n1, 1, siblings, "all")).toEqual({
      "marinade/gm": { optionIndex: 1 },
      "sauce/gm": { optionIndex: 1 },
    });
    expect(buildDecisionUpdateForOption(n1, 1, siblings, "single")).toEqual({
      "marinade/gm": { optionIndex: 1 },
    });

    const onHand = buildDecisionUpdateForSubRecipeOnHand(
      n1,
      true,
      siblings,
      "all",
    );
    expect(onHand).toEqual({
      "marinade/gm": { subRecipeMode: "on_hand" },
      "sauce/gm": { subRecipeMode: "on_hand" },
    });

    const expanded = buildDecisionUpdateForSubRecipeOnHand(
      { ...n1, currentDecisions: onHand },
      false,
      siblings,
      "all",
    );
    expect(expanded).toEqual({});

    expect(buildDecisionUpdateForExcluded(n1, true)).toEqual({
      "marinade/gm": { excluded: true },
    });
  });

  it("handles authored and synthetic recipe_default options and preserves homemade across on_hand toggles", () => {
    const syntheticNode = decisionNode({
      linePath: "line-blend",
      lineId: "line-blend",
      name: "jarred blend",
      activeOptionIndex: null,
      decisionSource: "recipe_default",
      options: [
        {
          optionIndex: 0,
          kind: "recipe",
          targetId: testShortcode("recipe", "RCP-9"),
          name: "Homemade Blend",
          amount: { value: 50, unit: "g" },
          modifier: null,
          isRecipeDefault: false,
        },
        {
          optionIndex: null,
          kind: "ingredient",
          targetId: testShortcode("ingredient", "ING-9"),
          name: "jarred blend",
          amount: { value: 50, unit: "g" },
          modifier: null,
          isRecipeDefault: true,
        },
      ],
    });

    // Active option detection recognizes the synthetic recipe_default option.
    expect(
      isDecisionNodeOptionActive(syntheticNode, syntheticNode.options[0]!),
    ).toBe(false);
    expect(
      isDecisionNodeOptionActive(syntheticNode, syntheticNode.options[1]!),
    ).toBe(true);
    expect(activeDecisionNodeOption(syntheticNode)?.targetId).toBe(
      testShortcode("ingredient", "ING-9"),
    );

    // Selecting homemade (optionIndex 0) persists explicit `optionIndex: 0` to override recipe_default.
    const toHomemade = buildDecisionUpdateForOption(
      syntheticNode,
      0,
      ["line-blend"],
      "all",
    );
    expect(toHomemade).toEqual({ "line-blend": { optionIndex: 0 } });

    // Selecting the synthetic recipe_default chip clears explicit optionIndex so Layer 2 takes over.
    const backToDefault = buildDecisionUpdateForOption(
      {
        ...syntheticNode,
        activeOptionIndex: 0,
        decisionSource: "decision",
        currentDecisions: toHomemade,
      },
      null,
      ["line-blend"],
      "all",
    );
    expect(backToDefault).toEqual({});

    // Toggling "Already made" ON and then OFF preserves `optionIndex: 0` instead of reverting to store-bought.
    const homemadeNode: ShoppingListDecisionNode = {
      ...syntheticNode,
      activeOptionIndex: 0,
      decisionSource: "decision",
      currentDecisions: toHomemade,
    };
    const markedOnHand = buildDecisionUpdateForSubRecipeOnHand(
      homemadeNode,
      true,
      ["line-blend"],
      "all",
    );
    expect(markedOnHand).toEqual({
      "line-blend": { optionIndex: 0, subRecipeMode: "on_hand" },
    });

    const unmarkedOnHand = buildDecisionUpdateForSubRecipeOnHand(
      {
        ...homemadeNode,
        subRecipeMode: "on_hand",
        currentDecisions: markedOnHand,
      },
      false,
      ["line-blend"],
      "all",
    );
    expect(unmarkedOnHand).toEqual({
      "line-blend": { optionIndex: 0 },
    });
  });
});

describe("isAssumedTapWater", () => {
  it("treats tap water as assumed on hand while keeping solid ice on the buy list", () => {
    const waterRow = rowOf(
      item({
        ingredientId: "ING-WTR1",
        name: "water",
        haveValue: null,
        shortfall: 2000,
        status: "missing",
        covered: false,
        availabilitySource: null,
        membership: "buy",
      }),
    );
    const iceRow = rowOf(
      item({
        ingredientId: "ING-ICE1",
        name: "ice",
        haveValue: null,
        shortfall: 3000,
        status: "missing",
        covered: false,
        availabilitySource: null,
        membership: "buy",
      }),
    );
    expect(isAssumedTapWater(waterRow)).toBe(true);
    expect(isAssumedTapWater(iceRow)).toBe(false);
  });
});

describe("shopping membership and totals", () => {
  it("keeps solid ice, tracked water shortfalls and product pins on the buy list", () => {
    const product = {
      id: testShortcode("product", "PRD-1"),
      name: "Bottled water",
    };
    const unstocked = {
      haveValue: null,
      status: "missing",
      covered: false,
      availabilitySource: null,
      shortfall: 100,
      estimatedCost: 1,
      checkoutCost: 2,
    } as const;
    const needs = [
      item({ ...unstocked, key: "tap", name: " Ice water " }),
      item({ ...unstocked, key: "ice", name: "ice cubes" }),
      item({ ...unstocked, key: "tracked", name: "water", haveValue: 0 }),
      item({
        ...unstocked,
        key: "pinned",
        name: "water",
        product,
        usuallyOnHand: true,
        covered: true,
        availabilitySource: "assumed",
      }),
      item({ key: "covered-pin", name: "water", product, usuallyOnHand: true }),
      item({
        key: "optional",
        name: "flour",
        needUpperValue: 600,
        shortfallUpper: 100,
        estimatedCost: 5,
        checkoutCost: 10,
      }),
    ];
    const items = needs.map((need) => ({
      ...need,
      membership: shoppingMembership(need),
    }));
    expect(items.map((entry) => [entry.key, entry.membership])).toEqual([
      ["tap", "usuallyOnHand"],
      ["ice", "buy"],
      ["tracked", "buy"],
      ["pinned", "buy"],
      ["covered-pin", "covered"],
      ["optional", "buy"],
    ]);

    const serverInputs = shoppingPurchaseCostInputs(items);
    expect(computeDualCost(serverInputs)).toMatchObject({
      usedTotal: 3,
      checkoutTotal: 6,
      pricedCount: 3,
      totalCount: 3,
    });
  });

  it("counts a range with unresolved quantities as unpriced instead of optional", () => {
    const need = item({
      needValue: null,
      shortfallUpper: 100,
      quantityIssues: ["missingAmount"],
    });
    const items = [{ ...need, membership: shoppingMembership(need) }];
    expect(computeDualCost(shoppingPurchaseCostInputs(items))).toMatchObject({
      pricedCount: 0,
      totalCount: 1,
    });
  });
});

it("allocates today's stock to future plans across Sunday, excluding earlier days", () => {
  expect(mealAllocationStart("2026-03-11", "2026-03-10")).toBe("2026-03-10");
  expect(mealAllocationStart("2026-03-15", "2026-03-10")).toBe("2026-03-10");
  expect(mealAllocationStart("2026-03-07", "2026-03-10")).toBe("2026-03-01");
});
