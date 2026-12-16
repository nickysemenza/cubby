import {
  applySpendingClassificationReview,
  previewSpendingClassificationReview,
} from "~/domains/spending-category/server/repo/spending-classification-review";
import { spendingClassificationContract } from "~/domains/spending-category/spending-classification.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const spendingClassificationHandlers = implementOperationDomain(
  spendingClassificationContract,
  {
    preview: (context, input) =>
      previewSpendingClassificationReview(context.db, input.request),
    apply: (context, input) =>
      applySpendingClassificationReview(context, input),
  },
);
