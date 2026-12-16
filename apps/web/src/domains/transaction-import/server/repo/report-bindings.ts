import { sourceTransactionRecordOperatorReport } from "~/domains/transaction-import/server/repo/report-source-record-operator";
import { importReconciliationSummary } from "~/domains/transaction-import/server/repo/report-summary";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

/** Bindings for Transaction imports and the Source transaction records they carry. */
export const reportBindings = {
  "transactionImport.reconciliation-summary": reportBuilder(
    importReconciliationSummary,
  ),
  "sourceTransactionRecord.operator": reportBuilder(
    sourceTransactionRecordOperatorReport,
  ),
};
