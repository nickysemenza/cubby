import type { Amount, DerivedPart } from "@cubby/schemas/codec";
import type {
  IngredientId,
  IngredientShortcode,
} from "@cubby/schemas/identifiers";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { AvailabilityIngredient } from "~/domains/ingredient/server/repo/ingredient-with-food";
import { g, makeProduct } from "~/lib/recipe-costing.fixtures";
import { evaluateAvailability } from "~/server/lib/recipe-availability";

import {
  type BatchAvailabilityGroup,
  aggregatedNeedSources,
  buildAvailabilityGroupInput,
  evaluateBatchAvailabilityGroups,
  needGroupsFor,
  rewriteDerivedNeedsOntoSources,
  withStockScope,
} from "./availability.service";

/**
 * Co-product sourcing: derived parts of one source (lime zest, lime juice)
 * rewrite onto that source tagged with their part, so the evaluator buys the
 * source once. All ingredients, products and stock here are synthetic.
 */
type Contribution = Parameters<
  typeof rewriteDerivedNeedsOntoSources
>[0][number];

const ingredient = (
  seed: string,
  name: string,
  derived?: {
    from: AvailabilityIngredient;
    yieldFactor: number;
    part: DerivedPart | null;
  },
): AvailabilityIngredient => ({
  id: testShortcode("ingredient", seed),
  internalId: testEntityId("ingredient", seed),
  name,
  usuallyOnHand: false,
  derivedFromIngredientInternalId: derived?.from.internalId ?? null,
  yieldFactor: derived?.yieldFactor ?? null,
  nutritionMode: derived ? "override" : null,
  derivedPart: derived?.part ?? null,
  product: [
    {
      ...makeProduct(name),
      id: testShortcode("product", seed),
      categoryName: null,
    },
  ],
});

const limes = ingredient("limes", "Limes");
// 1 g of zest takes 20 g of limes; 1 g of juice takes 2 g of limes.
const limeZest = ingredient("lime-zest", "Lime zest", {
  from: limes,
  yieldFactor: 0.05,
  part: "zest",
});
const limeJuice = ingredient("lime-juice", "Lime juice", {
  from: limes,
  yieldFactor: 0.5,
  part: "juice",
});
const rice = ingredient("rice", "Rice");
const cookedRice = ingredient("cooked-rice", "Cooked rice", {
  from: rice,
  yieldFactor: 2,
  part: null,
});
const wholePartRice = ingredient("whole-part-rice", "Steamed rice", {
  from: rice,
  yieldFactor: 2,
  part: "whole",
});

const all = [limes, limeZest, limeJuice, rice, cookedRice, wholePartRice];
const ingMap = new Map<IngredientShortcode, AvailabilityIngredient>(
  all.map((ing) => [ing.id, ing]),
);
const ingByInternalId = new Map<IngredientId, AvailabilityIngredient>(
  all.map((ing) => [ing.internalId, ing]),
);

const need = (
  ing: AvailabilityIngredient,
  amount: Amount | null,
  lineIndex: number,
): Contribution => ({
  ingredientId: ing.id,
  name: ing.name,
  amount,
  lineIndex,
  via: [],
  optional: false,
  usage: null,
  densityQualifier: null,
  coProductPart: null,
  productId: null,
  alternateOptions: [],
});

const stock = (
  entries: [AvailabilityIngredient, Amount][],
): Map<string, Amount[]> =>
  new Map(entries.map(([ing, amount]) => [ing.product[0]!.id, [amount]]));

const rewrite = (
  contributions: Contribution[],
  {
    inventoryByProduct = new Map<string, Amount[]>(),
    substituteIds = new Set<IngredientShortcode>(),
  } = {},
) => {
  rewriteDerivedNeedsOntoSources(contributions, {
    ingMap,
    ingByInternalId,
    inventoryByProduct,
    substituteIds,
  });
  return contributions;
};

/** Evaluate every contribution that landed on `ing` as one shopping group. */
const evaluate = (
  ing: AvailabilityIngredient,
  contributions: Contribution[],
  inventoryByProduct = new Map<string, Amount[]>(),
) => {
  const group = buildAvailabilityGroupInput(
    ing.id,
    ing.id,
    contributions.flatMap((c) =>
      c.ingredientId === ing.id && c.amount ? [{ ...c, amount: c.amount }] : [],
    ),
    ingMap,
    inventoryByProduct,
  );
  return {
    group,
    result: evaluateAvailability({ groups: [group] }).groups[0]!,
  };
};

describe("co-product sourcing", () => {
  it("keeps all additive parts of one derived choice together when a unit cannot convert", () => {
    const incompatible = { value: 2, unit: "minute" };
    const part = (
      linePath: string,
      amount: Amount,
      alternateAmount: Amount,
    ) => ({
      ...need(limeJuice, amount, 0),
      linePath,
      alternateOptions: [
        {
          optionIndex: 1,
          ingredientId: limeZest.id,
          name: limeZest.name,
          amount: alternateAmount,
          coProductPart: null,
        },
      ],
    });
    const contributions = rewrite([
      part("mixed", g(100), g(10)),
      part("mixed", incompatible, incompatible),
      part("separate", g(50), g(5)),
    ]);

    expect(
      contributions.map(({ ingredientId, alternateOptions }) => [
        ingredientId,
        alternateOptions[0]?.ingredientId,
      ]),
    ).toEqual([
      [limeJuice.id, limeZest.id],
      [limeJuice.id, limeZest.id],
      [limes.id, limes.id],
    ]);
    const { group } = evaluate(limeJuice, contributions);
    expect(group.alternates?.[0]?.need_indices).toEqual([0, 1]);
    expect(group.alternates?.[0]?.needs?.map(({ amount }) => amount)).toEqual([
      { value: 10, unit: "g" },
      incompatible,
    ]);
  });

  it("buys limes once for zest and juice", () => {
    // 20 g zest -> 400 g limes; 260 g juice -> 520 g limes.
    const contributions = rewrite([
      need(limeZest, g(20), 0),
      need(limeJuice, g(260), 1),
    ]);

    expect(contributions.map((c) => [c.ingredientId, c.coProductPart])).toEqual(
      [
        [limes.id, "zest"],
        [limes.id, "juice"],
      ],
    );
    const { result } = evaluate(limes, contributions);
    expect(result.need_value).toBeCloseTo(520, 6);
    // Each line still reports what it takes on its own.
    expect(result.sources.map((s) => s.need_value)).toEqual([
      expect.closeTo(400, 6),
      expect.closeTo(520, 6),
    ]);
  });

  it("sums the same part across recipes and adds whole limes on top", () => {
    // Juice 100 g + 150 g -> 200 g + 300 g limes; wedges 250 g of limes.
    const contributions = rewrite([
      need(limeJuice, g(100), 0),
      need(limes, g(250), 1),
      need(limeJuice, g(150), 2),
      need(limeZest, g(5), 2),
    ]);

    const { result } = evaluate(limes, contributions);
    // 250 + max(juice 500, zest 100).
    expect(result.need_value).toBeCloseTo(750, 6);
  });

  it.each([
    ["an unset part", cookedRice],
    ["the whole part", wholePartRice],
  ])("keeps %s additive with its source", (_label, derived) => {
    const contributions = rewrite([
      need(derived, g(600), 0),
      need(rice, g(200), 1),
    ]);

    expect(contributions[0]).toMatchObject({
      ingredientId: rice.id,
      coProductPart: null,
    });
    const { group, result } = evaluate(rice, contributions);
    expect(group.needs.every((n) => !("co_product_part" in n))).toBe(true);
    // 600 g cooked / 2 = 300 g raw, plus 200 g raw.
    expect(result.need_value).toBeCloseTo(500, 6);
  });

  it("carries the part onto an amount-less line", () => {
    const [toTaste] = rewrite([need(limeJuice, null, 0)]);

    expect(toTaste).toMatchObject({
      ingredientId: limes.id,
      name: "Limes",
      coProductPart: "juice",
    });
  });
});

describe("fresh vs bottled", () => {
  it("leaves a derived ingredient with its own stock on its own row", () => {
    const inventoryByProduct = stock([[limeJuice, g(300)]]);
    const contributions = rewrite(
      [need(limeZest, g(20), 0), need(limeJuice, g(260), 1)],
      { inventoryByProduct },
    );

    // Bottled juice in the pantry: juice stays juice, zest still needs limes.
    expect(contributions.map((c) => [c.ingredientId, c.coProductPart])).toEqual(
      [
        [limes.id, "zest"],
        [limeJuice.id, null],
      ],
    );
    expect(contributions[1]?.amount).toEqual(g(260));
    expect(evaluate(limes, contributions).result.need_value).toBeCloseTo(
      400,
      6,
    );
    const juice = evaluate(limeJuice, contributions, inventoryByProduct);
    expect(juice.result.status).toBe("ok");
    expect(juice.result.have_value).toBeCloseTo(300, 6);
  });

  it("does not count an empty shelf entry as own stock", () => {
    const [juice] = rewrite([need(limeJuice, g(260), 0)], {
      inventoryByProduct: stock([[limeJuice, g(0)]]),
    });

    expect(juice).toMatchObject({
      ingredientId: limes.id,
      coProductPart: "juice",
    });
  });

  it("leaves a decision substitute on the ingredient the cook chose", () => {
    const contributions = rewrite(
      [need(limeJuice, g(260), 0), need(limeJuice, null, 1)],
      { substituteIds: new Set([limeJuice.id]) },
    );

    expect(contributions.map((c) => c.ingredientId)).toEqual([
      limeJuice.id,
      limeJuice.id,
    ]);
    expect(contributions[0]?.amount).toEqual(g(260));
  });

  it("checks the pinned product's stock even for an on-hand ingredient", () => {
    const staple = { ...limes, usuallyOnHand: true };
    const productId = staple.product[0]!.id;
    const group = buildAvailabilityGroupInput(
      "pinned",
      staple.id,
      [{ ...need(staple, g(200), 0), amount: g(200), productId }],
      new Map([[staple.id, staple]]),
      new Map(),
    );
    expect(evaluateAvailability({ groups: [group] }).groups[0]?.covered).toBe(
      false,
    );
  });

  it("applies the same rule to a line's alternate options", () => {
    const withAlternate = (): Contribution => ({
      ...need(limes, g(100), 0),
      alternateOptions: [
        {
          optionIndex: 1,
          ingredientId: limeJuice.id,
          name: limeJuice.name,
          amount: g(50),
          coProductPart: null,
        },
      ],
    });

    const [fresh] = rewrite([withAlternate()]);
    expect(fresh?.alternateOptions[0]).toMatchObject({
      ingredientId: limes.id,
      coProductPart: "juice",
    });
    expect(fresh?.alternateOptions[0]?.amount?.value).toBeCloseTo(100, 6);

    const [rewritten] = rewrite([{ ...withAlternate(), amount: g(200) }]);
    const choice = evaluate(limes, [rewritten!], stock([[limes, g(120)]]));
    expect(choice.group.alternates?.[0]?.needs?.[0]?.co_product_part).toBe(
      "juice",
    );
    expect(choice.result).toMatchObject({
      covered: true,
      satisfied_by_option_index: 1,
    });

    const [bottled] = rewrite([withAlternate()], {
      inventoryByProduct: stock([[limeJuice, g(300)]]),
    });
    expect(bottled?.alternateOptions[0]).toMatchObject({
      ingredientId: limeJuice.id,
      amount: g(50),
      coProductPart: null,
    });
  });
});

describe("batch availability groups", () => {
  // Recipes 0–5 share staples: identical needs evaluate once in WASM and the
  // verdict must match evaluating every group on its own, line by line.
  const inventoryByProduct = stock([
    [limes, g(300)],
    [rice, g(150)],
  ]);
  const productInputs = new Map();
  const group = (
    ing: AvailabilityIngredient,
    lineIndex: number,
    contributions: Contribution[],
  ): BatchAvailabilityGroup => ({
    ingredientId: ing.id,
    lineIndex,
    group: buildAvailabilityGroupInput(
      `${lineIndex}:${ing.id}`,
      ing.id,
      contributions.flatMap((c) =>
        c.amount ? [{ ...c, amount: c.amount }] : [],
      ),
      ingMap,
      inventoryByProduct,
      productInputs,
    ),
  });
  const withAlternate = (c: Contribution): Contribution => ({
    ...c,
    alternateOptions: [
      {
        optionIndex: 1,
        ingredientId: rice.id,
        name: rice.name,
        amount: g(100),
        coProductPart: null,
      },
    ],
  });
  const groups = [
    group(limes, 0, [need(limes, g(200), 0)]),
    group(limes, 1, [need(limes, g(200), 1)]),
    group(limes, 2, [need(limes, g(400), 2)]),
    group(limes, 3, [need(limes, g(200), 3), need(limes, g(200), 3)]),
    group(limes, 4, [{ ...need(limes, g(200), 4), optional: true }]),
    group(limes, 5, [{ ...need(limes, g(20), 5), coProductPart: "zest" }]),
    group(rice, 0, [need(rice, g(200), 0)]),
    group(rice, 4, [need(rice, g(200), 4)]),
    group(limes, 6, [withAlternate(need(limes, g(400), 6))]),
    group(limes, 7, [withAlternate(need(limes, g(400), 7))]),
  ];

  it("matches evaluating each group independently", () => {
    const independent = new Map(
      evaluateAvailability({ groups: groups.map((g) => g.group) }).groups.map(
        (result) => [result.key, result] as const,
      ),
    );
    const batched = evaluateBatchAvailabilityGroups(groups);

    expect([...batched.keys()]).toEqual([...independent.keys()]);
    for (const [key, result] of independent) {
      expect(batched.get(key)).toEqual(result);
    }
  });

  it("shares one product input per role across groups", () => {
    const [first, second] = groups;
    expect(first!.group.products[0]).toBe(second!.group.products[0]);
    expect(groups[8]!.group.alternates?.[0]?.products[0]).toBe(
      groups[9]!.group.alternates?.[0]?.products[0],
    );
  });
});

describe("exact products and alternates", () => {
  const amounted = (c: Contribution, amount: Amount) => ({ ...c, amount });
  const orRice = (c: Contribution, optionIndex = 1): Contribution => ({
    ...c,
    alternateOptions: [
      {
        optionIndex,
        ingredientId: rice.id,
        name: rice.name,
        amount: g(80),
        coProductPart: null,
      },
    ],
  });

  it("keeps converted and unconverted alternates in separate stock groups", () => {
    const alternate = (amount: Amount, linePath: string) => ({
      ...amounted(need(rice, g(100), 0), g(100)),
      linePath,
      alternateOptions: [
        {
          optionIndex: 1,
          ingredientId: limeJuice.id,
          name: limeJuice.name,
          amount,
          coProductPart: null,
        },
      ],
    });
    const lines = [
      alternate(g(50), "convertible"),
      alternate({ value: 1, unit: "minute" }, "incompatible"),
    ];
    rewrite(lines);
    const { group } = evaluate(rice, lines);
    expect(
      group.alternates?.map((entry) => [
        entry.ingredient_id,
        entry.need_indices,
      ]),
    ).toEqual([
      [limes.id, [0]],
      [limeJuice.id, [1]],
    ]);
  });

  it("retains alternate-only quantities at different authored option positions", () => {
    const lines = [1, 2].flatMap((optionIndex) => [
      amounted(orRice(need(limes, g(100), optionIndex), optionIndex), g(100)),
      amounted(
        {
          ...orRice(need(limes, g(0), optionIndex), optionIndex),
          alternateOnly: true,
        },
        g(0),
      ),
    ]);
    const group = buildAvailabilityGroupInput(
      limes.id,
      limes.id,
      lines,
      ingMap,
      stock([[rice, g(320)]]),
    );
    expect(
      group.alternates?.map((entry) => [
        entry.option_index,
        entry.need_indices,
      ]),
    ).toEqual([
      [1, [0, 1]],
      [2, [2, 3]],
    ]);
    const chosen = evaluateAvailability({ groups: [group] }).groups[0];
    const sources = needGroupsFor(
      limes.id,
      limes.id,
      lines,
      lines,
      chosen,
      ingMap,
    ).flatMap(aggregatedNeedSources);
    expect(
      sources.map(({ lineIndex, needValue, amount }) => [
        lineIndex,
        needValue,
        amount?.value,
      ]),
    ).toEqual([
      [2, 80, 80],
      [2, 80, 80],
      [1, 80, 80],
      [1, 80, 80],
    ]);
  });

  it("preserves distinct occurrence paths within one aggregated shopping need", () => {
    const sources = ["weeknight-stock/onion", "weekend-stock/onion"].map(
      (linePath) => ({ ...need(limes, g(100), 0), linePath }),
    );
    const groups = needGroupsFor(
      limes.id,
      limes.id,
      sources,
      [],
      undefined,
      ingMap,
    );
    expect(
      groups.flatMap(aggregatedNeedSources).map(({ linePath }) => linePath),
    ).toEqual(["weeknight-stock/onion", "weekend-stock/onion"]);
  });

  it("reports an alternate-only amount only when that alternate covers the line", () => {
    const lines = [
      amounted(orRice(need(limes, g(100), 0)), g(100)),
      amounted({ ...orRice(need(limes, g(0), 0)), alternateOnly: true }, g(0)),
    ];
    const sourcesFor = (inventory: ReturnType<typeof stock>) => {
      const group = buildAvailabilityGroupInput(
        limes.id,
        limes.id,
        lines,
        ingMap,
        inventory,
      );
      const result = evaluateAvailability({ groups: [group] }).groups[0];
      return needGroupsFor(
        limes.id,
        limes.id,
        lines,
        lines,
        result,
        ingMap,
      ).flatMap(aggregatedNeedSources);
    };
    expect(
      sourcesFor(stock([[limes, g(150)]])).map(({ amount }) => amount?.value),
    ).toEqual([100]);
    expect(
      sourcesFor(stock([[rice, g(200)]])).map(({ amount }) => amount?.value),
    ).toEqual([80, 80]);
  });

  it("sends only the chosen product and leaves its line on its ingredient", () => {
    const bottled = limeJuice.product[0]!.id;
    const pinned = { ...need(limeJuice, g(100), 0), productId: bottled };
    rewrite([pinned]);
    expect(pinned.ingredientId).toBe(limeJuice.id);

    const group = buildAvailabilityGroupInput(
      "juice",
      limeJuice.id,
      [amounted(pinned, g(100))],
      ingMap,
      new Map(),
    );
    expect(group.pinned).toBe(true);
    expect(group.products.map((p) => p.product.id)).toEqual([bottled]);

    const elsewhere = buildAvailabilityGroupInput(
      "juice",
      limeJuice.id,
      [amounted({ ...pinned, productId: rice.product[0]!.id }, g(100))],
      ingMap,
      new Map(),
    );
    expect(elsewhere.products).toEqual([]);
  });

  it("splits off only the lines an alternate covers", () => {
    const lines = [
      amounted(need(limes, g(100), 0), g(100)),
      amounted(orRice(need(limes, g(100), 1)), g(100)),
    ];
    const inventory = stock([
      [limes, g(60)],
      [rice, g(500)],
    ]);
    const group = buildAvailabilityGroupInput(
      limes.id,
      limes.id,
      lines,
      ingMap,
      inventory,
    );
    expect(group.alternates?.[0]).toMatchObject({
      need_indices: [1],
      needs: [{ line_index: 1, amount: { value: 80 } }],
    });

    const rows = needGroupsFor(
      limes.id,
      limes.id,
      lines,
      lines,
      evaluateAvailability({ groups: [group] }).groups[0],
      ingMap,
    );
    expect(
      rows.map((row) => [
        row.alternateName,
        row.result?.status,
        row.result?.need_value,
        row.result?.sources.map((source) => source.line_index),
      ]),
    ).toEqual([
      [null, "short", 100, [0]],
      ["Rice", "ok", 80, [1]],
    ]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    // Each row names the stock it was scored on, the alternate's included.
    expect(
      rows.map((row) =>
        row.stock.map((s) => [s.name, s.quantities?.used, s.quantities?.left]),
      ),
    ).toEqual([
      [["Limes", { least: 60, most: 60 }, { least: 0, most: 0 }]],
      [["Rice", { least: 80, most: 80 }, { least: 420, most: 420 }]],
    ]);
    expect(rows[0]?.result?.sources[0]?.allocation?.unmet).toEqual({
      least: 40,
      most: 40,
    });
  });

  it("shares a shelf only between groups that name the same product", () => {
    const group = (ing: AvailabilityIngredient, c: Contribution) =>
      buildAvailabilityGroupInput(
        ing.id,
        ing.id,
        [amounted(c, g(100))],
        ingMap,
        stock([[rice, g(100)]]),
      );
    const apart = withStockScope(
      [
        group(limes, need(limes, g(100), 0)),
        group(rice, need(rice, g(100), 0)),
      ],
      "plan",
    );
    expect(apart.every((entry) => !("stock_scope" in entry))).toBe(true);

    const shared = withStockScope(
      [
        group(limes, orRice(need(limes, g(100), 0))),
        group(rice, need(rice, g(100), 1)),
      ],
      "plan",
    );
    const [limesRow, riceRow] = evaluateAvailability({ groups: shared }).groups;
    expect(riceRow?.status).toBe("ok");
    expect(limesRow?.status).not.toBe("ok");
  });
});
