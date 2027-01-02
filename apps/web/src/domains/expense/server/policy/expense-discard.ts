import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";

const principal = expenseLineKindSchema.enum.principal;

/** A completed, standalone Product write-off can be recorded without a trade. */
export function isStandaloneExpenseDiscard(expense: {
  lineKind?: unknown;
  cost?: unknown;
  productQuantity?: unknown;
  productId?: unknown;
  purchaseId?: unknown;
  projectId?: unknown;
  future?: unknown;
}): boolean {
  return (
    expense.lineKind === principal &&
    (expense.cost === 0 || expense.cost === 0n) &&
    typeof expense.productQuantity === "number" &&
    Number.isFinite(expense.productQuantity) &&
    expense.productQuantity < 0 &&
    typeof expense.productId === "string" &&
    expense.productId.length > 0 &&
    expense.purchaseId == null &&
    expense.projectId == null &&
    (expense.future === false || expense.future === undefined)
  );
}
