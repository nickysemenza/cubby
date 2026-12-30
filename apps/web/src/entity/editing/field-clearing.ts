import type { Entity } from "@cubby/schemas/entity";
import {
  canClearExpenseDate,
  EXPENSE_DATE_REQUIRED_MESSAGE,
} from "@cubby/schemas/expense-fields";
import { z } from "zod";

const expenseCostSchema = z.number().nullish();

/** Storage nullability permits clearing; domain rules can narrow it. */
export function fieldClearing(
  entity: Entity,
  key: string,
  nullable: boolean,
  cost?: unknown,
) {
  const expenseDate = entity === "expense" && key === "date";
  const clearable =
    nullable &&
    (!expenseDate ||
      canClearExpenseDate(expenseCostSchema.safeParse(cost).data));
  return {
    clearable,
    clearLabel: expenseDate ? "Date unknown" : "Clear",
    // "Date unknown" is a domain state; a plain clear is the picker's ×.
    namedClear: expenseDate,
    clearDisabledReason:
      expenseDate && !clearable ? EXPENSE_DATE_REQUIRED_MESSAGE : undefined,
  };
}

const expenseCostProjection = z.object({ cost: expenseCostSchema });

export function recordFieldClearing(
  entity: Entity,
  key: string,
  nullable: boolean,
  record: unknown,
) {
  const cost =
    nullable && entity === "expense" && key === "date"
      ? expenseCostProjection.safeParse(record).data?.cost
      : undefined;
  return fieldClearing(entity, key, nullable, cost);
}
