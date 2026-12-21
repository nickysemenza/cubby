import {
  applySpendingClassificationReview,
  previewSpendingClassificationReview,
} from "~/domains/spending-category/server/repo/spending-classification-review";
import {
  unconfirmedExpenses,
  unconfirmedSellers,
} from "~/domains/spending-category/server/repo/unconfirmed-categories";
import { spendingClassificationContract } from "~/domains/spending-category/spending-classification.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const spendingClassificationHandlers = implementOperationDomain(
  spendingClassificationContract,
  {
    preview: (context, input) =>
      previewSpendingClassificationReview(context.db, input.request),
    unconfirmedSellers: (context, input) =>
      unconfirmedSellers(context.db, input),
    unconfirmedExpenses: (context, input) =>
      unconfirmedExpenses(context.db, input),
    apply: (context, input) =>
      applySpendingClassificationReview(context, input),
  },
);
