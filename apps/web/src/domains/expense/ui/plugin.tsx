import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { lazy, Suspense } from "react";

import { receiptInvestigationActions } from "~/domains/browser-companion/ui/receipt-investigation";
import {
  detailSlot,
  headerAction,
  listSlotsFrom,
  named,
  sectionAction,
} from "~/domains/plugin-helpers";
import {
  EXPENSE_MARK_PURCHASED_READ_FIELDS,
  EXPENSE_RECEIVE_READ_FIELDS,
} from "~/entity/actions/action-read-fields";
import {
  defineEntityAction,
  lazyEntityActionModule,
} from "~/entity/actions/entity-action-definition";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

const ExpenseProjectField = lazy(() =>
  named(import("./detail-field-renderers"), "ExpenseProjectField"),
);
const ExpenseCategoryField = lazy(() =>
  named(import("./detail-field-renderers"), "ExpenseCategoryField"),
);

const expenseList = listSlotsFrom(() =>
  import("./list-slots").then((m) => m.expenseListSlots),
);

const receive = lazyEntityActionModule(
  () => import("./receive-expense-action"),
);
const tracker = lazyEntityActionModule(
  () => import("~/domains/task/ui/tracker-entity-actions"),
);

export const plugin = defineEntityWebPlugin("expense")({
  detailSlots: {
    settlement: detailSlot<"expense">(
      () => named(import("./expense-settlement-body"), "ExpenseSettlement"),
      (expense) => fieldValueOf(expense.fields.purchaseId) !== null,
    ),
  },
  listSlots: {
    calendar: expenseList("calendar"),
    analytics: expenseList("analytics"),
  },
  headerAction: headerAction<"expense">(() =>
    named(import("./section-actions"), "ExpenseHeaderActions"),
  ),
  sectionActions: {
    splitExpense: sectionAction(() =>
      named(import("./section-actions"), "SplitExpenseAction"),
    ),
    receiveExpense: sectionAction(() =>
      named(import("./section-actions"), "ReceiveExpenseAction"),
    ),
  },
  reviewEditors: {
    spendingCategoryId: lazy(() =>
      named(import("./detail-field-renderers"), "ExpenseCategoryReview"),
    ),
  },
  detailFieldRenderers: {
    "expense-spending-category": implemented((expense) => ({
      value: (
        <Suspense fallback={null}>
          <ExpenseCategoryField expense={expense} />
        </Suspense>
      ),
    })),
    "expense-project": implemented((expense) => ({
      value: (
        <Suspense fallback={null}>
          <ExpenseProjectField expense={expense} />
        </Suspense>
      ),
    })),
  },
  entityActions: [
    ...receiptInvestigationActions("expense"),
    defineEntityAction({
      verb: "receive",
      entities: ["expense"],
      arity: "single",
      surfaces: ["row", "inspector", "detail"],
      group: "primary",
      priority: 45,
      readFields: EXPENSE_RECEIVE_READ_FIELDS,
      ...receive((m) => m.useReceiveExpenseAction),
    }),
    defineEntityAction({
      readFields: EXPENSE_MARK_PURCHASED_READ_FIELDS,
      verb: "markPurchased",
      entities: ["expense"],
      arity: "single",
      surfaces: ["row", "inspector", "detail"],
      group: "primary",
      priority: 50,
      ...tracker((m) => m.useMarkExpensePurchasedAction),
    }),
  ],
});
