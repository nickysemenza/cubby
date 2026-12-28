import { financialTransactionOperatorReport } from "~/domains/financial-transaction/server/repo/report-financial-transaction-operator";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "financialTransaction.operator": reportBuilder(
    financialTransactionOperatorReport,
  ),
};
