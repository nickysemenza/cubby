import {
  financialTransactionSettlementViolation,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction-fields";
import type { FinancialTransactionId } from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, inArray, sql } from "drizzle-orm";

import { allocationSetViolation } from "~/domains/financial-transaction/server/policy/allocation-set";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

export type TransactionKindChangeCheck = {
  id: FinancialTransactionId;
  nextKind: FinancialTransactionKind;
  /** Optional replacement amount in minor units when the same write also changes amount. */
  nextAmountMinor?: bigint;
};

const isSettlementKind = (kind: FinancialTransactionKind): boolean =>
  purchaseSettlementKinds.some((allowed) => allowed === kind);

/**
 * Returns the first violation for reclassifying existing `FinancialTransaction`
 * rows outside `updateFinancialTransactions`, or `null` when all checks pass.
 * Refuses moving an allocated or booked charge to a non-settlement kind and
 * enforces settlement sign and allocation set rules on settlement kinds.
 */
export async function transactionKindChangeViolation(
  tx: Database,
  checks: readonly TransactionKindChangeCheck[],
): Promise<{ id: FinancialTransactionId; message: string } | null> {
  if (checks.length === 0) return null;
  const q = repositoryQueries(tx);
  const ids = [...new Set(checks.map((check) => check.id))];

  const [rows, allocations] = await Promise.all([
    q
      .select({
        id: financialTransaction.id,
        shortcode: financialTransaction.shortcode,
        kind: financialTransaction.kind,
        amount: financialTransaction.amount,
      })
      .from(financialTransaction)
      .where(
        and(
          inArray(financialTransaction.id, ids),
          notDeleted(financialTransaction),
        ),
      ),
    q
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: financialTransactionAllocation.purchaseId,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, ids),
          notDeleted(financialTransactionAllocation),
        ),
      ),
  ]);

  const rowById = new Map(rows.map((row) => [row.id, row]));
  const allocationsByTxId = new Map<
    FinancialTransactionId,
    { purchaseId: string; amountMinor: bigint }[]
  >();
  for (const slice of allocations) {
    const list = allocationsByTxId.get(slice.transactionId);
    if (list) list.push(slice);
    else allocationsByTxId.set(slice.transactionId, [slice]);
  }

  const nonSettlementCodes = [
    ...new Set(
      checks.flatMap((check) => {
        if (isSettlementKind(check.nextKind)) return [];
        const row = rowById.get(check.id);
        return row ? [row.shortcode] : [];
      }),
    ),
  ];

  const bookedCodes = new Set(
    nonSettlementCodes.length > 0
      ? (
          await q
            .selectDistinct({ code: expense.bookingTransactionCode })
            .from(expense)
            .where(
              and(
                sql`${expense.bookingTransactionCode} = ANY(${textArrayParam(nonSettlementCodes)})`,
                notDeleted(expense),
              ),
            )
        ).flatMap((row) => (row.code ? [row.code] : []))
      : [],
  );

  for (const check of checks) {
    const row = rowById.get(check.id);
    if (!row) continue;
    const slices = allocationsByTxId.get(row.id) ?? [];
    const nextAmountMinor = check.nextAmountMinor ?? row.amount;

    if (!isSettlementKind(check.nextKind)) {
      const hasAllocation = slices.length > 0;
      const hasBooking = bookedCodes.has(row.shortcode);
      if (hasAllocation && hasBooking) {
        return {
          id: row.id,
          message:
            "This transaction is allocated to a Purchase and has live booked Expenses. Remove its Purchase allocations and review its booked Expenses before changing it to a non-settlement kind.",
        };
      }
      if (hasAllocation) {
        return {
          id: row.id,
          message:
            "This transaction is allocated to a Purchase. Remove its Purchase allocations before changing it to a non-settlement kind.",
        };
      }
      if (hasBooking) {
        return {
          id: row.id,
          message:
            "This transaction has live booked Expenses. Review its booked Expenses before changing it to a non-settlement kind.",
        };
      }
      continue;
    }

    const settlementViolation = financialTransactionSettlementViolation({
      linked: slices.length > 0,
      kind: check.nextKind,
      amount: minorToMoney(nextAmountMinor),
    });
    if (settlementViolation) {
      return { id: row.id, message: settlementViolation.message };
    }

    if (
      slices.length > 0 &&
      (check.nextKind !== row.kind || check.nextAmountMinor !== undefined)
    ) {
      const setViolation = allocationSetViolation({
        transactionAmountMinor: nextAmountMinor,
        kind: check.nextKind,
        next: slices,
      });
      if (setViolation) {
        return { id: row.id, message: setViolation };
      }
    }
  }
  return null;
}

/**
 * Shared guard for reclassifying existing `FinancialTransaction` rows outside
 * `updateFinancialTransactions`: throws `CONSTRAINT_VIOLATION` on any
 * violation. Never deletes allocations or Expenses.
 */
export async function assertTransactionKindChangeAllowed(
  tx: Database,
  checks: readonly TransactionKindChangeCheck[],
): Promise<void> {
  const violation = await transactionKindChangeViolation(tx, checks);
  if (violation) {
    throw createAppError("CONSTRAINT_VIOLATION", violation.message);
  }
}
