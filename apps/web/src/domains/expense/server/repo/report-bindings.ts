import { expenseSettlementReport } from "~/domains/expense/server/repo/report-expense-settlement";
import { expenseAttributionSummary } from "~/domains/expense/server/repo/report-summary";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "expense.attribution-summary": reportBuilder(expenseAttributionSummary),
  "expense.settlement": reportBuilder(expenseSettlementReport),
};
