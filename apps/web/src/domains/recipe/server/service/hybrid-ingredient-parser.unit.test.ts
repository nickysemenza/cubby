import type { WIngredient } from "@cubby/recipebridge";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import type { IngredientBatchParseOutput } from "~/server/ai/policy/prompts/recipe-import";
import type { AiRunContext } from "~/server/ai/usage";
import { wasm } from "~/server/wasm";

import {
  computeEffectiveAmounts,
  needsHybridRepair,
  parseIngredientLinesHybrid,
} from "./hybrid-ingredient-parser";

const mockAiCtx = (interactive = true): AiRunContext => ({
  operation: "recipe.testImport",
  interactive,
});

describe("hybrid-ingredient-parser", () => {
  it("skips Pass B entirely when Pass A parses every line with high confidence", async () => {
    const runBatchRepair = vi.fn();

    const parsed = await parseIngredientLinesHybrid(
      ["2 cups all-purpose flour", "1 tsp kosher salt", "200 g butter"],
      {
        ai: mockAiCtx(true),
        runBatchRepair,
      },
    );

    expect(parsed).toHaveLength(3);
    expect(parsed[0]?.items[0]?.name).toBe("all-purpose flour");
    expect(parsed[0]?.effective_amounts).toEqual([{ unit: "cup", value: 2 }]);
    expect(runBatchRepair).not.toHaveBeenCalled();
  });

  it("identifies ambiguous lines and repairs only those in Pass B while preserving Pass A lines", async () => {
    const capturedRequests: AiChatRequest[] = [];
    const capturedContexts: AiRunContext<IngredientBatchParseOutput>[] = [];

    const runBatchRepair = vi.fn(
      async (
        request: AiChatRequest,
        ctx: AiRunContext<IngredientBatchParseOutput>,
      ): Promise<IngredientBatchParseOutput> => {
        capturedRequests.push(request);
        capturedContexts.push(ctx);
        const payload = JSON.parse(String(request.messages[0]?.content)) as {
          lines: Array<{ index: number; raw: string }>;
        };
        return {
          lines: payload.lines.map((entry) => ({
            index: entry.index,
            items: [
              {
                name: "coconut milk",
                canonical_name: "coconut milk",
                form: "canned",
              },
            ],
            items_relation: "single",
            equivalents: [
              {
                terms: [
                  {
                    measure: { value: 2, unit: "can" },
                    per_unit: { value: 13.5, unit: "oz" },
                  },
                ],
              },
            ],
            modifier: "well shaken",
            usage: "normal",
          })),
        };
      },
    );

    const lines = [
      "2 cups all-purpose flour",
      "1+1 mystery cans coconut milk, well shaken",
      "1 tsp kosher salt",
    ];
    const parsed = await parseIngredientLinesHybrid(lines, {
      ai: mockAiCtx(false),
      runBatchRepair,
    });

    expect(runBatchRepair).toHaveBeenCalledTimes(1);
    // Bulk interactive=false propagates to runStructuredFeature for Flex pricing.
    expect(capturedContexts[0]?.interactive).toBe(false);
    // Only the ambiguous line (index 1) was sent to Pass B.
    const sent = JSON.parse(
      String(capturedRequests[0]?.messages[0]?.content),
    ) as { lines: Array<{ index: number }> };
    expect(sent.lines.map((l) => l.index)).toEqual([1]);

    // Line 0 and 2 remain Pass A results.
    expect(parsed[0]?.items[0]?.name).toBe("all-purpose flour");
    expect(parsed[2]?.items[0]?.name).toBe("kosher salt");

    // Line 1 is merged cleanly into v2 WIngredient shape with computed effective_amounts.
    expect(parsed[1]?.raw).toBe("1+1 mystery cans coconut milk, well shaken");
    expect(parsed[1]?.items[0]?.name).toBe("coconut milk");
    expect(parsed[1]?.items[0]?.form).toBe("canned");
    expect(parsed[1]?.effective_amounts).toEqual([
      { unit: "can", value: 2 },
      { unit: "oz", value: 27 },
    ]);
    expect(parsed[1]?.parse_notes.confidence).toBe("high");
    expect(parsed[1]?.parse_notes.container_size).toBe(true);
    expect(parsed[1]?.modifier).toBe("well shaken");
  });

  it("chunks large ambiguous batches according to chunkSize", async () => {
    const hardLines = Array.from(
      { length: 5 },
      (_, i) => `1+1 weird spice blend ${i + 1}`,
    );
    const runBatchRepair = vi.fn(
      async (request: AiChatRequest): Promise<IngredientBatchParseOutput> => {
        const payload = JSON.parse(String(request.messages[0]?.content)) as {
          lines: Array<{ index: number; raw: string }>;
        };
        return {
          lines: payload.lines.map((entry) => ({
            index: entry.index,
            items: [{ name: `spice blend ${entry.index + 1}` }],
            items_relation: "single",
            equivalents: [{ terms: [{ measure: { value: 2, unit: "tsp" } }] }],
            usage: "normal",
          })),
        };
      },
    );

    const parsed = await parseIngredientLinesHybrid(hardLines, {
      ai: mockAiCtx(true),
      chunkSize: 2,
      runBatchRepair,
    });

    expect(runBatchRepair).toHaveBeenCalledTimes(3);
    expect(parsed).toHaveLength(5);
    expect(parsed[4]?.items[0]?.name).toBe("spice blend 5");
    expect(parsed[4]?.effective_amounts).toEqual([{ unit: "tsp", value: 2 }]);
  });

  const rounded = (line: WIngredient | undefined) =>
    line?.effective_amounts.map(({ unit, value }) => ({
      unit,
      value: Math.round(value * 1000) / 1000,
    }));

  it.each<[string, string, string, { unit: string; value: number }[]]>([
    [
      "212 g/11/2 cups Kamut flour",
      "212 g/1 1/2 cups Kamut flour",
      "Kamut flour",
      [
        { unit: "g", value: 212 },
        { unit: "cup", value: 1.5 },
      ],
    ],
    [
      "272 g/21/3 cups whole-grain barley flour",
      "272 g/2 1/3 cups whole-grain barley flour",
      "whole-grain barley flour",
      [
        { unit: "g", value: 272 },
        { unit: "cup", value: 2.333 },
      ],
    ],
    [
      "255 g/22/3 cups walnuts, toasted and finely chopped",
      "255 g/2 2/3 cups walnuts, toasted and finely chopped",
      "walnuts",
      [
        { unit: "g", value: 255 },
        { unit: "cup", value: 2.667 },
      ],
    ],
    [
      "300 ml/11/3 cups water",
      "300 ml/1 1/3 cups water",
      "water",
      [
        { unit: "ml", value: 300 },
        { unit: "cup", value: 1.333 },
      ],
    ],
    [
      "680 g/43/4 cups whole-grain Kamut flour",
      "680 g/4 3/4 cups whole-grain Kamut flour",
      "whole-grain Kamut flour",
      [
        { unit: "g", value: 680 },
        { unit: "cup", value: 4.75 },
      ],
    ],
    [
      "21/4 t baking powder",
      "2 1/4 t baking powder",
      "baking powder",
      [{ unit: "tsp", value: 2.25 }],
    ],
    [
      "11/4 t baking powder",
      "1 1/4 t baking powder",
      "baking powder",
      [{ unit: "tsp", value: 1.25 }],
    ],
    [
      "13/4 t fine sea salt",
      "1 3/4 t fine sea salt",
      "fine sea salt",
      [{ unit: "tsp", value: 1.75 }],
    ],
    [
      "11/2 t minced fresh thyme leaves",
      "1 1/2 t minced fresh thyme leaves",
      "thyme leaves",
      [{ unit: "tsp", value: 1.5 }],
    ],
    [
      "37 g/2 T plus 11/2 t Same-Day Poolish (page 58)",
      "37 g/2 T plus 1 1/2 t Same-Day Poolish (page 58)",
      "Same-Day Poolish",
      [
        { unit: "g", value: 37 },
        { unit: "tsp", value: 7.5 },
      ],
    ],
    [
      "226 g/13/4 cups plus 2 T raw pistachios",
      "226 g/1 3/4 cups plus 2 T raw pistachios",
      "raw pistachios",
      [
        { unit: "g", value: 226 },
        { unit: "tsp", value: 90 },
      ],
    ],
    [
      "454 g/22/3 cups chopped bittersweet chocolate (70%), preferably Valrhona",
      "454 g/2 2/3 cups chopped bittersweet chocolate (70%), preferably Valrhona",
      "bittersweet chocolate",
      [
        { unit: "g", value: 454 },
        { unit: "cup", value: 2.667 },
      ],
    ],
  ])(
    "Pass A splits the glued fraction in %j",
    async (input, raw, name, amounts) => {
      const [parsed] = await parseIngredientLinesHybrid([input]);
      expect(parsed?.raw).toBe(raw);
      expect(parsed?.items[0]?.name).toBe(name);
      expect(rounded(parsed)).toEqual(amounts);
    },
  );

  it.each<[string, string, string, number]>([
    ["WATER (850 g) | BAKER’S %: 85%", "WATER (850 g)", "WATER", 850],
    [
      "FINE SEA SALT (25 g) | BAKER’S %: 2.5%",
      "FINE SEA SALT (25 g)",
      "FINE SEA SALT",
      25,
    ],
    [
      "Golden or brown flaxseeds (50 g) | BAKER’S %: 5%",
      "Golden or brown flaxseeds (50 g)",
      "Golden flaxseeds",
      50,
    ],
    [
      "Overnight poolish (see page 58) (250 g) | 25%",
      "Overnight poolish (see page 58) (250 g)",
      "Overnight poolish",
      250,
    ],
    ["WATER (550 g) | 55%", "WATER (550 g)", "WATER", 550],
    ["LEAVEN (500 g) | 50%", "LEAVEN (500 g)", "LEAVEN", 500],
    ["Yeast (2 g) | 0.2%", "Yeast (2 g)", "Yeast", 2],
  ])(
    "Pass A strips the baker's-% column from %j",
    async (input, raw, name, grams) => {
      const [parsed] = await parseIngredientLinesHybrid([input]);
      expect(parsed?.raw).toBe(raw);
      expect(parsed?.items[0]?.name).toBe(name);
      expect(rounded(parsed)).toEqual([{ unit: "g", value: grams }]);
    },
  );

  it("strips a baker's-% column from a line with no weight", async () => {
    const [parsed] = await parseIngredientLinesHybrid([
      "Whole-grain Kamut flour | BAKER’S %: 60%",
    ]);
    expect(parsed?.raw).toBe("Whole-grain Kamut flour");
    expect(parsed?.items[0]?.name).toBe("Whole-grain Kamut flour");
  });

  it("returns no items for table header rows without calling Pass B", async () => {
    const runBatchRepair = vi.fn();
    const parsed = await parseIngredientLinesHybrid(
      [
        "BAKER’S % | WEIGHT",
        "FLOUR | BAKER’S % | WEIGHT",
        "ADDITIONS | BAKER’S % | WEIGHT",
      ],
      { ai: mockAiCtx(true), runBatchRepair },
    );

    expect(parsed.map((line) => line.items)).toEqual([[], [], []]);
    expect(parsed.some(needsHybridRepair)).toBe(false);
    expect(runBatchRepair).not.toHaveBeenCalled();
  });

  it.each([
    "1 pound 90/10 ground beef",
    "3 to 6 pounds fresh large shrimp in the shells (preferably 16/20 per pound)",
    "50/50 Sablé Cookies",
    "1 cup 2% milk",
    "100 g chopped bittersweet chocolate (70%)",
    "Flour (500 g | 4 cups)",
  ])("leaves %j as written", async (input) => {
    const [parsed] = await parseIngredientLinesHybrid([input]);
    expect(parsed?.raw).toBe(input);
    expect(parsed?.items.length).toBeGreaterThan(0);
  });

  it("sends cleaned text to Pass B and strips % columns from repaired names", async () => {
    const sentRaw: string[] = [];
    const runBatchRepair = vi.fn(
      async (request: AiChatRequest): Promise<IngredientBatchParseOutput> => {
        const payload = JSON.parse(String(request.messages[0]?.content)) as {
          lines: Array<{ index: number; raw: string }>;
        };
        sentRaw.push(...payload.lines.map((entry) => entry.raw));
        return {
          lines: payload.lines.map((entry) => ({
            index: entry.index,
            items: [
              {
                name: "Kamut flour | BAKER’S %: 60%",
                canonical_name: "kamut flour | 60%",
              },
            ],
            items_relation: "single",
            equivalents: [],
            usage: "normal",
          })),
        };
      },
    );

    const parsed = await parseIngredientLinesHybrid(
      ["Whole-grain Kamut flour | BAKER’S %: 60%"],
      { ai: mockAiCtx(true), runBatchRepair },
    );

    expect(runBatchRepair).toHaveBeenCalledTimes(1);
    expect(sentRaw).toEqual(["Whole-grain Kamut flour"]);
    expect(parsed[0]?.raw).toBe("Whole-grain Kamut flour");
    expect(parsed[0]?.items[0]).toMatchObject({
      name: "Kamut flour",
      canonical_name: "kamut flour",
    });
  });

  it("gracefully falls back to Pass A when Pass B fails", async () => {
    const runBatchRepair = vi.fn(async () => {
      throw new Error("Gateway temporarily unavailable");
    });

    const parsed = await parseIngredientLinesHybrid(
      ["1+1 mystery garnish", "2 cups water"],
      {
        ai: mockAiCtx(true),
        runBatchRepair,
      },
    );

    expect(runBatchRepair).toHaveBeenCalledTimes(1);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.raw).toBe("1+1 mystery garnish");
    expect(parsed[0]?.parse_notes.unparsed_digit).toBe(true);
    expect(parsed[1]?.effective_amounts).toEqual([{ unit: "cup", value: 2 }]);
  });

  it("flags single-item lines containing unparsed 'or'/'and' cues in the item name for repair", () => {
    const sample: WIngredient = {
      parser_version: "2.0.0",
      raw: "1 cup milk or buttermilk",
      items: [
        { name: "milk or buttermilk", canonical_name: "milk or buttermilk" },
      ],
      items_relation: "single",
      quantity: {
        kind: "measured",
        value: {
          equivalents: [{ terms: [{ measure: { unit: "cup", value: 1 } }] }],
        },
      },
      effective_amounts: [{ unit: "cup", value: 1 }],
      usage: "normal",
      parse_notes: {
        confidence: "high",
        fell_back: false,
        unparsed_digit: false,
        ambiguous_unit: false,
        compound_sum: false,
        container_size: false,
        alternate_items: false,
      },
    };
    expect(needsHybridRepair(sample)).toBe(true);
    expect(
      needsHybridRepair({
        ...sample,
        raw: "1 tsp salt and pepper",
        items: [{ name: "salt and pepper", canonical_name: "salt and pepper" }],
      }),
    ).toBe(true);
    expect(
      needsHybridRepair({
        ...sample,
        parse_notes: { ...sample.parse_notes, alternate_items: true },
      }),
    ).toBe(false);
  });

  it("does not trigger Pass B for ambiguous_unit when confidence is high and amounts were parsed", () => {
    const withAmount: WIngredient = {
      parser_version: "2.0.0",
      raw: "4 medium cloves garlic, roughly chopped",
      items: [{ name: "garlic", canonical_name: "garlic" }],
      items_relation: "single",
      quantity: {
        kind: "measured",
        value: {
          equivalents: [{ terms: [{ measure: { unit: "clove", value: 4 } }] }],
        },
      },
      effective_amounts: [{ unit: "clove", value: 4 }],
      modifier: "medium, roughly chopped",
      usage: "normal",
      parse_notes: {
        confidence: "high",
        fell_back: false,
        unparsed_digit: false,
        ambiguous_unit: true,
        compound_sum: false,
        container_size: false,
        alternate_items: false,
      },
    };
    expect(needsHybridRepair(withAmount)).toBe(false);
    expect(
      needsHybridRepair({
        ...withAmount,
        effective_amounts: [],
      }),
    ).toBe(true);
    expect(
      needsHybridRepair({
        ...withAmount,
        parse_notes: { ...withAmount.parse_notes, confidence: "medium" },
      }),
    ).toBe(true);
  });

  it("does not trigger Pass B when 'or'/'and' appears only in the modifier", async () => {
    const runBatchRepair = vi.fn();
    const parsed = await parseIngredientLinesHybrid(
      [
        "4 medium cloves garlic, roughly chopped",
        "1 1/2 teaspoons (6g) store-bought or homemade spice blend, divided",
        "2 boneless, skinless chicken breasts, cut into 1-inch cubes or strips",
      ],
      {
        ai: mockAiCtx(true),
        runBatchRepair,
      },
    );

    expect(runBatchRepair).not.toHaveBeenCalled();
    expect(parsed[0]?.items[0]?.name).toBe("garlic");
    expect(parsed[0]?.effective_amounts).toEqual([{ unit: "clove", value: 4 }]);
    expect(parsed[0]?.modifier).toBe("medium, roughly chopped");
    expect(parsed[1]?.items[0]?.name).toBe("spice blend");
    expect(parsed[1]?.modifier).toBe("store-bought or homemade, divided");
    expect(parsed[2]?.items[0]?.name).toBe("chicken breasts");
  });

  it("computes effective_amounts for additive sums and container sizes", () => {
    const amounts = computeEffectiveAmounts([
      {
        terms: [
          { measure: { value: 1, unit: "cup" } },
          { measure: { value: 2, unit: "tbsp" } },
        ],
      },
      {
        terms: [
          {
            measure: { value: 2, unit: "can" },
            per_unit: { value: 14.5, unit: "oz" },
          },
        ],
      },
    ]);

    expect(amounts).toEqual([
      { unit: "tsp", value: 54 },
      { unit: "can", value: 2 },
      { unit: "oz", value: 29 },
    ]);
  });

  it("matches Rust canonical resolution for sprig plus a bare whole extra", () => {
    const rustPassA = wasm.parse_ingredient(
      "1 small sprig of dill, plus an extra sprig to garnish",
    );
    const repaired = computeEffectiveAmounts(
      [{ terms: [{ measure: { unit: "sprig", value: 1 } }] }],
      {
        text: "plus an extra sprig to garnish",
        amount: { terms: [{ measure: { unit: "whole", value: 1 } }] },
      },
    );

    expect(repaired).toEqual([{ unit: "sprig", value: 2 }]);
    expect(repaired).toEqual(rustPassA.effective_amounts);
  });

  it("preserves bare whole plus_extra parity in Pass B repaired preview output", async () => {
    const runBatchRepair = vi.fn(
      async (request: AiChatRequest): Promise<IngredientBatchParseOutput> => {
        const payload = JSON.parse(String(request.messages[0]?.content)) as {
          lines: Array<{ index: number }>;
        };
        return {
          lines: payload.lines.map((entry) => ({
            index: entry.index,
            items: [{ name: "dill", canonical_name: "dill" }],
            items_relation: "single",
            equivalents: [
              { terms: [{ measure: { unit: "sprig", value: 1 } }] },
            ],
            plus_extra: {
              text: "plus an extra sprig to garnish",
              amount: { terms: [{ measure: { unit: "whole", value: 1 } }] },
              purpose: "to garnish",
            },
            usage: "normal",
          })),
        };
      },
    );

    const [repaired] = await parseIngredientLinesHybrid(
      ["1+1 mystery sprig of dill, plus an extra sprig to garnish"],
      {
        ai: mockAiCtx(true),
        runBatchRepair,
      },
    );

    expect(runBatchRepair).toHaveBeenCalledTimes(1);
    expect(repaired?.effective_amounts).toEqual([{ unit: "sprig", value: 2 }]);
  });

  it("mirrors Rust plus_extra semantics across scaled values, ranges, custom units, missing amounts, and guards", () => {
    // Scaled stored amount wins over text count while repairing bare `whole`.
    expect(
      computeEffectiveAmounts(
        [{ terms: [{ measure: { unit: "sprig", value: 1 } }] }],
        {
          text: "plus an extra sprig to garnish",
          amount: { terms: [{ measure: { unit: "whole", value: 2 } }] },
        },
      ),
    ).toEqual([{ unit: "sprig", value: 3 }]);

    // Range on bare `whole` extra preserves upper_value when rebound to `sprig`.
    expect(
      computeEffectiveAmounts(
        [{ terms: [{ measure: { unit: "sprig", value: 1 } }] }],
        {
          text: "plus 1 to 2 extra sprigs",
          amount: {
            terms: [{ measure: { unit: "whole", value: 1, upper_value: 2 } }],
          },
        },
      ),
    ).toEqual([{ unit: "sprig", value: 2, upper_value: 3 }]);

    // Primary unit named in text repairs bare `whole` even for non-parser units (`wedge`).
    expect(
      computeEffectiveAmounts(
        [{ terms: [{ measure: { unit: "wedge", value: 1 } }] }],
        {
          text: "plus an extra wedge",
          amount: { terms: [{ measure: { unit: "whole", value: 1 } }] },
        },
      ),
    ).toEqual([{ unit: "wedge", value: 2 }]);

    // Missing `amount` on `"plus another sprig"` recovers `1 sprig` via Rust clause parsing.
    const rustAnother = wasm.parse_ingredient(
      "1 sprig dill, plus another sprig",
    );
    const another = computeEffectiveAmounts(
      [{ terms: [{ measure: { unit: "sprig", value: 1 } }] }],
      { text: "plus another sprig" },
    );
    expect(another).toEqual([{ unit: "sprig", value: 2 }]);
    expect(another).toEqual(rustAnother.effective_amounts);

    // Unquantified extra never fabricates an amount.
    expect(
      computeEffectiveAmounts(
        [{ terms: [{ measure: { unit: "cup", value: 1 } }] }],
        { text: "plus more for dusting" },
      ),
    ).toEqual([{ unit: "cup", value: 1 }]);

    // Unrelated bare `whole` must not rebind to an unnamed primary unit.
    expect(
      computeEffectiveAmounts(
        [{ terms: [{ measure: { unit: "cup", value: 1 } }] }],
        {
          text: "plus 1 extra egg",
          amount: { terms: [{ measure: { unit: "whole", value: 1 } }] },
        },
      ),
    ).toEqual([{ unit: "cup", value: 1 }]);

    // Cross-dimension extra stays out of primary effective_amounts.
    expect(
      computeEffectiveAmounts(
        [{ terms: [{ measure: { unit: "g", value: 200 } }] }],
        {
          text: "plus 2 tbsp for dusting",
          amount: { terms: [{ measure: { unit: "tbsp", value: 2 } }] },
        },
      ),
    ).toEqual([{ unit: "g", value: 200 }]);

    // Multi-equivalent volume folding matches Rust `TSP_TO_ML = 4.92892`.
    const multiVol = computeEffectiveAmounts(
      [
        { terms: [{ measure: { unit: "cup", value: 1 } }] },
        { terms: [{ measure: { unit: "ml", value: 240 } }] },
      ],
      {
        text: "plus 2 tbsp for serving",
        amount: { terms: [{ measure: { unit: "tbsp", value: 2 } }] },
      },
    );
    expect(multiVol).toHaveLength(2);
    expect(multiVol[0]?.unit).toBe("cup");
    expect(multiVol[0]?.value).toBeCloseTo(1.125, 9);
    expect(multiVol[1]?.unit).toBe("ml");
    expect(multiVol[1]?.value).toBeCloseTo(240 + 2 * 3 * 4.92892, 5);

    // Pluralized culinary count units fold cleanly via Rust singularization.
    expect(
      computeEffectiveAmounts(
        [
          { terms: [{ measure: { unit: "sprig", value: 1 } }] },
          { terms: [{ measure: { unit: "leaf", value: 1 } }] },
        ],
        {
          text: "plus 2 sprigs and 2 leaves",
          amount: {
            terms: [
              { measure: { unit: "sprigs", value: 2 } },
              { measure: { unit: "leaves", value: 2 } },
            ],
          },
        },
      ),
    ).toEqual([
      { unit: "sprig", value: 3 },
      { unit: "leaf", value: 3 },
    ]);
  });
});
