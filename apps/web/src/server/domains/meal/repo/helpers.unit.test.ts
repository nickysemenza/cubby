import {
  NUTRITION_TOTALS_CALCULATION_VERSION,
  buildNutrition,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import type {
  RecipeDecisions,
  StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  effectiveMealRecipeTotals,
  needsLiveDecisionTotals,
  rollupMealTotals,
} from "./helpers";

const complete = (lower: number): MeasureEstimate => ({
  status: "complete",
  lower,
  upper: null,
  coverage: { covered: 1, total: 1 },
});

const stored = (kcal: number): StoredRecipeTotals => ({
  calculationVersion: NUTRITION_TOTALS_CALCULATION_VERSION,
  cost: complete(kcal / 100),
  nutrition: buildNutrition((key) =>
    key === "kcal"
      ? complete(kcal)
      : { status: "unavailable", reason: "no_data" },
  ),
});

const recipeTotals = stored(800);
const adjustedTotals = stored(600);
const computedAt = new Date("2026-01-01T00:00:00Z");
const excluded: RecipeDecisions = { "line-a": { excluded: true } };
const expandOnly: RecipeDecisions = { "line-b": { subRecipeMode: "expand" } };
const onHandOnly: RecipeDecisions = { "line-b": { subRecipeMode: "on_hand" } };

const occurrence = (
  overrides: Partial<Parameters<typeof effectiveMealRecipeTotals>[0]> = {},
) => ({
  decisions: excluded,
  decisionTotals: adjustedTotals,
  decisionTotalsComputedAt: computedAt,
  recipe: { totals: recipeTotals, totalsComputedAt: computedAt },
  ...overrides,
});

describe("effective planned recipe totals", () => {
  it("keeps published legacy decision totals visible until catch-up publishes a replacement", () => {
    const { calculationVersion: _, ...legacy } = adjustedTotals;
    const entry = occurrence({ decisionTotals: legacy });
    expect(effectiveMealRecipeTotals(entry).totals).toBe(legacy);
    expect(needsLiveDecisionTotals(entry)).toBe(false);
    const totals = rollupMealTotals([
      {
        ...entry,
        deletedAt: null,
        scale: 1,
        recipe: { ...entry.recipe, deletedAt: null },
      },
    ]);
    expect(totals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 600,
    });
  });

  it("prefers stored decision totals while decisions affect totals", () => {
    expect(effectiveMealRecipeTotals(occurrence())).toEqual({
      totals: adjustedTotals,
      computedAt,
    });
    expect(needsLiveDecisionTotals(occurrence())).toBe(false);
  });

  it("falls back to recipe totals when decisions do not affect totals", () => {
    const entry = occurrence({ decisions: expandOnly, decisionTotals: null });
    expect(effectiveMealRecipeTotals(entry).totals).toBe(recipeTotals);
    expect(needsLiveDecisionTotals(entry)).toBe(false);
  });

  it("treats subRecipeMode on_hand as totals-affecting", () => {
    const entry = occurrence({ decisions: onHandOnly, decisionTotals: null });
    expect(effectiveMealRecipeTotals(entry).totals).toBeNull();
    expect(needsLiveDecisionTotals(entry)).toBe(true);
  });

  it("keeps a substitution pending until the drain publishes its own totals", () => {
    const entry = occurrence({
      decisions: {
        "line-a": {
          substituteIngredientId: testShortcode("ingredient", "substitute"),
        },
      },
      decisionTotals: null,
      decisionTotalsComputedAt: null,
    });
    const totals = rollupMealTotals([
      {
        ...entry,
        deletedAt: null,
        scale: 1,
        recipe: { ...entry.recipe, deletedAt: null },
      },
    ]);
    expect(totals.nutrition.kcal).toMatchObject({
      status: "pending",
    });
    expect(needsLiveDecisionTotals(entry)).toBe(true);
  });

  it("keeps batch totals pending until a product choice can be applied", () => {
    const entry = occurrence({
      decisions: {
        "line-a": { productId: testShortcode("product", "batch-choice") },
      },
      decisionTotals: null,
      decisionTotalsComputedAt: null,
    });
    expect(effectiveMealRecipeTotals(entry)).toEqual({
      totals: null,
      computedAt: null,
    });
    expect(needsLiveDecisionTotals(entry)).toBe(true);
  });

  it("reads stale stored decision totals as stale", () => {
    const entry = occurrence({ decisionTotalsComputedAt: null });
    expect(effectiveMealRecipeTotals(entry)).toEqual({
      totals: adjustedTotals,
      computedAt: null,
    });
    expect(needsLiveDecisionTotals(entry)).toBe(false);
    const rolled = rollupMealTotals([
      {
        ...entry,
        deletedAt: null,
        scale: 1,
        recipe: { ...entry.recipe, deletedAt: null },
      },
    ]);
    expect(rolled.stale).toBe(true);
    expect(rolled.nutrition.kcal).toMatchObject({ lower: 600 });
  });

  it("rolls up decision-adjusted totals into meal totals", () => {
    const rolled = rollupMealTotals([
      {
        ...occurrence(),
        deletedAt: null,
        scale: 1,
        recipe: { ...occurrence().recipe, deletedAt: null },
      },
    ]);
    expect(rolled.nutrition.kcal).toMatchObject({ lower: 600 });
  });
});
