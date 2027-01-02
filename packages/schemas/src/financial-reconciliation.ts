import { z } from "zod";
import { money } from "./money";

const financialReconciliationStatus = z.enum([
  "unknown",
  "pending",
  "partly_settled",
  "match",
  "mismatch",
]);

/**
 * The reconciliation numbers, as a field map so other contract modules can
 * restate this shape without copying individual fields.
 *
 * Exported because `problems.ts` reports the same figures on its own detector
 * rows and used to hand-copy them, silently dropping every `.finite()` guard
 * below. Sharing the map is what keeps that from happening again.
 */
const financialReconciliationFields = {
  transactionCount: z.number().int().nonnegative(),
  postedTransactionCount: z.number().int().nonnegative(),
  outstandingTransactionCount: z.number().int().nonnegative(),
  postedTotal: money.finite(),
  projectedTotal: money.finite(),
  /** Incurred expenses less verified posted allocations. Null when pricing is incomplete. */
  expectedRemainder: money.finite().nullable(),
  /** Posted refund evidence only; negative under the settlement sign convention. */
  postedRefundTotal: money.finite(),
};

export const financialReconciliationSummary = z.object({
  status: financialReconciliationStatus,
  /** Unallocated bank evidence included within the remainder. */
  pendingShipmentAmount: money.finite().positive().optional(),
  /** Live linked entries backed by payment evidence. Expected entries are projections. */
  bankTransactionCount: z.number().int().nonnegative().optional(),
  /**
   * Set only when a linked transaction's allocations conflict with it: the part
   * of `postedTotal` that `delta` and `expectedRemainder` leave out. 0 when the
   * conflicting transaction has not posted.
   */
  unverifiedPostedTotal: money.finite().optional(),
  ...financialReconciliationFields,
  /** Difference against linked bank evidence, when comparable. */
  delta: money.finite().nullable(),
});
export type FinancialReconciliationSummary = z.infer<
  typeof financialReconciliationSummary
>;
