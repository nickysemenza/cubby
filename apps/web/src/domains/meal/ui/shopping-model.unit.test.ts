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
  shoppingListOut,
} from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  hasAllocatedPantryStock,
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
  buildShoppingColumns,
  buildShoppingRows,
  findSubRecipeDecisionNodesForContribution,
  groupShoppingDecisionNodes,
  hasShortfallAction,
  isAssumedTapWater,
  isDecisionNodeOptionActive,
  isPartlyStocked,
  partitionShoppingRows,
  rowStockUse,
  shoppingCostInputs,
  shoppingRowsToText,
  siblingSubRecipeLinePaths,
  unmetAcross,
  mealShoppingItems,
  shoppingTick,
  tickCovers,
} from "./shopping-model";

const NONE: ReadonlySet<string> = new Set();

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

  it("keeps earlier meals' stock draws and reopens a larger shortfall", () => {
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
    const tick = shoppingTick(shared);
    expect(tickCovers(tick, { ...shared, shortfall: 90 })).toBe(true);
    expect(tickCovers(tick, { ...shared, shortfallUpper: 110 })).toBe(false);
    expect(tickCovers(tick, { ...shared, basisUnit: "oz" })).toBe(false);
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

  it("reads a row's use from its turns and names the meal that goes short", () => {
    const row = buildShoppingRows([flour()], NONE)[0]!;
    expect(rowStockUse(row.item)).toEqual({ used: exact(300), left: exact(0) });
    expect(isPartlyStocked(row.item)).toBe(true);
    expect(unmetAcross(row.item.perMeal)).toEqual(exact(100));
    expect(row.item.perMeal.map((c) => hasShortfallAction(row, c))).toEqual([
      false,
      true,
    ]);
    expect(
      rowStockUse(item({ stock: [], perMeal: [turn(0, 100)] })),
    ).toBeNull();
  });

  it("offers no purchase for a shortfall the pantry is assumed to cover", () => {
    const row = buildShoppingRows(
      [flour({ membership: "usuallyOnHand", usuallyOnHand: true })],
      NONE,
    )[0]!;
    expect(row.item.perMeal.some((c) => hasShortfallAction(row, c))).toBe(
      false,
    );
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
    const rows = buildShoppingRows(
      [
        item({
          name: "tomatoes",
          needValue: 100,
          needUpperValue: 200,
          haveValue: 120,
          shortfall: 0,
          shortfallUpper: 80,
          estimatedCost: 0.8,
          checkoutCost: 2,
          presentation: pack,
        }),
      ],
      NONE,
    );
    expect(
      shoppingRowsToText(rows, { from: "2026-06-15", to: "2026-06-15" }),
    ).toContain("tomatoes — 0–80 g short · optional 1 × 200 g (100–200 g)");
    expect(shoppingCostInputs(rows)).toEqual([]);
  });

  it("says buy when the low end is short too", () => {
    const [row] = buildShoppingRows(
      [
        item({
          needUpperValue: 200,
          haveValue: 40,
          shortfall: 60,
          shortfallUpper: 160,
          status: "short",
          presentation: pack,
        }),
      ],
      NONE,
    );
    expect(shortText(row!)).toBe("60–160 g short · buy 1 × 200 g");
    expect(shoppingCostInputs([row!])[0]?.shortfall).toBe(160);
  });

  it("checks off an exact product apart from the flexible row", () => {
    const productId = testShortcode("product", "PRD-1");
    const chosen = item({
      key: `flour|${productId}`,
      product: { id: productId, name: "Brand A" },
    });
    const rows = buildShoppingRows(
      [item({ shortfall: 100, status: "missing" }), chosen],
      new Set([`flour|${productId}`]),
    );
    expect(rows.map((row) => row.isChecked)).toEqual([false, true]);
    expect(needRowLabel(chosen)).toBe("flour · Brand A");
  });
});

describe("buildShoppingRows", () => {
  it("preserves server quantities and stock verdict instead of recomputing from display contributions", () => {
    const [row] = buildShoppingRows(
      [
        item({
          needValue: 160,
          haveValue: 100,
          shortfall: 60,
          status: "short",
          perMeal: [
            contribution({ needValue: 100 }),
            contribution({ needValue: 60 }),
          ],
        }),
      ],
      NONE,
    );
    expect(row).toMatchObject({
      need: 160,
      shortfall: 60,
      status: "short",
      item: { haveValue: 100 },
    });
  });
  it("retains unresolved needs and recorded unknown shortfalls", () => {
    const [row] = buildShoppingRows(
      [
        item({
          needValue: null,
          shortfall: null,
          quantityIssues: ["missingAmount"],
          status: "unconvertible",
        }),
      ],
      NONE,
    );
    expect(row).toMatchObject({
      need: null,
      shortfall: null,
      status: "unconvertible",
    });
  });
  it("sorts unchecked rows alphabetically with checked buy rows last while secondary rows never acquire ticks", () => {
    const rows = buildShoppingRows(
      [
        item({ ingredientId: "ING-A", name: "carrots", shortfall: 10 }),
        item({ ingredientId: "ING-B", name: "apples", shortfall: 90 }),
        item({
          ingredientId: "ING-C",
          name: "basil",
          shortfall: 50,
          membership: "usuallyOnHand",
          usuallyOnHand: true,
        }),
      ],
      new Set([
        testShortcode("ingredient", "ING-B"),
        testShortcode("ingredient", "ING-C"),
      ]),
    );
    expect(rows.map((r) => r.key)).toEqual([
      testShortcode("ingredient", "ING-C"),
      testShortcode("ingredient", "ING-A"),
      testShortcode("ingredient", "ING-B"),
    ]);
    expect(rows[0]?.isChecked).toBe(false);
    expect(rows[2]?.isChecked).toBe(true);
  });
});

describe("buildShoppingColumns", () => {
  const meals = shoppingListOut.shape.meals.parse([
    {
      id: testShortcode("meal", "MEL-2"),
      displayName: "Dinner",
      date: "2026-06-16",
    },
    {
      id: testShortcode("meal", "MEL-1"),
      displayName: "Lunch",
      date: "2026-06-15",
    },
  ]);

  it("orders columns by the server's meal order, not by mention order", () => {
    const { columns } = buildShoppingColumns(
      {
        meals,
        items: [
          item({
            perMeal: [
              contribution({ mealId: "MEL-1", lineIndex: 0 }),
              contribution({ mealId: "MEL-2", lineIndex: 1 }),
            ],
          }),
        ],
      },
      NONE,
    );

    expect(columns.map((c) => c.mealId)).toEqual([
      testShortcode("meal", "MEL-2"),
      testShortcode("meal", "MEL-1"),
    ]);
  });

  it("keeps a meal that plans the same recipe twice as two columns", () => {
    const { columns } = buildShoppingColumns(
      {
        meals,
        items: [
          item({
            perMeal: [
              contribution({
                mealId: "MEL-1",
                recipeId: "RCP-1",
                scale: 1,
                lineIndex: 7,
              }),
              contribution({
                mealId: "MEL-1",
                recipeId: "RCP-1",
                scale: 2,
                lineIndex: 8,
              }),
            ],
          }),
        ],
      },
      NONE,
    );

    expect(columns).toHaveLength(2);
    expect(columns.map((c) => c.scale).sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it("omits excluded meals from the column axis", () => {
    const { columns, groups } = buildShoppingColumns(
      {
        meals,
        items: [
          item({
            perMeal: [
              contribution({ mealId: "MEL-1", lineIndex: 0 }),
              contribution({ mealId: "MEL-2", lineIndex: 1 }),
            ],
          }),
        ],
      },
      new Set([testShortcode("meal", "MEL-2")]),
    );

    expect(columns.map((c) => c.mealId)).toEqual([
      testShortcode("meal", "MEL-1"),
    ]);
    expect(groups).toHaveLength(1);
  });

  it("groups a meal's consecutive columns and tiles them exactly", () => {
    const { columns, groups } = buildShoppingColumns(
      {
        meals,
        items: [
          item({
            perMeal: [
              contribution({ mealId: "MEL-1", recipeName: "A", lineIndex: 0 }),
              contribution({ mealId: "MEL-1", recipeName: "B", lineIndex: 1 }),
              contribution({ mealId: "MEL-2", recipeName: "C", lineIndex: 2 }),
            ],
          }),
        ],
      },
      NONE,
    );

    expect(groups.map((g) => g.mealId)).toEqual([
      testShortcode("meal", "MEL-2"),
      testShortcode("meal", "MEL-1"),
    ]);
    expect(groups.reduce((n, g) => n + g.columnKeys.length, 0)).toBe(
      columns.length,
    );
  });

  it("dedupes a line mentioned by several ingredients", () => {
    const { columns } = buildShoppingColumns(
      {
        meals,
        items: [
          item({
            ingredientId: "ING-A",
            perMeal: [contribution({ lineIndex: 3 })],
          }),
          item({
            ingredientId: "ING-B",
            perMeal: [contribution({ lineIndex: 3 })],
          }),
        ],
      },
      NONE,
    );

    expect(columns).toHaveLength(1);
  });
});

describe("shoppingRowsToText", () => {
  const rangeLabel = { from: "2026-03-01", to: "2026-03-07" };

  it("keeps checked rows and marks them", () => {
    const rows = buildShoppingRows(
      [item({ name: "flour", haveValue: 0, perMeal: [contribution()] })],
      new Set([testShortcode("ingredient", "ING-1")]),
    );

    const text = shoppingRowsToText(rows, rangeLabel);
    expect(text).toContain("2026-03-01 to 2026-03-07");
    expect(text).toContain("[x] flour");
  });

  it("copies staples and warnings without purchase checkboxes", () => {
    const rows = buildShoppingRows(
      [
        item({
          name: "salt",
          membership: "usuallyOnHand",
          usuallyOnHand: true,
          quantityIssues: ["missingAmount"],
          needValue: null,
        }),
      ],
      NONE,
    );
    const text = shoppingRowsToText(rows, rangeLabel, ["Dough: missingYield"]);
    expect(text).toContain("Usually on hand");
    expect(text).toContain("salt");
    expect(text).toContain("Quantity unresolved");
    expect(text).toContain("Dough: missingYield");
    expect(text).not.toContain("[ ] salt");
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
  it("groups active decision nodes by mealRecipeId in meal order and filters excluded meals", () => {
    const meals = shoppingListOut.shape.meals.parse([
      {
        id: testShortcode("meal", "MEL-2"),
        displayName: "Dinner",
        date: "2026-06-16",
      },
      {
        id: testShortcode("meal", "MEL-1"),
        displayName: "Lunch",
        date: "2026-06-15",
      },
    ]);
    const nodes = [
      decisionNode({
        mealId: testShortcode("meal", "MEL-1"),
        mealRecipeId: "00000000-0000-4000-8000-000000000001",
        linePath: "a",
      }),
      decisionNode({
        mealId: testShortcode("meal", "MEL-2"),
        mealRecipeId: "00000000-0000-4000-8000-000000000002",
        linePath: "b",
      }),
    ];

    const groups = groupShoppingDecisionNodes(
      { meals, decisionNodes: nodes },
      NONE,
    );
    expect(groups.map((g) => g.mealId)).toEqual([
      testShortcode("meal", "MEL-2"),
      testShortcode("meal", "MEL-1"),
    ]);

    const filtered = groupShoppingDecisionNodes(
      { meals, decisionNodes: nodes },
      new Set([testShortcode("meal", "MEL-2")]),
    );
    expect(filtered.map((g) => g.mealId)).toEqual([
      testShortcode("meal", "MEL-1"),
    ]);
  });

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

  it("matches innermost sub-recipe decision nodes for a shopping contribution", () => {
    const sauceId = testShortcode("recipe", "RCP-8");
    const gmId = testShortcode("recipe", "RCP-9");
    const sauceNode = decisionNode({
      linePath: "sauce",
      subRecipeId: sauceId,
      name: "MAKHANI SAUCE",
      options: [],
    });
    const gmNode = decisionNode({
      linePath: "sauce/gm",
      subRecipeId: gmId,
      name: "GARAM MASALA",
    });

    const c = contribution({
      mealRecipeId: sauceNode.mealRecipeId,
      via: [
        { recipeId: sauceId, name: "MAKHANI SAUCE" },
        { recipeId: gmId, name: "GARAM MASALA" },
      ],
    });
    const match = findSubRecipeDecisionNodesForContribution(c, [
      sauceNode,
      gmNode,
    ]);
    expect(match?.via.recipeId).toBe(gmId);
    expect(match?.nodes.map((n) => n.linePath)).toEqual(["sauce/gm"]);
  });
});

describe("isAssumedTapWater", () => {
  it("treats tap water as assumed on hand while keeping solid ice on the buy list", () => {
    const rows = buildShoppingRows(
      [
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
      ],
      NONE,
    );
    const waterRow = rows.find((r) => r.item.name === "water")!;
    const iceRow = rows.find((r) => r.item.name === "ice")!;
    expect(isAssumedTapWater(waterRow)).toBe(true);
    expect(isAssumedTapWater(iceRow)).toBe(false);

    const partitioned = partitionShoppingRows(rows);
    expect(partitioned.buyRows.map((r) => r.item.name)).toEqual(["ice"]);
    expect(partitioned.onHandRows.map((r) => r.item.name)).toEqual(["water"]);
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
    const rows = buildShoppingRows(items, new Set(["tap", "pinned"]));
    const { buyRows, onHandRows, coveredRows } = partitionShoppingRows(rows);
    expect(buyRows.map((r) => r.key)).toEqual([
      "optional",
      "ice",
      "tracked",
      "pinned",
    ]);
    expect(onHandRows.map((r) => [r.key, r.isChecked])).toEqual([
      ["tap", false],
    ]);
    expect(coveredRows.map((r) => r.key)).toEqual(["covered-pin"]);
    expect(buyRows.find((r) => r.key === "pinned")?.isChecked).toBe(true);

    const serverInputs = shoppingPurchaseCostInputs(items);
    const clientInputs = shoppingCostInputs(buyRows);
    expect(computeDualCost(serverInputs)).toEqual(
      computeDualCost(clientInputs),
    );
    expect(computeDualCost(serverInputs)).toMatchObject({
      usedTotal: 3,
      checkoutTotal: 6,
      pricedCount: 3,
      totalCount: 3,
    });
  });

  it("attributes pantry stock only when stock was actually allocated", () => {
    const exact = (value: number) => ({ least: value, most: value });
    const zeroAllocated = item({
      haveValue: 100,
      shortfall: 200,
      estimatedCost: 10,
      checkoutCost: 8,
      perMeal: [
        shoppingListContribution.parse({
          mealId: "MEL-4K7M",
          mealName: "Synthetic dinner",
          date: "2026-06-15",
          mealRecipeId: "00000000-0000-4000-8000-000000000001",
          recipeId: "RCP-4K7M",
          recipeName: "Synthetic pasta",
          scale: 1,
          needValue: 200,
          amount: { value: 200, unit: "g" },
          lineIndex: 0,
          via: [],
          allocation: {
            demand: exact(200),
            opening: exact(0),
            used: exact(0),
            left: exact(0),
            unmet: exact(200),
          },
        }),
      ],
    });
    const usedAllocated = {
      ...zeroAllocated,
      perMeal: [
        {
          ...zeroAllocated.perMeal[0]!,
          allocation: {
            demand: exact(200),
            opening: exact(100),
            used: exact(100),
            left: exact(0),
            unmet: exact(100),
          },
        },
      ],
    };
    expect(hasAllocatedPantryStock(zeroAllocated)).toBe(false);
    expect(hasAllocatedPantryStock(usedAllocated)).toBe(true);
    expect(
      computeDualCost(shoppingPurchaseCostInputs([zeroAllocated])),
    ).toMatchObject({
      hasOverages: true,
      overageDelta: -2,
      hasAllocatedStock: false,
    });
    expect(
      computeDualCost(shoppingPurchaseCostInputs([usedAllocated])),
    ).toMatchObject({
      hasOverages: true,
      overageDelta: -2,
      hasAllocatedStock: true,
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
