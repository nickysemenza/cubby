import { and, isNull, lt, sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import {
  expenseCostDollarsSql,
  plannedExpense,
} from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense } from "~/server/db/schema";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

export const plannedExpenseWorkSource = recordWorkSource({
  id: "expense-past-due-plan",
  entity: "expense",
  family: "reconciliation",
  executor: "human",
  inputLabel: "Planned expenses past their dates",
  reason:
    "Check whether this expense occurred and record it or update the plan.",
  read: () => ({
    from: expense,
    eligible: and(
      notDeleted(expense),
      plannedExpense(),
      // Standalone plans have no receipt or bank authority to disclose.
      isNull(expense.purchaseId),
      isNull(expense.bookingTransactionCode),
      lt(expense.date, householdLocalDate()),
    ),
    columns: {
      id: sql`${expense.shortcode}`,
      name: sql`${expense.name}`,
      amount: expenseCostDollarsSql(),
      date: sql`${expense.date}`,
      shared: true,
    },
  }),
});
