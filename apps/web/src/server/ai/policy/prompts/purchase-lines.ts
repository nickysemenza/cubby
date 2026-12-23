import {
  expenseLineKindValues,
  EXPENSE_LINE_ROLE_RULES,
} from "@cubby/schemas/expense-line-kind";
import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";

import type { DecisionChoicePrompt } from "~/server/ai/policy/decision-choice";

const lineDecisionSubject = (line: ExtractedPurchaseLine) =>
  JSON.stringify({
    title: line.title,
    amount: line.amount,
    extractedLineKind: line.lineKind,
    quantity: line.quantity ?? null,
    sku: line.sku ?? null,
    seller: line.seller ?? null,
    productUrl: line.productUrl ?? null,
  });

export const expenseLineRoleRules = EXPENSE_LINE_ROLE_RULES;

export const expenseLineRoleChoices = expenseLineKindValues.filter(
  (value) => value !== "unclassified",
);

export function expenseLineRolePrompt(
  line: ExtractedPurchaseLine,
): DecisionChoicePrompt {
  return {
    subject: lineDecisionSubject(line),
    rules: expenseLineRoleRules,
    choices: expenseLineRoleChoices,
    allowNone: true,
  };
}
