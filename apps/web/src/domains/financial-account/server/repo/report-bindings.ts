import { accountReviewSummary } from "~/domains/financial-account/server/repo/report-summary";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "financialAccount.review-summary": reportBuilder(accountReviewSummary),
};
