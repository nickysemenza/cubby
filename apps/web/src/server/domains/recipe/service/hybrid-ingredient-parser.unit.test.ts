import type { WIngredient } from "@cubby/recipebridge/worker";
import { describe, expect, it, vi } from "vitest";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import type { IngredientBatchParseOutput } from "~/server/ai/policy/prompts/recipe-import";
import type { AiRunContext } from "~/server/ai/usage";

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
    expect(parsed[1]?.effective_amounts).toEqual([{ unit: "oz", value: 27 }]);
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

  it("parses Tartine glued fractions and baker's-% rows from cleaned text in Pass A", async () => {
    const parsed = await parseIngredientLinesHybrid([
      "212 g/11/2 cups Kamut flour",
      "21/4 t baking powder",
      "37 g/2 T plus 11/2 t Same-Day Poolish (page 58)",
      "WATER (850 g) | BAKER’S %: 85%",
      "Whole-grain Kamut flour | BAKER’S %: 60%",
      "LEAVEN (500 g) | 50%",
    ]);

    expect(parsed.map((line) => line.raw)).toEqual([
      "212 g/1 1/2 cups Kamut flour",
      "2 1/4 t baking powder",
      "37 g/2 T plus 1 1/2 t Same-Day Poolish (page 58)",
      "WATER (850 g)",
      "Whole-grain Kamut flour",
      "LEAVEN (500 g)",
    ]);
    expect(parsed.map((line) => line.items[0]?.name)).toEqual([
      "Kamut flour",
      "baking powder",
      "Same-Day Poolish",
      "WATER",
      "Whole-grain Kamut flour",
      "LEAVEN",
    ]);
    expect(parsed[0]?.effective_amounts).toEqual([
      { unit: "g", value: 212 },
      { unit: "cup", value: 1.5 },
    ]);
    expect(parsed[1]?.effective_amounts).toEqual([
      { unit: "tsp", value: 2.25 },
    ]);
    expect(parsed[2]?.effective_amounts).toEqual([
      { unit: "g", value: 37 },
      { unit: "tsp", value: 7.5 },
    ]);
    expect(parsed[3]?.effective_amounts).toEqual([{ unit: "g", value: 850 }]);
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

    expect(amounts[0]?.unit).toBe("cup");
    expect(amounts[0]?.value).toBeCloseTo(1.125, 4);
    expect(amounts[1]).toEqual({ unit: "oz", value: 29 });
  });
});
