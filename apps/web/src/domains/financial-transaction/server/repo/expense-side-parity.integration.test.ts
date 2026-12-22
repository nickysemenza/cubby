import type {
  ExpenseId,
  FinancialTransactionShortcode,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyPurchaseExpenseSides,
  type PurchaseExpenseSide,
} from "~/domains/financial-transaction/server/policy/expense-side";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { classifiedVendorExpenses } from "./financial-reconciliation";
import { insertPurchaseEventRows } from "./purchase-event-mutations";

const ORDER_DATE = "2026-01-15";
const LATER = "2026-02-10";

type Line = {
  side: PurchaseExpenseSide;
  cost: bigint | null;
  lineKind?: (typeof expense.$inferInsert)["lineKind"];
  economicRole?: (typeof expense.$inferInsert)["economicRole"];
  date?: string;
  future?: boolean;
  /** Source-currency minor units; the line carries the order's currency. */
  source?: number;
  /** Key of a transaction in `transactions` this line is booked to. */
  booking?: string;
  claimedOn?: string;
};

type Order = {
  stated: bigint | null;
  euroStated?: number | null;
  lines: Record<string, Line>;
};

type Transaction = {
  kind: "purchase" | "refund" | "adjustment" | "fee" | "income";
  amount: bigint;
  status?: "posted" | "void";
  /** Allocated minor units by order name. */
  allocations?: Record<string, bigint>;
};

/**
 * Expected sides are written out, so a mistake the two share still fails.
 * A planned line is on neither side in SQL; the TypeScript callers drop it
 * before classifying.
 */
const orders: Record<string, Order> = {
  "tax, shipping and tip on an unlinked receipt": {
    stated: 11_500n,
    lines: {
      item: { side: "charge", cost: 10_000n },
      tax: { side: "charge", cost: 900n, lineKind: "tax" },
      shipping: { side: "charge", cost: 500n, lineKind: "shipping" },
      tip: { side: "charge", cost: 100n, lineKind: "tip" },
    },
  },
  "returned tax and shipping after a covered receipt": {
    stated: 11_400n,
    lines: {
      item: { side: "charge", cost: 10_000n },
      tax: { side: "charge", cost: 900n, lineKind: "tax" },
      shipping: { side: "charge", cost: 500n, lineKind: "shipping" },
      "returned tax": { side: "refund", cost: -90n, lineKind: "tax" },
      "returned shipping": {
        side: "refund",
        cost: -500n,
        lineKind: "shipping",
      },
    },
  },
  "deposit netted into the receipt": {
    stated: 8_000n,
    lines: {
      item: { side: "charge", cost: 10_000n },
      deposit: {
        side: "charge",
        cost: -2_000n,
        lineKind: "other_adjustment",
      },
      fee: { side: "charge", cost: 300n, lineKind: "fee" },
    },
  },
  "discount and its clawback": {
    stated: null,
    lines: {
      item: { side: "charge", cost: 10_000n },
      discount: { side: "charge", cost: -1_000n, lineKind: "discount" },
      clawback: { side: "refund", cost: 1_000n, lineKind: "discount" },
    },
  },
  "later unlinked return with a restocking fee": {
    stated: null,
    lines: {
      item: { side: "charge", cost: 10_000n },
      "order fee": { side: "charge", cost: 200n, lineKind: "fee" },
      return: { side: "refund", cost: -4_000n, date: LATER },
      "restocking fee": {
        side: "refund",
        cost: 500n,
        lineKind: "fee",
        date: LATER,
      },
      "fee before the return": {
        side: "charge",
        cost: 100n,
        lineKind: "fee",
        date: "2026-01-20",
      },
    },
  },
  "fee outside a covered receipt with a refund": {
    stated: 10_000n,
    lines: {
      item: { side: "charge", cost: 10_000n },
      return: { side: "refund", cost: -4_000n },
      fee: { side: "refund", cost: 500n, lineKind: "fee" },
    },
  },
  // Counting the plan as charged would leave the receipt uncovered and turn
  // the credit into part of the original charge.
  "credit after a covered receipt with a planned line": {
    stated: 10_000n,
    lines: {
      item: { side: "charge", cost: 10_000n },
      planned: { side: "out_of_scope", cost: 3_000n, future: true },
      credit: { side: "refund", cost: -2_000n },
    },
  },
  "fee beside a planned return": {
    stated: null,
    lines: {
      item: { side: "charge", cost: 10_000n },
      "planned return": {
        side: "out_of_scope",
        cost: -4_000n,
        date: LATER,
        future: true,
      },
      fee: { side: "charge", cost: 500n, lineKind: "fee", date: LATER },
    },
  },
  "return-only purchase": {
    stated: null,
    lines: { return: { side: "refund", cost: -3_000n } },
  },
  "return dated only by its source claim": {
    stated: null,
    lines: {
      item: { side: "charge", cost: 9_000n },
      claimed: { side: "refund", cost: -1_500n, claimedOn: LATER },
      "claimed on the order date": {
        side: "charge",
        cost: -700n,
        claimedOn: ORDER_DATE,
      },
    },
  },
  "linked refund": {
    stated: 9_000n,
    lines: {
      item: { side: "charge", cost: 10_000n, booking: "charge" },
      "booked refund": {
        side: "refund",
        cost: -2_000n,
        lineKind: "other_adjustment",
        booking: "refund",
      },
      "unbooked credit": { side: "refund", cost: -300n },
    },
  },
  "paired adjustment credit": {
    stated: null,
    lines: {
      item: { side: "charge", cost: 10_000n },
      paired: { side: "refund", cost: -2_200n, booking: "paired adjustment" },
      "same booking, other amount": {
        side: "charge",
        cost: -100n,
        booking: "paired adjustment",
      },
    },
  },
  "voided refund": {
    stated: null,
    lines: {
      item: { side: "charge", cost: 10_000n },
      credit: { side: "charge", cost: -2_000n, booking: "voided refund" },
    },
  },
  "roles and bookings outside the vendor total": {
    stated: 10_000n,
    lines: {
      item: { side: "charge", cost: 10_000n },
      repaid: {
        side: "out_of_scope",
        cost: -5_000n,
        economicRole: "reimbursement",
      },
      income: { side: "out_of_scope", cost: -1_000n, booking: "income" },
      unpriced: { side: "charge", cost: null },
    },
  },
  "first half of a split charge": {
    stated: 6_000n,
    lines: {
      item: { side: "charge", cost: 6_000n, booking: "split charge" },
      credit: { side: "refund", cost: -1_000n },
    },
  },
  "second half of a split charge": {
    stated: 4_000n,
    lines: {
      item: { side: "charge", cost: 5_000n, booking: "split charge" },
      credit: { side: "charge", cost: -1_000n },
    },
  },
  "credit booked to a sibling's adjustment": {
    stated: null,
    lines: {
      item: { side: "charge", cost: 7_000n },
      // The same amount and booking as the paired credit above, but the
      // allocation belongs to the other purchase.
      credit: { side: "charge", cost: -2_200n, booking: "paired adjustment" },
    },
  },
  "euro receipt covered in euros": {
    stated: null,
    euroStated: 10_000,
    lines: {
      item: { side: "charge", cost: 11_000n, source: 10_000 },
      return: { side: "refund", cost: -2_200n, source: -2_000 },
      "dollar fee": { side: "charge", cost: 300n, lineKind: "fee" },
      "euro fee": { side: "refund", cost: 220n, source: 200, lineKind: "fee" },
    },
  },
  "euro receipt with no euro total": {
    stated: 11_000n,
    euroStated: null,
    lines: {
      item: { side: "charge", cost: 11_000n, source: 10_000 },
      credit: { side: "charge", cost: -2_200n, source: -2_000 },
    },
  },
};

const transactions: Record<string, Transaction> = {
  charge: {
    kind: "purchase",
    amount: 10_000n,
    allocations: { "linked refund": 10_000n },
  },
  refund: {
    kind: "refund",
    amount: -2_000n,
    allocations: { "linked refund": -2_000n },
  },
  "paired adjustment": {
    kind: "adjustment",
    amount: -2_200n,
    allocations: { "paired adjustment credit": -2_200n },
  },
  "voided refund": {
    kind: "refund",
    amount: -2_000n,
    status: "void",
    allocations: { "voided refund": -2_000n },
  },
  income: { kind: "income", amount: -1_000n },
  "split charge": {
    kind: "purchase",
    amount: 10_000n,
    allocations: {
      "first half of a split charge": 6_000n,
      "second half of a split charge": 4_000n,
    },
  },
};

/** The classifier's facts for one purchase, read with the SQL twin's liveness. */
async function classifyInTypeScript(db: Database, purchaseId: PurchaseId) {
  const q = getDb(db);
  const [order] = await q
    .select()
    .from(purchase)
    .where(eq(purchase.id, purchaseId));
  const lines = await q
    .select({ line: expense, bookingKind: financialTransaction.kind })
    .from(expense)
    .leftJoin(
      financialTransaction,
      and(
        eq(financialTransaction.shortcode, expense.bookingTransactionCode),
        notDeleted(financialTransaction),
        ne(financialTransaction.status, "void"),
      ),
    )
    .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)));
  const allocations = await q
    .select({
      transactionCode: financialTransaction.shortcode,
      transactionKind: financialTransaction.kind,
      amountMinor: financialTransactionAllocation.amountMinor,
      status: financialTransaction.status,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, purchaseId),
        notDeleted(financialTransactionAllocation),
        notDeleted(financialTransaction),
      ),
    );
  const claims = lines.length
    ? await q
        .select()
        .from(ledgerSourceClaim)
        .where(
          and(
            inArray(
              ledgerSourceClaim.expenseId,
              lines.map(({ line }) => line.id),
            ),
            notDeleted(ledgerSourceClaim),
          ),
        )
    : [];
  const incurred = lines.filter(({ line }) => !line.future);
  const sides = classifyPurchaseExpenseSides({
    purchase: {
      date: order!.date,
      statedTotalMinor: order!.statedTotal,
      sourceCurrency: order!.sourceCurrency,
      sourceStatedTotalMinor: order!.sourceStatedTotalMinor,
    },
    expenses: incurred.map(({ line, bookingKind }) => ({
      id: line.id,
      economicRole: line.economicRole,
      lineKind: line.lineKind,
      date: line.date,
      costMinor: line.cost,
      sourceCurrency: line.sourceCurrency,
      sourceCostMinor: line.sourceCostMinor,
      bookingTransactionCode: line.bookingTransactionCode,
      bookingTransactionKind: bookingKind,
      claimDates: claims.flatMap((claim) =>
        claim.expenseId === line.id && claim.normalizedEvidence.occurredOn
          ? [claim.normalizedEvidence.occurredOn]
          : [],
      ),
    })),
    allocations: allocations.map(({ status, ...allocation }) => ({
      ...allocation,
      live: status !== "void",
    })),
  });
  return [
    ...[...sides].map(([line, side]) => [line.id, side] as const),
    ...lines.flatMap(({ line }) =>
      line.future ? [[line.id, "out_of_scope"] as const] : [],
    ),
  ];
}

async function classifyInSql(db: Database, purchaseIds: readonly PurchaseId[]) {
  const { rows } = await getDb(db).execute<{ id: ExpenseId; side: string }>(
    sql`${classifiedVendorExpenses((id) => inArray(id, [...purchaseIds]))}
      SELECT lines.id, lines.side FROM classified lines`,
  );
  return rows.map(
    ({ id, side }) => [id, side === "refund_side" ? "refund" : side] as const,
  );
}

describe("Expense side parity between TypeScript and SQL", () => {
  const ctx = withTestDb();

  it("puts every Expense on the same side", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Parity Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Parity Market",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "synthetic-parity", label: "Synthetic parity" })
      .onConflictDoNothing();

    const purchaseIds = new Map<string, PurchaseId>();
    for (const [name, order] of Object.entries(orders)) {
      const row = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: ORDER_DATE,
        statedTotal: order.stated,
        ...(order.euroStated !== undefined && {
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: order.euroStated,
        }),
      });
      purchaseIds.set(name, row.id);
    }
    const bookingCodes = new Map<string, FinancialTransactionShortcode>();
    for (const [name, transaction] of Object.entries(transactions)) {
      const row = await insert(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        amount: transaction.amount,
        kind: transaction.kind,
        status: transaction.status ?? "posted",
        transactionDate: ORDER_DATE,
        postedDate: ORDER_DATE,
        merchant: "Synthetic Parity Market",
      });
      bookingCodes.set(name, row.shortcode);
      for (const [order, amountMinor] of Object.entries(
        transaction.allocations ?? {},
      ))
        await insertPurchaseEventRows(
          ctx.db,
          "FinancialTransactionAllocation",
          {
            transactionId: row.id,
            purchaseId: purchaseIds.get(order)!,
            amountMinor,
          },
        );
    }

    const labels = new Map<ExpenseId, string>();
    // One entry per Expense, by order, so a repeated or misplaced row fails.
    const expected: Record<string, string[]> = {};
    const insertLine = async (
      label: string,
      purchaseId: PurchaseId | null,
      line: Line,
    ) => {
      const row = await insert(ctx.db, "expense", {
        purchaseId,
        date: line.date ?? ORDER_DATE,
        name: label,
        cost: line.cost,
        future: line.future ?? false,
        ...(line.source !== undefined && {
          sourceCurrency: "EUR",
          sourceCostMinor: line.source,
        }),
        costType: "materials",
        lineKind: line.lineKind ?? "principal",
        economicRole: line.economicRole ?? "vendor",
        lineBasis: "item_line",
        trade: "other",
        bookingTransactionCode: line.booking
          ? bookingCodes.get(line.booking)!
          : null,
      });
      labels.set(row.id, label);
      if (line.claimedOn)
        await getDb(ctx.db)
          .insert(ledgerSourceClaim)
          .values({
            expenseId: row.id,
            source: "synthetic-parity",
            sourceKey: label,
            sourceKeyVersion: 1,
            normalizedEvidence: {
              amount: Number(line.cost) / 100,
              occurredOn: line.claimedOn,
              description: "Synthetic return email",
              context: null,
              disambiguator: null,
            },
            targetAmountMinor: line.cost!,
            reconciliationDecision: "amounts_match",
          });
    };
    for (const [name, order] of Object.entries(orders)) {
      expected[name] = [];
      for (const [lineName, line] of Object.entries(order.lines)) {
        const label = `${name}: ${lineName}`;
        expected[name].push(`${label} = ${line.side}`);
        await insertLine(label, purchaseIds.get(name)!, line);
      }
      expected[name].sort();
    }
    // Neither classifier sees an Expense outside a Purchase.
    await insertLine("no purchase", null, { side: "charge", cost: 5_000n });

    const sorted = (sides: readonly (readonly [ExpenseId, string])[]) =>
      sides.map(([id, side]) => `${labels.get(id)} = ${side}`).sort();
    const byOrder = async (
      classify: (
        id: PurchaseId,
      ) => Promise<readonly (readonly [ExpenseId, string])[]>,
    ) =>
      Object.fromEntries(
        await Promise.all(
          [...purchaseIds].map(
            async ([name, id]) => [name, sorted(await classify(id))] as const,
          ),
        ),
      );

    expect(await byOrder((id) => classifyInTypeScript(ctx.db, id))).toEqual(
      expected,
    );
    expect(await byOrder((id) => classifyInSql(ctx.db, [id]))).toEqual(
      expected,
    );
    expect(
      sorted(await classifyInSql(ctx.db, [...purchaseIds.values()])),
    ).toEqual(Object.values(expected).flat().sort());
  });
});
