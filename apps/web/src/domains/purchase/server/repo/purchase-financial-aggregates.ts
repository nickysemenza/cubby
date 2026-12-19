import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import type { PurchaseId, LedgerPartyId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";

import { allocationIntegrityDefectSql } from "~/domains/financial-transaction/server/repo/financial-allocation-integrity";
// Type-only back-edge from that module to this one, so this value import creates
// no runtime cycle.
import {
  outstandingSettlementSql,
  partialSettlementProofTotalSql,
  postedRefundPredicate,
} from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import type { Database, DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const postedTransaction = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.posted,
);

export const verifiedPosting = sql`${financialTransaction.status} = ${postedTransaction}
  AND NOT ${allocationIntegrityDefectSql('"FinancialTransaction"')}`;

export type PurchaseFinancialAggregate = {
  transactionCount: number;
  postedTransactionCount: number;
  outstandingTransactionCount: number;
  postedTotal: number;
  brokenAllocation?: boolean;
  verifiedPostedTotal?: number;
  partialProofTotal?: number | null;
  projectedTotal: number;
  postedRefundTotal: number;
};

export const emptyPurchaseFinancialAggregate =
  (): PurchaseFinancialAggregate => ({
    transactionCount: 0,
    postedTransactionCount: 0,
    outstandingTransactionCount: 0,
    postedTotal: 0,
    projectedTotal: 0,
    postedRefundTotal: 0,
  });

/** One grouped scan for every requested purchase's non-void settlement rows. */
export async function loadPurchaseFinancialAggregates(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
  scope?: { tenderOwner: LedgerPartyId },
): Promise<Map<PurchaseId, PurchaseFinancialAggregate>> {
  if (purchaseIds.length === 0) return new Map();

  const rows = await unwrapDb(db)
    .select({
      purchaseId: financialTransactionAllocation.purchaseId,
      transactionCount: sql<number>`count(DISTINCT ${financialTransactionAllocation.transactionId})::int`,
      postedTransactionCount: sql<number>`count(DISTINCT ${financialTransactionAllocation.transactionId}) FILTER (WHERE ${financialTransaction.status} = ${postedTransaction})::int`,
      outstandingTransactionCount: sql<number>`count(DISTINCT ${financialTransactionAllocation.transactionId}) FILTER (WHERE ${outstandingSettlementSql(financialTransaction.status)})::int`,
      // Totals sum the ALLOCATION, i.e. this purchase's share. Summing the whole
      // transaction amount would credit a split charge in full to every purchase
      // it touched and report a mismatch on all of them.
      postedTotal: sql<number>`COALESCE(sum(${minorToDollarsSql(financialTransactionAllocation.amountMinor, "numeric")}) FILTER (WHERE ${financialTransaction.status} = ${postedTransaction}), 0)::double precision`,
      brokenAllocation: sql<boolean>`bool_or(${allocationIntegrityDefectSql('"FinancialTransaction"')})`,
      verifiedPostedTotal: sql<number>`coalesce(sum(${financialTransactionAllocation.amountMinor}) FILTER (WHERE ${verifiedPosting}), 0)::double precision / 100`,
      partialProofTotal: sql<
        number | null
      >`max(${partialSettlementProofTotalSql(financialTransactionAllocation.id, financialTransactionAllocation.purchaseId, financialTransactionAllocation.amountMinor, financialTransactionAllocation.updatedAt)})
        FILTER (WHERE ${verifiedPosting})::double precision`,
      projectedTotal: sql<number>`COALESCE(sum(${minorToDollarsSql(financialTransactionAllocation.amountMinor, "numeric")}), 0)::double precision`,
      postedRefundTotal: sql<number>`COALESCE(sum(${minorToDollarsSql(financialTransactionAllocation.amountMinor, "numeric")}) FILTER (WHERE ${sql.raw(postedRefundPredicate('"FinancialTransaction"'))}), 0)::double precision`,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .where(
      and(
        inArray(financialTransactionAllocation.purchaseId, [...purchaseIds]),
        liveSettlementAllocationWhere,
      ),
    )
    .groupBy(financialTransactionAllocation.purchaseId)
    // Removing only the hidden rows would invent mismatches for split
    // payments. Suppress the entire verdict unless every tender is visible.
    .having(
      scope
        ? sql`bool_and(EXISTS (
       SELECT FROM "FinancialAccount" tender
       WHERE tender.id=${financialTransaction.accountId}
       AND tender."ledgerPartyId"=${scope.tenderOwner}
       AND ${notDeleted("tender")}
    ))`
        : undefined,
    );

  return new Map(
    rows.flatMap((row) =>
      row.purchaseId
        ? [
            [
              row.purchaseId,
              {
                transactionCount: Number(row.transactionCount),
                postedTransactionCount: Number(row.postedTransactionCount),
                outstandingTransactionCount: Number(
                  row.outstandingTransactionCount,
                ),
                postedTotal: Number(row.postedTotal),
                brokenAllocation: row.brokenAllocation,
                verifiedPostedTotal: Number(row.verifiedPostedTotal),
                partialProofTotal: row.partialProofTotal,
                projectedTotal: Number(row.projectedTotal),
                postedRefundTotal: Number(row.postedRefundTotal),
              },
            ] as const,
          ]
        : [],
    ),
  );
}
