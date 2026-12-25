import { sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { financialAccount, financialTransaction } from "~/server/db/schema";

/**
 * Per-leg facts that decide whether a financial transaction may evidence a
 * Ledger Transfer. Select them from `financialTransaction` joined to its
 * `financialAccount`; `transferEvidenceLegProblem` reads them.
 */
export const transferEvidenceLegFields = {
  status: financialTransaction.status,
  accountShortcode: financialAccount.shortcode,
  accountDeletedAt: financialAccount.deletedAt,
  bookingLineCount: sql<number>`(SELECT count(*)::int FROM "Expense" booked_expense WHERE booked_expense."bookingTransactionCode" = "FinancialTransaction".shortcode AND ${notDeleted("booked_expense")})`,
  allocationCount: sql<number>`(
        SELECT count(*)::int FROM "FinancialTransactionAllocation" allocation
        WHERE allocation."transactionId" = "FinancialTransaction".id
          AND ${notDeleted("allocation")}
      )`,
};

type TransferEvidenceLeg = Pick<
  typeof financialTransaction.$inferSelect,
  "status"
> & {
  accountShortcode: string;
  accountDeletedAt: Date | null;
  bookingLineCount: number;
  allocationCount: number;
};

const transferEvidenceStatuses: readonly TransferEvidenceLeg["status"][] = [
  "observed",
  "pending",
  "posted",
];

/** Why a leg cannot evidence a transfer, as a clause after its shortcode. */
export const transferEvidenceLegProblem = (
  leg: TransferEvidenceLeg,
): string | null =>
  leg.accountDeletedAt !== null
    ? `is on deleted account ${leg.accountShortcode}`
    : !transferEvidenceStatuses.includes(leg.status)
      ? `is ${leg.status}; only observed, pending, or posted transactions can evidence a transfer`
      : leg.allocationCount > 0
        ? `has ${leg.allocationCount} live allocation(s) to a Purchase; remove them before using it as transfer evidence`
        : leg.bookingLineCount > 0
          ? `has ${leg.bookingLineCount} live booked Expense(s); review the booked spending conversion before using it as transfer evidence`
          : null;
