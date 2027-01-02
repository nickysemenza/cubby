import type { FinancialAccountId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import { columnArrayParam } from "~/server/db/helpers/array-param";
import type { repositoryQueries } from "~/server/db/repository-access.boundary";
import { financialAccount } from "~/server/db/schema";

type Queries = ReturnType<typeof repositoryQueries>;

type TransactionAllocationSummary = {
  count: number;
  totalMinor: bigint;
};

type AccountCardNumbers = (typeof financialAccount.$inferSelect)["cardNumbers"];

export async function loadLinkedAccountDeletionMap(
  q: Queries,
  accountIds: readonly FinancialAccountId[],
): Promise<Map<string, boolean>>;
export async function loadLinkedAccountDeletionMap(
  q: Queries,
  accountIds: readonly FinancialAccountId[],
  options: { includeCardNumbers: true },
): Promise<Map<string, { deleted: boolean; cardNumbers: AccountCardNumbers }>>;
export async function loadLinkedAccountDeletionMap(
  q: Queries,
  accountIds: readonly FinancialAccountId[],
  options?: { includeCardNumbers?: boolean },
): Promise<
  | Map<string, boolean>
  | Map<string, { deleted: boolean; cardNumbers: AccountCardNumbers }>
> {
  const uniqueIds = [...new Set(accountIds)];
  if (uniqueIds.length === 0) return new Map();

  if (options?.includeCardNumbers) {
    // includes-deleted: capacity and lump checks inspect deleted state explicitly.
    const rows = await q
      .select({
        id: financialAccount.id,
        deletedAt: financialAccount.deletedAt,
        cardNumbers: financialAccount.cardNumbers,
      })
      .from(financialAccount)
      .where(sql`${financialAccount.id} = ANY(${columnArrayParam(uniqueIds)})`);
    return new Map(
      rows.map((row) => [
        row.id,
        { deleted: row.deletedAt !== null, cardNumbers: row.cardNumbers },
      ]),
    );
  }

  // includes-deleted: capacity checks inspect accountDeleted flag explicitly.
  const rows = await q
    .select({
      id: financialAccount.id,
      deletedAt: financialAccount.deletedAt,
    })
    .from(financialAccount)
    .where(sql`${financialAccount.id} = ANY(${columnArrayParam(uniqueIds)})`);
  return new Map(rows.map((row) => [row.id, row.deletedAt !== null]));
}

export function summarizeTransactionAllocations(
  allocations: readonly { transactionId: string; amountMinor: bigint }[],
): Map<string, TransactionAllocationSummary> {
  const statsByTxId = new Map<string, TransactionAllocationSummary>();
  for (const alloc of allocations) {
    const stats = statsByTxId.get(alloc.transactionId);
    if (stats) {
      stats.count += 1;
      stats.totalMinor += alloc.amountMinor;
    } else {
      statsByTxId.set(alloc.transactionId, {
        count: 1,
        totalMinor: alloc.amountMinor,
      });
    }
  }
  return statsByTxId;
}

type CapacitySettlementTx = {
  id: string;
  shortcode: string;
  accountId: FinancialAccountId;
  amount: bigint;
  deletedAt: Date | null;
  status: string;
  ledgerTransferId: string | null;
  kind: string;
  transactionDate: string | null;
  postedDate: string | null;
};

export function toCapacitySettlementInput(
  alloc: {
    transactionId: string;
    amountMinor: bigint;
  },
  txById: ReadonlyMap<
    string,
    Omit<CapacitySettlementTx, "id" | "accountId"> & { accountId: string }
  >,
  accountDeletedById: ReadonlyMap<string, boolean>,
  allocStats: ReadonlyMap<string, TransactionAllocationSummary>,
) {
  const linked = txById.get(alloc.transactionId);
  return {
    transactionId: alloc.transactionId,
    transactionCode: linked?.shortcode ?? "",
    amountMinor: alloc.amountMinor,
    transactionAmountMinor: linked?.amount ?? 0n,
    allocatedMinor: allocStats.get(alloc.transactionId)?.totalMinor ?? 0n,
    deleted: !linked || linked.deletedAt !== null,
    accountDeleted: linked
      ? (accountDeletedById.get(linked.accountId) ?? true)
      : true,
    status: linked?.status ?? "void",
    ledgerTransferId: linked?.ledgerTransferId ?? null,
    kind: linked?.kind ?? "other",
    date: linked ? (linked.transactionDate ?? linked.postedDate ?? null) : null,
  };
}

export async function loadCapacitySettlementContext<
  TTx extends CapacitySettlementTx,
>(
  q: Queries,
  linkedTxs: readonly TTx[],
  allAllocsForTxs: readonly { transactionId: string; amountMinor: bigint }[],
) {
  const accountDeletedById = await loadLinkedAccountDeletionMap(
    q,
    linkedTxs.map((txRow) => txRow.accountId),
  );
  const txById = new Map<string, TTx>(
    linkedTxs.map((txRow) => [txRow.id, txRow]),
  );
  const txAllocStats = summarizeTransactionAllocations(allAllocsForTxs);
  const settlement = (alloc: { transactionId: string; amountMinor: bigint }) =>
    toCapacitySettlementInput(alloc, txById, accountDeletedById, txAllocStats);
  return { txById, txAllocStats, accountDeletedById, settlement };
}

export function toCapacityLineInputs(
  expenses: readonly {
    id: string;
    cost: bigint | null;
    lineKind: string;
    future: boolean;
    economicRole: string;
    bookingTransactionCode: string | null;
    date: string | null;
    sourceCurrency: string | null;
    sourceCostMinor: number | null;
    offsetsExpenseId: string | null;
  }[],
  claimDatesByExpenseId: ReadonlyMap<string, readonly string[]>,
) {
  return expenses.map((e) => ({
    costMinor: e.cost,
    lineKind: e.lineKind,
    future: e.future,
    economicRole: e.economicRole,
    bookingTransactionCode: e.bookingTransactionCode,
    date: e.date,
    sourceCurrency: e.sourceCurrency,
    sourceCostMinor: e.sourceCostMinor,
    claimDates: claimDatesByExpenseId.get(e.id) ?? [],
    offsetsExpenseId: e.offsetsExpenseId,
  }));
}

export function collectProtectedExpenseIds(
  auditRows: readonly { entityId: string }[],
  decisionRows: readonly { subject: string }[],
  claims: readonly { id: string | null }[],
): Set<string> {
  const protectedIds = new Set<string>(auditRows.map((row) => row.entityId));
  for (const claim of claims) {
    if (claim.id) protectedIds.add(claim.id);
  }
  for (const row of decisionRows) {
    if (row.subject.startsWith("expense:")) {
      protectedIds.add(row.subject.slice("expense:".length));
    }
  }
  return protectedIds;
}
