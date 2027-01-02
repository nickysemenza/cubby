import type { ActorContext } from "@cubby/schemas/context";
import { testEntityId, testUserId } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";
import { writeReceipt, writeReceiptEntry } from "~/server/db/schema";

import { recordProductFoodEditReceipt } from "./food-edit-undo-record";
import {
  findStrandedPreparationDecisionLines,
  FOOD_EDIT_UNDO_SECTION,
  FOOD_EDIT_UNDO_TABLE,
  FOOD_EDIT_UNDO_VERSION,
  foodEditUndoReceiptMetaSchema,
  formatIngredientEditSummary,
  formatProductEditSummary,
  formatRecipeEditSummary,
  type RecipeUndoSnapshot,
} from "./food-edit-undo-types";

const baseRecipeSnapshot = (
  sections: RecipeUndoSnapshot["sections"],
): RecipeUndoSnapshot => ({
  recipe: {
    name: "Synthetic Grain Bowl",
    sourceType: null,
    sourceUrl: null,
    sourceLabel: null,
    cookbookId: null,
    cookbookSourceRecipeId: null,
    cookbookExtractionRevision: null,
    yield: null,
    servings: 2,
    tags: [],
    notes: null,
    isStaple: false,
    forkedFromRecipeId: null,
    defaultSubstituteIngredientId: null,
    activeMinutes: null,
    totalMinutes: null,
    meta: null,
  },
  sections,
});

describe("food edit undo summaries and decision checks", () => {
  it("formats product nutrition label deltas per 100 g", () => {
    const summary = formatProductEditSummary(
      ["labelNutrition"],
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 380 },
          source: null,
        },
      },
      {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
      },
    );
    expect(summary).toBe("Nutrition label (380 → 370 kcal / 100 g)");
  });

  it("formats ingredient and recipe edit summaries", () => {
    expect(
      formatIngredientEditSummary(["derivedFromIngredientId", "nutritionMode"]),
    ).toBe("Derived preparation · Nutrition mode");

    const before = baseRecipeSnapshot([]);
    const after: RecipeUndoSnapshot = {
      ...before,
      recipe: { ...before.recipe, servings: 4 },
    };
    expect(
      formatRecipeEditSummary(
        ["ingredients", "instructions", "servings"],
        before,
        after,
      ),
    ).toBe("Ingredients and steps · Servings (2 → 4)");
  });

  it("detects preparation decisions stranded by removed lines or options while allowing surviving lines", () => {
    const sectionId = "00000000-0000-4000-8000-000000000101";
    const keepLineId = "00000000-0000-4000-8000-000000000201";
    const addedLineId = "00000000-0000-4000-8000-000000000202";
    const parentLineId = "00000000-0000-4000-8000-000000000999";
    const ingId = testEntityId("ingredient", "synthetic-oat");
    const altIngId = testEntityId("ingredient", "synthetic-barley");

    const makeLine = (
      id: string,
      optionCount: number,
    ): RecipeUndoSnapshot["sections"][number]["ingredients"][number] => ({
      id,
      ingredientId: ingId,
      subRecipeId: null,
      amounts: [{ value: 100, unit: "g" }],
      rawLine: "100 g oats",
      modifier: null,
      parserVersion: null,
      optional: false,
      usage: null,
      form: null,
      densityQualifier: null,
      itemsRelation: null,
      quantity: null,
      parseQuality: null,
      retainedFraction: null,
      sortOrder: 0,
      options: Array.from({ length: optionCount }, (_, idx) => ({
        id: `00000000-0000-4000-8000-00000000030${idx + 1}`,
        sortOrder: idx,
        ingredientId: altIngId,
        subRecipeId: null,
        amounts: [{ value: 100, unit: "g" }],
        quantity: null,
        modifier: null,
      })),
    });

    const before = baseRecipeSnapshot([
      {
        id: sectionId,
        name: "Base",
        sortOrder: 0,
        instructions: [{ text: "Mix" }],
        ingredients: [makeLine(keepLineId, 1)],
      },
    ]);
    const after = baseRecipeSnapshot([
      {
        id: sectionId,
        name: "Base",
        sortOrder: 0,
        instructions: [{ text: "Mix" }],
        ingredients: [makeLine(keepLineId, 2), makeLine(addedLineId, 0)],
      },
    ]);

    // Surviving line with valid option index 1 is safe.
    expect(
      findStrandedPreparationDecisionLines(
        { [keepLineId]: { optionIndex: 1 } },
        before,
        after,
      ),
    ).toEqual([]);

    // Added line referenced directly or via nested sub-recipe path is stranded.
    expect(
      findStrandedPreparationDecisionLines(
        { [`${parentLineId}/${addedLineId}`]: { excluded: true } },
        before,
        after,
      ),
    ).toEqual([{ lineId: addedLineId, reason: "line_removed" }]);

    // Option index 2 on surviving line is stranded when `before` only had 1 option.
    expect(
      findStrandedPreparationDecisionLines(
        { [keepLineId]: { optionIndex: 2 } },
        before,
        after,
      ),
    ).toEqual([{ lineId: keepLineId, reason: "option_removed" }]);

    // Replacing alternative 1 with a different ingredient refuses Undo when selected.
    const thirdIngId = testEntityId("ingredient", "synthetic-millet");
    const afterSwappedAlt = baseRecipeSnapshot([
      {
        id: sectionId,
        name: "Base",
        sortOrder: 0,
        instructions: [{ text: "Mix" }],
        ingredients: [
          {
            ...makeLine(keepLineId, 1),
            options: [
              {
                id: "00000000-0000-4000-8000-000000000301",
                sortOrder: 0,
                ingredientId: thirdIngId,
                subRecipeId: null,
                amounts: [{ value: 100, unit: "g" }],
                quantity: null,
                modifier: null,
              },
            ],
          },
        ],
      },
    ]);
    expect(
      findStrandedPreparationDecisionLines(
        { [keepLineId]: { optionIndex: 1 } },
        before,
        afterSwappedAlt,
      ),
    ).toEqual([{ lineId: keepLineId, reason: "option_changed" }]);

    // A nested child line selecting optionIndex 2 must NOT check optionIndex against an ancestor sub-recipe line.
    const subRecipeId = testEntityId("recipe", "synthetic-sub");
    const childLineId = "00000000-0000-4000-8000-000000000401";
    const subParentLine: RecipeUndoSnapshot["sections"][number]["ingredients"][number] =
      {
        ...makeLine(keepLineId, 0),
        ingredientId: null,
        subRecipeId,
      };
    const subBefore = baseRecipeSnapshot([
      {
        id: sectionId,
        name: "Base",
        sortOrder: 0,
        instructions: [{ text: "Mix" }],
        ingredients: [subParentLine],
      },
    ]);
    expect(
      findStrandedPreparationDecisionLines(
        { [`${keepLineId}/${childLineId}`]: { optionIndex: 2 } },
        subBefore,
        subBefore,
      ),
    ).toEqual([]);
  });
});

describe("food edit undo receipt recording characterization", () => {
  it("records product food edit receipts with parseable metadata in after and snapshot in before", async () => {
    const inserted: Array<{ table: unknown; values: Record<string, unknown> }> =
      [];
    const tx = {
      rollback() {
        throw new Error("rollback");
      },
      insert: (table: unknown) => ({
        values: async (values: Record<string, unknown>) => {
          inserted.push({ table, values });
        },
      }),
    } as unknown as DrizzleTransaction;
    const actor: ActorContext = {
      channel: "web",
      userId: testUserId("synthetic-1"),
      deviceInstallId: null,
      oauthClientId: null,
      deviceId: null,
      runId: null,
    };
    const productId = testEntityId("product", "synthetic-oats");

    const receiptId = await recordProductFoodEditReceipt(tx, actor, {
      productId,
      beforeRow: {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 380 },
          source: null,
        },
        fdc_id: 1111,
        ingredientId: null,
      },
      afterRow: {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 370 },
          source: null,
        },
        fdc_id: 1111,
        ingredientId: null,
      },
      auditLogId: "00000000-0000-4000-8000-000000000888",
    });

    expect(receiptId).toBeTruthy();
    expect(inserted).toHaveLength(2);
    expect(inserted[0]!.table).toBe(writeReceipt);
    expect(inserted[0]!.values).toMatchObject({
      id: receiptId,
      recorderVersion: FOOD_EDIT_UNDO_VERSION,
      section: FOOD_EDIT_UNDO_SECTION,
      entityKind: "product",
      survivorId: productId,
      entryCount: 1,
    });

    expect(inserted[1]!.table).toBe(writeReceiptEntry);
    expect(inserted[1]!.values).toMatchObject({
      receiptId,
      tableName: FOOD_EDIT_UNDO_TABLE,
      op: "UPDATE",
    });

    const before = inserted[1]!.values.before as Record<string, unknown>;
    const after = inserted[1]!.values.after as Record<string, unknown>;

    const parsedMeta = foodEditUndoReceiptMetaSchema.safeParse(after);
    expect(parsedMeta.success).toBe(true);
    expect(parsedMeta.data).toEqual({
      version: FOOD_EDIT_UNDO_VERSION,
      entityKind: "product",
      entityId: productId,
      changedFields: ["labelNutrition"],
      summary: "Nutrition label (380 → 370 kcal / 100 g)",
      auditLogId: "00000000-0000-4000-8000-000000000888",
    });
    expect(before).toEqual({
      snapshot: {
        labelNutrition: {
          servingGrams: 100,
          nutrients: { kcal: 380 },
          source: null,
        },
      },
    });
    expect(after.snapshot).toEqual({
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 370 },
        source: null,
      },
    });
  });
});
