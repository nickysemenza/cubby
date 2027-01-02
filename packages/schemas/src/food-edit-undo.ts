import { z } from "zod";

import { diaryHistorySubject } from "./diary";

export const FOOD_EDIT_UNDO_SECTION = "food-edit-undo" as const;

const foodEditUndoConflictKind = z
  .enum([
    "newer_edit",
    "value_changed",
    "missing_target",
    "preparation_decision",
    "derivation_conflict",
  ])
  .meta({ id: "FoodEditUndoConflictKind" });

const foodEditUndoConflictEntity = z
  .enum(["product", "ingredient", "recipe", "meal", "cookbook"])
  .meta({ id: "FoodEditUndoConflictEntity" });

const foodEditUndoConflict = z
  .object({
    kind: foodEditUndoConflictKind,
    detail: z.string(),
    entity: foodEditUndoConflictEntity.optional(),
    id: z.string().optional(),
    label: z.string().nullable().optional(),
    changedAt: z.iso.datetime().optional(),
    blockingReceiptId: z.uuid().optional(),
    fields: z.array(z.string()).optional(),
  })
  .meta({ id: "FoodEditUndoConflict" });
export type FoodEditUndoConflict = z.infer<typeof foodEditUndoConflict>;

const foodEditUndoRecalculation = z
  .object({
    status: z.enum(["fresh", "pending"]),
    pendingRecipeCount: z.number().int().nonnegative(),
    pendingMealRecipeCount: z.number().int().nonnegative(),
    message: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
  })
  .meta({ id: "FoodEditUndoRecalculation" });
export type FoodEditUndoRecalculation = z.infer<
  typeof foodEditUndoRecalculation
>;

export const latestFoodEditUndoInput = z
  .object({
    subject: diaryHistorySubject,
  })
  .meta({ id: "LatestFoodEditUndoInput" });

export const foodEditUndoStatusOut = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("none"),
      subject: diaryHistorySubject,
    }),
    z.object({
      status: z.literal("undoable"),
      subject: diaryHistorySubject,
      receiptId: z.uuid(),
      createdAt: z.iso.datetime(),
      summary: z.string(),
      changedFields: z.array(z.string()),
      recalculation: foodEditUndoRecalculation,
    }),
    z.object({
      status: z.literal("already_undone"),
      subject: diaryHistorySubject,
      receiptId: z.uuid(),
      createdAt: z.iso.datetime(),
      undoneAt: z.iso.datetime(),
      summary: z.string(),
      recalculation: foodEditUndoRecalculation,
    }),
    z.object({
      status: z.literal("blocked"),
      subject: diaryHistorySubject,
      receiptId: z.uuid(),
      createdAt: z.iso.datetime(),
      summary: z.string(),
      reason: z.string(),
      conflicts: z.array(foodEditUndoConflict),
    }),
  ])
  .meta({ id: "FoodEditUndoStatusOut" });
export type FoodEditUndoStatusOut = z.infer<typeof foodEditUndoStatusOut>;

export const undoFoodEditInput = z
  .object({
    subject: diaryHistorySubject,
    receiptId: z.uuid(),
  })
  .meta({ id: "UndoFoodEditInput" });
export type UndoFoodEditInput = z.infer<typeof undoFoodEditInput>;

export const undoFoodEditOut = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("undone"),
      subject: diaryHistorySubject,
      receiptId: z.uuid(),
      alreadyUndone: z.boolean(),
      summary: z.string(),
      recalculation: foodEditUndoRecalculation,
    }),
    z.object({
      status: z.literal("refused"),
      subject: diaryHistorySubject,
      receiptId: z.uuid(),
      reason: z.string(),
      conflicts: z.array(foodEditUndoConflict),
    }),
  ])
  .meta({ id: "UndoFoodEditOut" });
export type UndoFoodEditOut = z.infer<typeof undoFoodEditOut>;

export const retryFoodEditRecalculationInput = z
  .object({
    subject: diaryHistorySubject,
  })
  .meta({ id: "RetryFoodEditRecalculationInput" });

export const retryFoodEditRecalculationOut = z
  .object({
    subject: diaryHistorySubject,
    recomputedRecipes: z.number().int().nonnegative(),
    recomputedMealRecipes: z.number().int().nonnegative(),
    recalculation: foodEditUndoRecalculation,
  })
  .meta({ id: "RetryFoodEditRecalculationOut" });
export type RetryFoodEditRecalculationOut = z.infer<
  typeof retryFoodEditRecalculationOut
>;
