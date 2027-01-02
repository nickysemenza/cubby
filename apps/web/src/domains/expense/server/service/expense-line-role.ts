import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import { expenseLineKindValues } from "@cubby/schemas/expense-line-kind";

import type {
  ExpenseLineRoleClassifier,
  ExpenseLineRoleEvidence,
} from "~/domains/expense/server/repo/line-role-classifier";
import {
  type DecisionChoiceResult,
  type DecisionPort,
  decisionChoiceFitsContext,
  runDecisionChoice,
} from "~/server/ai/decision-model";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import { PURCHASE_IMPORT_EXPENSE_LINE_ROLE_FEATURE } from "~/server/ai/policy/features";
import { expenseLineRoleRules } from "~/server/ai/policy/prompts/purchase-lines";
import type { AiRunContext } from "~/server/ai/usage";

const roleChoices = expenseLineKindValues.filter(
  (lineKind): lineKind is Exclude<ExpenseLineKind, "unclassified"> =>
    lineKind !== "unclassified",
);

/** The calibrated decision must be concrete and high confidence to persist. */
function acceptExpenseLineRole(result: DecisionChoiceResult): ExpenseLineKind {
  if (result.confidence !== "high" || result.selectedIndex === null) {
    return "unclassified";
  }
  return roleChoices[result.selectedIndex] ?? "unclassified";
}

/** The classifier Expense writes take; `port` replaces only the decision provider. */
export const expenseLineRoleClassifier =
  (port?: DecisionPort): ExpenseLineRoleClassifier =>
  (db, actor, evidence) =>
    decideExpenseLineRole(
      evidence,
      {
        db,
        ...aiCallOwner(actor),
        operation: "expense.create.line-role",
      },
      port,
    );

/** Shared call seam lets tests replace only the decision provider. */
export async function decideExpenseLineRole(
  evidence: ExpenseLineRoleEvidence,
  usage: AiRunContext,
  port?: DecisionPort,
): Promise<ExpenseLineKind> {
  const subject = JSON.stringify({
    name: evidence.name,
    amount: evidence.cost,
    notes: evidence.notes,
  });
  const prompt = {
    subject,
    rules: expenseLineRoleRules,
    choices: roleChoices,
    allowNone: true,
  };
  if (!decisionChoiceFitsContext(prompt)) {
    throw new Error(
      "Expense receipt-role evidence exceeds the decision context bound.",
    );
  }
  const result = await runDecisionChoice({
    feature: PURCHASE_IMPORT_EXPENSE_LINE_ROLE_FEATURE,
    ...prompt,
    usage,
    port,
  });
  return acceptExpenseLineRole(result);
}
