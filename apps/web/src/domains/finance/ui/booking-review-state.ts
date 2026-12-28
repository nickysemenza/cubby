import { fieldValueOf } from "@cubby/schemas/field-envelope";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";

/** Whether a transaction still has spending or income to record as an Expense. */
export function expectsBookingReview(
  transaction: DetailRecordOf<"financialTransaction">,
) {
  const coverage = fieldValueOf(transaction.fields.coverage);
  return (
    (coverage !== null && ["missing", "partial"].includes(coverage.booking)) ||
    (transaction.kind === "income" &&
      transaction.amount < 0 &&
      transaction.allocations.length === 0)
  );
}

/** Whether a recorded booking can still move to another purchase or a transfer. */
export function allowsBookingCorrection(
  transaction: DetailRecordOf<"financialTransaction">,
) {
  return (
    fieldValueOf(transaction.fields.coverage)?.booking === "recorded" &&
    !transaction.ledgerTransferId
  );
}

/** Whether a transaction, such as a transfer, is never recorded as an Expense. */
export function bookingNotNeeded(
  transaction: DetailRecordOf<"financialTransaction">,
) {
  return (
    fieldValueOf(transaction.fields.coverage)?.booking === "not_applicable"
  );
}
