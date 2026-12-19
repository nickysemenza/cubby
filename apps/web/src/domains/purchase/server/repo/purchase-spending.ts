import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  ExpenseId,
  ExpenseShortcode,
  LedgerPartyShortcode,
  ProductShortcode,
  PurchaseId,
  PurchaseShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { loadPurchasePurchasers } from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  buildPurchaseSpendingEvents,
  type PurchaseSpendingEvent,
  type PurchaseSpendingLineInput,
} from "~/domains/purchase/server/repo/purchase-spending-events";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries as unwrapDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/retained-tables";
import {
  product,
  vendor,
} from "~/server/generated/identity-storage-tables.gen";

type PurchaseSpendingPurchase = {
  id: PurchaseShortcode;
  title: string;
  date: string | null;
  statedTotal: number | null;
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
  displayLabel: string | null;
  orderId: string | null;
  vendorId: VendorShortcode;
  vendorName: string | null;
  purchaser: {
    id: LedgerPartyShortcode;
    name: string;
    inherited: boolean;
  } | null;
};

/** `id` is the Expense shortcode. */
type PurchaseSpendingLine = PurchaseSpendingLineInput & {
  id: ExpenseShortcode;
  name: string;
  productId: ProductShortcode | null;
  productName: string | null;
  productQuantity: number | null;
};

/**
 * One calendar purchase occurrence. The calendar keys it by
 * `purchase.id`, `occurrence` and `date`; settlement `id`s are
 * FinancialTransaction shortcodes.
 */
export type PurchaseSpendingCalendarEvent = PurchaseSpendingEvent<
  PurchaseSpendingPurchase,
  PurchaseSpendingLine
>;

export type LoadPurchaseSpendingInput = {
  startDate: string;
  endDateExclusive: string;
  /**
   * Expense population predicate. When set, a Purchase qualifies only if any
   * of its live Expenses matches; its events keep their whole amounts.
   */
  expenseCondition?: SQL;
};

const inWindow = (
  value: SQL,
  { startDate, endDateExclusive }: LoadPurchaseSpendingInput,
) => and(gte(value, startDate), lt(value, endDateExclusive));

const allocationDateSql = sql<
  string | null
>`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`;
const claimOccurredOnSql = sql<
  string | null
>`(${ledgerSourceClaim.normalizedEvidence}->>'occurredOn')`;

/**
 * Purchases with any event that can land in the window. An event's date comes
 * from the Purchase date, an Expense date, a refund source-claim date or a
 * settlement date, so a Purchase is a candidate when any of those falls
 * inside; the events are dated afterwards and clipped to the window.
 */
const candidatePurchases = async (
  db: RepositoryQueryInput,
  input: LoadPurchaseSpendingInput,
) => {
  const client = unwrapDb(db);
  const byExpense = client
    .select({ purchaseId: expense.purchaseId })
    .from(expense)
    .where(
      and(
        notDeleted(expense),
        isNotNull(expense.purchaseId),
        inWindow(sql`${expense.date}`, input),
      ),
    );
  const byClaim = client
    .select({ purchaseId: expense.purchaseId })
    .from(ledgerSourceClaim)
    .innerJoin(expense, eq(expense.id, ledgerSourceClaim.expenseId))
    .where(
      and(
        notDeleted(ledgerSourceClaim),
        notDeleted(expense),
        isNotNull(expense.purchaseId),
        inWindow(claimOccurredOnSql, input),
      ),
    );
  const bySettlement = client
    .select({ purchaseId: financialTransactionAllocation.purchaseId })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .where(
      and(liveSettlementAllocationWhere, inWindow(allocationDateSql, input)),
    );
  const candidateIds = client
    .select({ purchaseId: sql<PurchaseId | null>`${purchase.id}` })
    .from(purchase)
    .where(and(notDeleted(purchase), inWindow(sql`${purchase.date}`, input)))
    .union(byExpense)
    .union(byClaim)
    .union(bySettlement);
  const membership = input.expenseCondition
    ? inArray(
        purchase.id,
        client
          .select({ purchaseId: expense.purchaseId })
          .from(expense)
          .where(and(notDeleted(expense), input.expenseCondition)),
      )
    : undefined;

  const rows = await client
    .select({
      uuid: purchase.id,
      shortcode: purchase.shortcode,
      date: purchase.date,
      statedTotal: sql<
        number | null
      >`${minorToDollarsSql(purchase.statedTotal, "numeric")}`.mapWith(Number),
      sourceCurrency: purchase.sourceCurrency,
      sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
      displayLabel: purchase.displayLabel,
      orderId: purchase.orderId,
      vendorShortcode: vendor.shortcode,
      vendorName: sql<
        string | null
      >`CASE WHEN ${vendor.deletedAt} IS NULL THEN ${vendor.name} END`,
      purchaserInherited: sql<boolean>`${purchase.purchaserOverrideId} IS NULL`,
    })
    .from(purchase)
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .where(
      and(notDeleted(purchase), inArray(purchase.id, candidateIds), membership),
    );
  if (rows.length === 0) return [];
  const purchasersById = await loadPurchasePurchasers(
    db,
    rows.map((row) => row.uuid),
  );
  return rows.map((row) => ({
    ...row,
    purchaserId: purchasersById.get(row.uuid) ?? null,
  }));
};

const loadLines = async (
  db: RepositoryQueryInput,
  purchaseIds: readonly PurchaseId[],
) => {
  const client = unwrapDb(db);
  const rows = await client
    .select({
      uuid: expense.id,
      purchaseId: expense.purchaseId,
      shortcode: expense.shortcode,
      name: expense.name,
      cost: sql<number | null>`${minorToDollarsSql(expense.cost, "float8")}`,
      date: expense.date,
      lineKind: expense.lineKind,
      economicRole: expense.economicRole,
      bookingTransactionCode: expense.bookingTransactionCode,
      bookingTransactionKind: financialTransaction.kind,
      sourceCurrency: expense.sourceCurrency,
      sourceCostMinor: expense.sourceCostMinor,
      productShortcode: product.shortcode,
      productName: product.name,
      productQuantity: expense.productQuantity,
      future: expense.future,
    })
    .from(expense)
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), notDeleted(product)),
    )
    .leftJoin(
      financialTransaction,
      and(
        eq(financialTransaction.shortcode, expense.bookingTransactionCode),
        notDeleted(financialTransaction),
        ne(financialTransaction.status, "void"),
      ),
    )
    .where(
      and(inArray(expense.purchaseId, [...purchaseIds]), notDeleted(expense)),
    );
  // Claim dates only date refund lines, which are always negative.
  const negativeIds = rows
    .filter(
      (row) =>
        (row.cost !== null && row.cost < 0) ||
        (row.sourceCostMinor !== null && row.sourceCostMinor < 0),
    )
    .map((row) => row.uuid);
  const claims =
    negativeIds.length === 0
      ? []
      : await client
          .select({
            expenseId: ledgerSourceClaim.expenseId,
            occurredOn: claimOccurredOnSql,
          })
          .from(ledgerSourceClaim)
          .where(
            and(
              inArray(ledgerSourceClaim.expenseId, negativeIds),
              notDeleted(ledgerSourceClaim),
              isNotNull(claimOccurredOnSql),
            ),
          );
  const claimDates = new Map<ExpenseId, string[]>();
  for (const claim of claims) {
    if (!claim.expenseId || !claim.occurredOn) continue;
    claimDates.set(claim.expenseId, [
      ...(claimDates.get(claim.expenseId) ?? []),
      claim.occurredOn,
    ]);
  }
  return rows.map((row) => ({
    purchaseId: row.purchaseId,
    line: {
      id: parseShortcodeFor("expense", row.shortcode),
      name: row.name,
      cost: row.cost,
      date: row.date,
      lineKind: row.lineKind,
      economicRole: row.economicRole,
      bookingTransactionCode: row.bookingTransactionCode,
      bookingTransactionKind: row.bookingTransactionKind,
      sourceCurrency: row.sourceCurrency,
      sourceCostMinor: row.sourceCostMinor,
      productId: row.productShortcode
        ? parseShortcodeFor("product", row.productShortcode)
        : null,
      productName: row.productName,
      productQuantity: row.productQuantity,
      future: row.future,
      claimDates: claimDates.get(row.uuid) ?? [],
    } satisfies PurchaseSpendingLine,
  }));
};

const loadAllocations = (
  db: RepositoryQueryInput,
  purchaseIds: readonly PurchaseId[],
) =>
  unwrapDb(db)
    .select({
      purchaseId: financialTransactionAllocation.purchaseId,
      shortcode: financialTransaction.shortcode,
      kind: financialTransaction.kind,
      amount: minorToDollarsSql(
        financialTransactionAllocation.amountMinor,
        "numeric",
      ).mapWith(Number),
      transactionDate: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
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
    );

const loadPurchaserNames = async (
  db: RepositoryQueryInput,
  shortcodes: readonly LedgerPartyShortcode[],
) => {
  if (shortcodes.length === 0) return new Map<string, string>();
  const rows = await unwrapDb(db)
    .select({ shortcode: ledgerParty.shortcode, name: ledgerParty.name })
    .from(ledgerParty)
    .where(
      and(
        inArray(ledgerParty.shortcode, [...shortcodes]),
        notDeleted(ledgerParty),
      ),
    );
  return new Map(rows.map((row) => [row.shortcode, row.name]));
};

/**
 * Purchase spending events dated inside `[startDate, endDateExclusive)`:
 * one original event per Purchase and one refund event per refund date. Read
 * only; see `./purchase-spending-events` for amount and date rules.
 */
export async function loadPurchaseSpending(
  db: RepositoryQueryInput,
  input: LoadPurchaseSpendingInput,
): Promise<PurchaseSpendingCalendarEvent[]> {
  const purchases = await candidatePurchases(db, input);
  if (purchases.length === 0) return [];
  const ids = purchases.map((row) => row.uuid);
  const purchaserIds = [
    ...new Set(
      purchases.flatMap((row) => (row.purchaserId ? [row.purchaserId] : [])),
    ),
  ];
  const [lines, allocations, purchaserNames] = await Promise.all([
    loadLines(db, ids),
    loadAllocations(db, ids),
    loadPurchaserNames(db, purchaserIds),
  ]);
  const linesByPurchase = groupBy(lines, (row) => row.purchaseId ?? "");
  const allocationsByPurchase = groupBy(
    allocations,
    (row) => row.purchaseId ?? "",
  );

  return purchases
    .flatMap((row) => {
      const vendorName = row.vendorName;
      const purchaserName = row.purchaserId
        ? purchaserNames.get(row.purchaserId)
        : undefined;
      const identity: PurchaseSpendingPurchase = {
        id: parseShortcodeFor("purchase", row.shortcode),
        title: vendorName ?? "Purchase",
        date: row.date,
        statedTotal: row.statedTotal,
        sourceCurrency: row.sourceCurrency,
        sourceStatedTotalMinor: row.sourceStatedTotalMinor,
        displayLabel: row.displayLabel,
        orderId: row.orderId,
        vendorId: parseShortcodeFor("vendor", row.vendorShortcode),
        vendorName,
        purchaser:
          row.purchaserId && purchaserName
            ? {
                id: row.purchaserId,
                name: purchaserName,
                inherited: row.purchaserInherited,
              }
            : null,
      };
      return buildPurchaseSpendingEvents(
        identity,
        (linesByPurchase[row.uuid] ?? []).map(({ line }) => line),
        (allocationsByPurchase[row.uuid] ?? []).map((allocation) => ({
          id: allocation.shortcode,
          kind: allocation.kind,
          amount: allocation.amount,
          transactionDate: allocation.transactionDate,
          postedDate: allocation.postedDate,
        })),
      );
    })
    .filter(
      (event) =>
        event.date >= input.startDate && event.date < input.endDateExclusive,
    )
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.purchase.id.localeCompare(b.purchase.id) ||
        a.occurrence.localeCompare(b.occurrence),
    );
}
