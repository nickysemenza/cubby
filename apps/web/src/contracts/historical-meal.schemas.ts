import { plainDate } from "@cubby/schemas/base-entity";
import { externalIdInput } from "@cubby/schemas/external-id";
import {
  ingredientShortcode,
  ledgerPartyShortcode,
  mealShortcode,
  productShortcode,
  recipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  mealFoodAmount,
  mealIntakeIntent,
  saveMealFoodInput,
} from "@cubby/schemas/meal";
import { mealTypeSchema } from "@cubby/schemas/meal-classification";
import { mealRecipeInput } from "@cubby/schemas/meal-fields";
import {
  mealSourceEvidence,
  mealSourceProvenance,
  sourceRowIdentity,
} from "@cubby/schemas/meal-source";
import { measureEstimate, nutritionEstimate } from "@cubby/schemas/nutrition";
import { z } from "zod";

const productExternalId = externalIdInput
  .pick({ source: true, kind: true, externalId: true })
  .extend({ externalId: externalIdInput.shape.externalId.max(200) })
  .strict();

const food = z.discriminatedUnion("sourceKind", [
  saveMealFoodInput.options[0]
    .pick({ sourceKind: true, amount: true, isEstimate: true })
    .extend({ productId: productShortcode })
    .strict(),
  z.strictObject({
    sourceKind: z.literal("productExternalId"),
    identifier: productExternalId,
    amount: mealFoodAmount,
    isEstimate: z.boolean().default(false),
  }),
  saveMealFoodInput.options[1]
    .pick({
      sourceKind: true,
      ingredientId: true,
      amount: true,
      isEstimate: true,
    })
    .strict(),
  saveMealFoodInput.options[2]
    .pick({ sourceKind: true, amount: true, isEstimate: true })
    .strict(),
  mealRecipeInput
    .pick({ recipeId: true, scale: true, estimatedYieldGrams: true })
    .extend({ sourceKind: z.literal("recipe"), amount: mealFoodAmount })
    .strict(),
]);

const row = sourceRowIdentity
  .pick({ rowKey: true })
  .extend({
    evidence: mealSourceEvidence,
    food,
    decision: z
      .enum(["add", "skip"])
      .optional()
      .describe(
        "After reviewing an overlap, add a distinct serving or skip this source row.",
      ),
  })
  .refine(
    (row) =>
      row.food.sourceKind !== "manual" || row.evidence.nutrients !== undefined,
    {
      path: ["evidence", "nutrients"],
      message: "Manual foods require at least one reported nutrient.",
    },
  );

const slot = z.strictObject({
  date: plainDate,
  mealType: mealTypeSchema,
  targetMealId: mealShortcode
    .optional()
    .describe(
      "Explicitly append to an eligible existing meal shown in preview. Omit to reuse an eligible source-owned meal or create a meal after overlap review.",
    ),
  rows: z.array(row).min(1).max(64),
});

export const historicalMealBatchInput = sourceRowIdentity
  .pick({ source: true })
  .extend({
    memberId: ledgerPartyShortcode,
    slots: z.array(slot).min(1).max(32),
  })
  .superRefine(({ slots }, ctx) => {
    const rows = slots.flatMap((slot) => slot.rows);
    if (rows.length > 64)
      ctx.addIssue({
        code: "custom",
        path: ["slots"],
        message: "A batch can contain up to 64 rows.",
      });
    if (new Set(rows.map((row) => row.rowKey)).size !== rows.length)
      ctx.addIssue({
        code: "custom",
        path: ["slots"],
        message: "Row keys must be unique within the batch.",
      });
    if (
      new Set(slots.map((slot) => `${slot.date}:${slot.mealType}`)).size !==
      slots.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["slots"],
        message: "Group rows for the same date and meal slot together.",
      });
  });

const previewToken = z.string().regex(/^[a-f0-9]{64}$/u);
export const applyHistoricalMealBatchInput =
  historicalMealBatchInput.safeExtend({ previewToken });

const sourceReference = z.discriminatedUnion("sourceKind", [
  z.object({
    sourceKind: z.literal("product"),
    id: productShortcode,
    name: z.string(),
  }),
  z.object({
    sourceKind: z.literal("ingredient"),
    id: ingredientShortcode,
    name: z.string(),
  }),
  z.object({
    sourceKind: z.literal("recipe"),
    id: recipeShortcode,
    name: z.string(),
  }),
]);

const existingEntry = z.object({
  label: z.string(),
  amount: mealFoodAmount.nullable(),
  intakeIntent: mealIntakeIntent.nullable(),
  nutrients: mealSourceEvidence.shape.nutrients,
});

export const historicalMealBatchOut = z.object({
  outcome: z.enum(["preview", "applied", "blocked", "stale_preview"]),
  previewToken,
  slots: z.array(
    z.object({
      date: plainDate,
      mealType: mealTypeSchema,
      targetMealId: mealShortcode.nullable(),
      existing: z.array(
        z.object({
          mealId: mealShortcode,
          name: z.string().nullable(),
          canAppend: z.boolean(),
          hasOtherEaters: z.boolean(),
          hasPlansOrSharedPreparation: z.boolean(),
          entries: z.array(existingEntry),
        }),
      ),
      rows: z.array(
        z.object({
          incoming: row,
          reference: sourceReference.nullable(),
          recordedEvidence: mealSourceProvenance
            .optional()
            .describe(
              "Original receipt evidence returned only in an authorized preview.",
            ),
          contribution: z
            .object({
              nutrition: nutritionEstimate,
              weight: measureEstimate,
              batchShare: measureEstimate,
            })
            .nullable()
            .describe(
              "Diary contribution from the current catalog or manual totals. Compare with the incoming evidence.",
            ),
          warnings: z.array(z.string()),
          status: z.enum([
            "ready",
            "applied",
            "already_applied",
            "skipped",
            "overlap",
            "changed_source",
            "changed_entry",
            "deleted_entry",
            "invalid_reference",
            "invalid_portion",
            "ineligible_meal",
            "future_date",
            "invalid_time",
          ]),
          detail: z.string().optional(),
          mealId: mealShortcode.nullable(),
        }),
      ),
    }),
  ),
});

export type HistoricalMealBatchInput = z.output<
  typeof historicalMealBatchInput
>;
export type HistoricalMealBatchOut = z.output<typeof historicalMealBatchOut>;
