import { parseEntityId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { expenseSpendingAllocationSql } from "~/server/domains/expense/repo/expense-spending-allocation";
import { withinPostingDateWindow } from "~/server/domains/financial-transaction/policy/settlement-window";
import { recordedAttributionMargins } from "~/server/domains/purchase-import/policy/replacement-attributions";
import type { DriftPolicy } from "~/server/kernel/declare";
import { canonicalJson } from "~/server/lib/canonical-json";

type ConservationJson = Parameters<NonNullable<DriftPolicy["conserves"]>>[0];

const id = z.string();

/** Purchases and Expenses the scope owns or would write. */
function touched(rows: Parameters<NonNullable<DriftPolicy["conserved"]>>[1]) {
  const purchases = new Set<string>();
  const expenses = new Set<string>();
  for (const row of rows) {
    if (row.table === "Purchase") purchases.add(row.id);
    if (row.table === "Expense") expenses.add(row.id);
    if (row.table === "ExpenseAttribution") {
      const expense = id.safeParse(row.values.expenseId);
      if (expense.success) expenses.add(expense.data);
    }
    const purchase = id.safeParse(row.values.purchaseId);
    if (purchase.success) purchases.add(purchase.data);
  }
  return { purchases: [...purchases], expenses: [...expenses] };
}

/**
 * The money and identity facts a Cubby-approved purchase rewrite keeps, per
 * Purchase: its header (date, stated total, Vendor and purchaser, the Vendor
 * Account's party), each surviving Expense by id with its signed cost, date
 * and every party's beneficiary and funder cents, its Product and quantity,
 * and every bank allocation
 * by id with its transaction and amount. A rewrite that splits,
 * replaces or re-dates an Expense reads back changed, so only a member or a
 * reviewed correspondence approves it. Read inside the approval's write
 * transaction.
 */
export const purchaseMoneyFacts = async (
  tx: Database,
  rows: Parameters<NonNullable<DriftPolicy["conserved"]>>[1],
  provenAllocationId?: string,
) => {
  const wanted = touched(rows);
  const purchaseUuids = canonicalUuids(wanted.purchases);
  const expenseUuids = canonicalUuids(wanted.expenses);
  if (!purchaseUuids.length && !expenseUuids.length) return { purchases: [] };
  const provenAllocationUuid = provenAllocationId
    ? (canonicalUuids([provenAllocationId])[0] ?? null)
    : null;
  const q = repositoryQueries(tx);
  const purchases = await q.execute<{ id: string }>(sql`
    SELECT DISTINCT id::text FROM (
      SELECT p.id FROM "Purchase" p WHERE p.id = ANY(${uuidArrayParam(purchaseUuids)})
      UNION SELECT e."purchaseId" FROM "Expense" e
      WHERE e.id = ANY(${uuidArrayParam(expenseUuids)}) AND e."purchaseId" IS NOT NULL
    ) ids ORDER BY 1`);
  const ids = purchases.rows.map((row) => row.id);
  if (!ids.length) return { purchases: [] };
  const [headers, expenses, attributions, allocations, parties] =
    await Promise.all([
      q.execute<{
        id: string;
        date: string | null;
        statedTotal: string | null;
        vendorId: string | null;
        purchaser: string | null;
        deleted: boolean;
      }>(sql`
        SELECT p.id::text, p.date::text AS date, p."statedTotalMinor"::text AS "statedTotal",
          p."vendorId"::text AS "vendorId",
          coalesce(p."purchaserOverrideId", a."ledgerPartyId")::text AS purchaser,
          p."deletedAt" IS NOT NULL AS deleted
        FROM "Purchase" p LEFT JOIN "VendorAccount" a ON a.id = p."vendorAccountId"
        WHERE p.id = ANY(${uuidArrayParam(ids)})`),
      q.execute<{
        id: string;
        purchaseId: string;
        date: string | null;
        cost: string | null;
        productId: string | null;
        productQuantity: number | null;
      }>(sql`
        SELECT ${expense.id}::text AS id, ${expense.purchaseId}::text AS "purchaseId",
          ${expense.date}::text AS date, ${expense.cost}::text AS cost,
          ${expense.productId}::text AS "productId", ${expense.productQuantity} AS "productQuantity"
        FROM ${expense}
        WHERE ${expense.purchaseId} = ANY(${uuidArrayParam(ids)}) AND ${notDeleted(expense)}
        ORDER BY 1`),
      q.execute<{
        expenseId: string;
        role: "beneficiary" | "funder";
        ledgerPartyId: string | null;
        weight: number;
      }>(sql`
        SELECT ${expenseAttribution.expenseId}::text AS "expenseId", ${expenseAttribution.role} AS role,
          ${expenseAttribution.ledgerPartyId}::text AS "ledgerPartyId", ${expenseAttribution.weight}::float8 AS weight
        FROM ${expenseAttribution} JOIN ${expense} ON ${expense.id} = ${expenseAttribution.expenseId}
        WHERE ${expense.purchaseId} = ANY(${uuidArrayParam(ids)})
          AND ${notDeleted(expense)} AND ${notDeleted(expenseAttribution)}`),
      q.execute<{
        id: string;
        purchaseId: string;
        transactionId: string;
        amount: string;
      }>(sql`
        SELECT ${financialTransactionAllocation.id}::text AS id,
          ${financialTransactionAllocation.purchaseId}::text AS "purchaseId",
          ${financialTransactionAllocation.transactionId}::text AS "transactionId",
          ${financialTransactionAllocation.amountMinor}::text AS amount
        FROM ${financialTransactionAllocation}
        WHERE ${financialTransactionAllocation.purchaseId} = ANY(${uuidArrayParam(ids)})
          AND ${notDeleted(financialTransactionAllocation)}
          AND ${financialTransactionAllocation.id} IS DISTINCT FROM ${provenAllocationUuid}::uuid
        ORDER BY 1`),
      q.execute<{ id: string; shortcode: string }>(
        sql`SELECT id::text, shortcode FROM "LedgerParty"`,
      ),
    ]);
  const margins = recordedAttributionMargins({
    expenses: expenses.rows.map((row) => ({
      id: row.id,
      cost: row.cost === null ? null : BigInt(row.cost),
    })),
    attributions: attributions.rows.map((row) => ({ ...row, deletedAt: null })),
    parties: parties.rows,
  });
  return {
    purchases: ids.map((purchaseId) => {
      const header = headers.rows.find((row) => row.id === purchaseId);
      return {
        id: purchaseId,
        header: header
          ? ([
              header.date,
              header.statedTotal,
              header.vendorId,
              header.purchaser,
              header.deleted,
            ] satisfies [
              string | null,
              string | null,
              string | null,
              string | null,
              boolean,
            ])
          : null,
        expenses: expenses.rows
          .filter((row) => row.purchaseId === purchaseId)
          .map(
            (
              row,
            ): [
              string,
              string | null,
              string | null,
              string | null,
              number | null,
              string[],
            ] => [
              row.id,
              row.cost,
              row.date,
              row.productId,
              row.productQuantity,
              margins
                .filter((share) => share.expenseId === row.id)
                .map(
                  (share) =>
                    `${share.role}:${share.ledgerPartyId ?? ""}:${share.cents}`,
                )
                .sort(),
            ],
          ),
        allocations: allocations.rows
          .filter((row) => row.purchaseId === purchaseId)
          .map((row): [string, string, string] => [
            row.id,
            row.transactionId,
            row.amount,
          ]),
      };
    }),
  };
};

type PurchaseMoneySnapshot = Awaited<ReturnType<typeof purchaseMoneyFacts>>;

type PurchaseItemizationSnapshot = {
  id: string;
  expenses: Array<
    [
      id: string,
      lineBasis: string | null,
      cost: string | null,
      productId: string | null,
    ]
  >;
  margins: Array<[key: string, cents: string]>;
  categories: Array<[categoryId: string, cents: string]>;
  categoryIncomplete: boolean;
};

type PurchaseConservationSnapshot = {
  money: PurchaseMoneySnapshot;
  itemization: PurchaseItemizationSnapshot[];
};

const conservationSnapshotSchema: z.ZodType<PurchaseConservationSnapshot> =
  z.object({
    money: z.object({
      purchases: z.array(
        z.object({
          id: z.string(),
          header: z
            .tuple([
              z.string().nullable(),
              z.string().nullable(),
              z.string().nullable(),
              z.string().nullable(),
              z.boolean(),
            ])
            .nullable(),
          expenses: z.array(
            z.tuple([
              z.string(),
              z.string().nullable(),
              z.string().nullable(),
              z.string().nullable(),
              z.number().nullable(),
              z.array(z.string()),
            ]),
          ),
          allocations: z.array(z.tuple([z.string(), z.string(), z.string()])),
        }),
      ),
    }),
    itemization: z.array(
      z.object({
        id: z.string(),
        expenses: z.array(
          z.tuple([
            z.string(),
            z.string().nullable(),
            z.string().nullable(),
            z.string().nullable(),
          ]),
        ),
        margins: z.array(z.tuple([z.string(), z.string()])),
        categories: z.array(z.tuple([z.string(), z.string()])),
        categoryIncomplete: z.boolean(),
      }),
    ),
  });

/**
 * Conservation snapshot for Purchase reconciler rewrites: includes the strict
 * `purchaseMoneyFacts` read-back plus per-Purchase aggregate/item bases and
 * effective spending-category allocations so `conservesPurchaseRewrite` can
 * approve balanced aggregate-to-item splits without bypassing money checks.
 */
export const purchaseConservationFacts = async (
  tx: Database,
  rows: Parameters<NonNullable<DriftPolicy["conserved"]>>[1],
): Promise<ConservationJson> => {
  const money = await purchaseMoneyFacts(tx, rows);
  const purchaseIds = money.purchases.map((row) => row.id);
  if (!purchaseIds.length) return { money, itemization: [] };

  const q = repositoryQueries(tx);
  const expenseRows = (
    await q.execute<{
      id: string;
      purchaseId: string;
      lineBasis: string | null;
      lineKind: string | null;
      cost: string | null;
      productId: string | null;
    }>(sql`
      SELECT ${expense.id}::text AS id, ${expense.purchaseId}::text AS "purchaseId",
        ${expense.lineBasis}::text AS "lineBasis", ${expense.lineKind}::text AS "lineKind",
        ${expense.cost}::text AS cost, ${expense.productId}::text AS "productId"
      FROM ${expense}
      WHERE ${expense.purchaseId} = ANY(${uuidArrayParam(purchaseIds)})
        AND ${notDeleted(expense)}
      ORDER BY 1`)
  ).rows;

  const structurallyIncompletePurchases = new Set(
    expenseRows
      .filter((row) => row.cost === null || row.lineKind === "unclassified")
      .map((row) => row.purchaseId),
  );

  const expenseIds = expenseRows.map((row) => parseEntityId("expense", row.id));
  const categoryRows = expenseIds.length
    ? (
        await q.execute<{
          expenseId: string;
          spendingCategoryId: string | null;
          amount: number | null;
          incomplete: boolean;
        }>(expenseSpendingAllocationSql(expenseIds))
      ).rows
    : [];

  const expensePurchaseById = new Map(
    expenseRows.map((row) => [row.id, row.purchaseId]),
  );
  const categoryTotalsByPurchase = new Map<string, Map<string, bigint>>();
  const categoryIncompleteByPurchase = new Map<string, boolean>();
  for (const purchaseId of structurallyIncompletePurchases) {
    categoryIncompleteByPurchase.set(purchaseId, true);
  }
  for (const row of categoryRows) {
    const purchaseId = expensePurchaseById.get(row.expenseId);
    if (!purchaseId) continue;
    // `expenseSpendingAllocationSql` sets `incomplete = true` whenever
    // `spendingCategoryId IS NULL` as well as for unpriced/unclassified lines.
    // A priced, classified uncategorized share belongs in the `""` bucket so
    // uncategorized->uncategorized and uncategorized->categorized splits can
    // be evaluated by `conservesPurchaseSplit` instead of always failing.
    if (
      row.amount === null ||
      structurallyIncompletePurchases.has(purchaseId) ||
      (row.incomplete && row.spendingCategoryId !== null)
    ) {
      categoryIncompleteByPurchase.set(purchaseId, true);
      continue;
    }
    const bucket = categoryTotalsByPurchase.get(purchaseId) ?? new Map();
    const key = row.spendingCategoryId ?? "";
    bucket.set(key, (bucket.get(key) ?? 0n) + moneyToMinor(row.amount));
    categoryTotalsByPurchase.set(purchaseId, bucket);
  }

  const itemization: PurchaseItemizationSnapshot[] = money.purchases.map(
    (entry) => {
      const purchaseExpenses = expenseRows.filter(
        (row) => row.purchaseId === entry.id,
      );
      const marginTotals = new Map<string, bigint>();
      for (const [, , , , , expenseMargins] of entry.expenses) {
        for (const encoded of expenseMargins) {
          const splitAt = encoded.lastIndexOf(":");
          if (splitAt < 0) continue;
          const key = encoded.slice(0, splitAt);
          const cents = BigInt(encoded.slice(splitAt + 1));
          marginTotals.set(key, (marginTotals.get(key) ?? 0n) + cents);
        }
      }
      const categoryTotals =
        categoryTotalsByPurchase.get(entry.id) ?? new Map();
      return {
        id: entry.id,
        expenses: purchaseExpenses.map((row) => [
          row.id,
          row.lineBasis,
          row.cost,
          row.productId,
        ]),
        margins: [...marginTotals.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, cents]) => [key, cents.toString()]),
        categories: [...categoryTotals.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, cents]) => [key, cents.toString()]),
        categoryIncomplete: categoryIncompleteByPurchase.get(entry.id) ?? false,
      };
    },
  );

  return { money, itemization };
};

const sumExpenseCents = (
  rows: PurchaseItemizationSnapshot["expenses"],
): bigint | null => {
  let total = 0n;
  for (const [, , cost] of rows) {
    if (cost === null) return null;
    total += BigInt(cost);
  }
  return total;
};

const sumCategoryCents = (
  rows: PurchaseItemizationSnapshot["categories"],
): bigint => rows.reduce((total, [, cents]) => total + BigInt(cents), 0n);

const conservesPurchaseSplit = (
  beforeMoney: PurchaseMoneySnapshot["purchases"][number],
  afterMoney: PurchaseMoneySnapshot["purchases"][number],
  beforeItem: PurchaseItemizationSnapshot,
  afterItem: PurchaseItemizationSnapshot,
): boolean => {
  if (!beforeMoney.header || !afterMoney.header) return false;
  const [bDate, bTotal, bVendor, bPurchaser, bDeleted] = beforeMoney.header;
  const [aDate, aTotal, aVendor, aPurchaser, aDeleted] = afterMoney.header;
  if (bDeleted || aDeleted) return false;
  if (bVendor !== aVendor || bPurchaser !== aPurchaser) return false;
  if (
    canonicalJson(beforeMoney.allocations) !==
    canonicalJson(afterMoney.allocations)
  )
    return false;
  if (!beforeItem.expenses.length || !afterItem.expenses.length) return false;
  if (
    !beforeItem.expenses.every(
      ([, lineBasis, cost, productId]) =>
        lineBasis === "allocation" && cost !== null && productId === null,
    )
  )
    return false;
  if (
    !afterItem.expenses.every(
      ([, lineBasis, cost]) => lineBasis === "item_line" && cost !== null,
    )
  )
    return false;

  const beforeCents = sumExpenseCents(beforeItem.expenses);
  const afterCents = sumExpenseCents(afterItem.expenses);
  if (beforeCents === null || afterCents === null || beforeCents !== afterCents)
    return false;

  if (
    aTotal !== bTotal &&
    !(bTotal === null && aTotal === beforeCents.toString())
  )
    return false;
  if (
    aDate !== bDate &&
    !(bDate !== null && aDate !== null && withinPostingDateWindow(bDate, aDate))
  )
    return false;
  const marginsMatch =
    canonicalJson(beforeItem.margins) === canonicalJson(afterItem.margins) ||
    (beforeItem.margins.length === 0 &&
      bPurchaser !== null &&
      canonicalJson(afterItem.margins) ===
        canonicalJson([[`beneficiary:${bPurchaser}`, beforeCents.toString()]]));
  if (!marginsMatch) return false;
  if (beforeItem.categoryIncomplete || afterItem.categoryIncomplete)
    return false;
  if (
    canonicalJson(beforeItem.categories) === canonicalJson(afterItem.categories)
  )
    return true;
  // Splitting a previously uncategorized aggregate may fill concrete categories
  // when every cent stays accounted for.
  const beforeUncategorized =
    beforeItem.categories.length > 0 &&
    beforeItem.categories.every(([categoryId]) => categoryId === "");
  return (
    beforeUncategorized &&
    sumCategoryCents(beforeItem.categories) ===
      sumCategoryCents(afterItem.categories)
  );
};

/**
 * Accepts an unchanged `purchaseMoneyFacts` read-back or a balanced
 * aggregate-to-item split whose total spend, attributions, bank allocations,
 * and effective spending categories are conserved to the cent.
 */
export const conservesPurchaseRewrite = (
  before: ConservationJson,
  after: ConservationJson,
): boolean => {
  const parsedBefore = conservationSnapshotSchema.safeParse(before);
  const parsedAfter = conservationSnapshotSchema.safeParse(after);
  if (!parsedBefore.success || !parsedAfter.success)
    return canonicalJson(before) === canonicalJson(after);
  const b = parsedBefore.data;
  const a = parsedAfter.data;
  if (canonicalJson(b.money) === canonicalJson(a.money)) return true;
  if (b.money.purchases.length !== a.money.purchases.length) return false;
  for (let index = 0; index < b.money.purchases.length; index++) {
    const bm = b.money.purchases[index]!;
    const am = a.money.purchases[index]!;
    const bi = b.itemization[index];
    const ai = a.itemization[index];
    if (bm.id !== am.id || !bi || !ai || bi.id !== bm.id || ai.id !== am.id)
      return false;
    if (canonicalJson(bm) === canonicalJson(am)) continue;
    if (!conservesPurchaseSplit(bm, am, bi, ai)) return false;
  }
  return true;
};
