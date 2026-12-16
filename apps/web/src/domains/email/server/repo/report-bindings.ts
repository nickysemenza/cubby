import { emailReviewReport } from "~/domains/email/server/repo/report-email";
import { emailOperatorReport } from "~/domains/email/server/repo/report-email-operator";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "email.review": reportBuilder(emailReviewReport),
  "email.operator": reportBuilder(emailOperatorReport),
};
