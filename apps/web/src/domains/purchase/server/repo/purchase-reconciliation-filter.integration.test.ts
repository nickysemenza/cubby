import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import {
  splitExpenseInput,
  type PurchaseFilters,
} from "@cubby/schemas/purchase";
import { rawPurchaseListItemOut } from "@cubby/schemas/purchase-raw-read";
import { testShortcode } from "@cubby/schemas/testing";
import {
  moneyToMinor,
  nullableWholeCentToMinor,
} from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { awaitingPostingSql } from "~/domains/financial-transaction/server/repo/settlement-grace";
import { readRecordWorkQueue } from "~/domains/work/server/service/work-queue-read";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { expense, purchase as purchaseTable } from "~/server/db/schema";
import {
  clearDataException,
  setDataException,
} from "~/server/generic/data-quality/repo/exceptions";
import { loadDataQualities as readDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  publishAllQualityFixtures,
  publishQualityFixtures,
} from "~/server/testing/quality.fixtures";
import { readWorkQueueFixture as readWorkQueue } from "~/server/testing/work-queue.fixtures";

import {
  purchaseScaffold,
  readPurchaseById,
  splitExpense,
  updatePurchase,
} from "./purchase";
import { purchaseOperatorReport } from "./report-purchase-operator";

// The `purchasesNotReconciling` Problem filters `reconciliation=mismatch`. That
// worklist must be the `paperwork_mismatch` gap (declared binding), so a
// recorded `confirmed` exception removes a purchase from it.
// Shared aggregates must retain zero and signed totals, cent tolerance, vendor
// line liveness and null-cost counts while waivers remain durable.
const purchaseList = async (
  db: Database,
  filters: PurchaseFilters,
  sorts: SortParams[],
  pagination: PaginationParams,
) => {
  await publishQualityFixtures(db, "purchase");
  const page = await purchaseScaffold.read(db, {
    filters,
    sorts,
    pagination,
  });
  return {
    ...page,
    data: page.data.map((row) => rawPurchaseListItemOut.parse(row)),
  };
};

describe("purchase reconciliation=mismatch filter", () => {
  const ctx = withTestDb();

  const makePurchase = async (
    label: string,
    statedTotal: number | null,
    cost: number | null,
  ) => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Reconcile fixture ${label}`,
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: statedTotal === null ? null : moneyToMinor(statedTotal),
    });
    if (cost !== null) {
      await createPurchaseEventRecord(ctx.db, "expense", {
        lineKind: "principal",
        purchaseId: purchase.id,
        name: `Line ${label}`,
        cost: nullableWholeCentToMinor(cost),
        date: "2026-09-01",
        costType: "services",
        trade: "other",
      });
    }
    return purchase;
  };

  const mismatchIds = async () =>
    (
      await purchaseList(ctx.db, { reconciliation: "mismatch" }, [], {
        pageIndex: 0,
        pageSize: 50,
      })
    ).data.map((row) => row.id);

  it("lists mismatches, omits other verdicts, and honours recorded exceptions", async () => {
    const mismatch = await makePurchase("mismatch", 100, 50);
    const excepted = await makePurchase("excepted", 100, 40);
    const match = await makePurchase("match", 100, 100);
    const noStated = await makePurchase("no-stated", null, 30);
    const lineless = await makePurchase("lineless", 100, null);
    const zero = await makePurchase("zero", 0, 0);
    const tolerance = await makePurchase("cent-tolerance", 100, 99.99);
    const signed = await makePurchase("signed-mismatch", -100, -50);

    const before = await mismatchIds();
    expect(before).toEqual(
      expect.arrayContaining([
        mismatch.shortcode,
        excepted.shortcode,
        signed.shortcode,
      ]),
    );
    for (const other of [match, noStated, lineless, zero, tolerance])
      expect(before).not.toContain(other.shortcode);

    await setDataException(
      ctx.db,
      {
        entityId: excepted.shortcode,
        check: "paperwork_mismatch",
        reason: "confirmed",
        note: "Receipt rounding residual verified by hand.",
      },
      ctx.actor,
    );

    const after = await mismatchIds();
    expect(after).toContain(mismatch.shortcode);
    expect(after).not.toContain(excepted.shortcode);

    await updatePurchase(
      ctx.db,
      excepted.shortcode,
      { notes: "Filed" },
      ctx.actor,
    );
    expect(await mismatchIds()).not.toContain(excepted.shortcode);
    await updatePurchase(
      ctx.db,
      excepted.shortcode,
      { statedTotal: 120 },
      ctx.actor,
    );
    expect(await mismatchIds()).not.toContain(excepted.shortcode);
    await clearDataException(
      ctx.db,
      { entityId: excepted.shortcode, check: "paperwork_mismatch" },
      ctx.actor,
    );
    expect(await mismatchIds()).toContain(excepted.shortcode);
  });
});

// The Expenses, Reconciles and Settlement cells print server-composed text
// (`display.labelPath`) so no client re-derives the verdict.
describe("purchase list display labels", () => {
  const ctx = withTestDb();

  it("composes the expense count, reconciliation verdict and settlement status", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Label fixture vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: moneyToMinor(100),
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      lineKind: "principal",
      purchaseId: purchase.id,
      name: "Label line",
      cost: 5000n,
      date: "2026-09-01",
      costType: "services",
      trade: "other",
    });
    const { data } = await purchaseList(
      ctx.db,
      { reconciliation: "mismatch" },
      [],
      { pageIndex: 0, pageSize: 50 },
    );
    const row = data.find((candidate) => candidate.id === purchase.shortcode);
    expect(row?.expenseCountLabel).toBe("1");
    expect(row?.reconciliationLabel).toBe("Needs review −$50");
    // No posted transaction backs it, so there is no count to state.
    expect(row?.financialReconciliationLabel).not.toMatch(/ · /);
  });
});

// Keep financial facts and posting grace exercised through real domain sources;
// engine permutations belong to the synthetic-source suite.
describe("financial Work sources", () => {
  const ctx = withTestDb();
  const read = (reason: string) =>
    readWorkQueue(ctx.db, {
      input: { reason, pageSize: 100 },
      memberPartyId: null,
      memberOnly: false,
    });

  it("shows planned purchase gaps as waiting and keeps repairs unavailable", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Work facts vendor",
    });
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      displayLabel: "Synthetic Work facts order",
    });
    const line = async (cost: number) =>
      createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: order.id,
        name: "Synthetic Work facts line",
        costType: "materials",
        cost: nullableWholeCentToMinor(cost),
        date: "2026-09-01",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
      });
    await line(30);
    await line(-7);
    const deleted = await line(100);
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, deleted.id));
    const empty = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
    });
    const planned = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2999-01-01",
    });
    await publishAllQualityFixtures(ctx.db);
    await drainStoredDerived(ctx.db);
    const research = await read("purchase_vendor_account");
    expect(new Set(research.items.map((row) => row.id))).toEqual(
      new Set([order.shortcode, empty.shortcode, planned.shortcode]),
    );
    expect(research.meta.totalCount).toBe(3);
    expect(
      new Set(
        research.items
          .filter((row) => row.executor === "agent")
          .map((row) => row.id),
      ),
    ).toEqual(new Set([order.shortcode, empty.shortcode]));
    expect(
      research.items.find((row) => row.id === planned.shortcode),
    ).toMatchObject({
      executor: "external",
      reason: expect.stringContaining("planned"),
    });
    for (const item of research.items) {
      expect(item.actions).toEqual([]);
      expect(item.reasonKeys).toContain("purchase_vendor_account");
    }
    expect(
      research.items.find((row) => row.id === order.shortcode)?.amount,
    ).toBe(23);
    const record = await readRecordWorkQueue(ctx.db, {
      id: planned.shortcode,
      memberPartyId: null,
      memberOnly: false,
    });
    expect(record.items.length).toBeGreaterThan(0);
    for (const item of record.items) {
      expect(item.executor).toBe("external");
      expect(item.actions).toEqual([]);
      expect(item.reason).toContain("planned");
    }
  });

  it("routes transfer grace to external and declares the guided pairing action", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic transfer member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic transfer account",
      identity: { kind: "cash" },
      ledgerPartyId: member.shortcode,
    });
    const accountId = account.entityId;
    const transfer = await seedBankTransaction(ctx.db, {
      accountId,
      kind: "account_transfer",
      status: "posted",
      amount: moneyToMinor(-25),
      transactionDate: "2026-10-09",
      postedDate: "2026-10-09",
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-10T18:00:00Z"));
      const waiting = await read("awaiting_posting:reconciliation:transfer");
      expect(waiting.items).toEqual([
        expect.objectContaining({
          id: transfer.shortcode,
          family: "reconciliation",
          executor: "external",
          amount: -25,
          owners: [expect.objectContaining({ id: member.shortcode })],
          actions: [],
        }),
      ]);
      vi.setSystemTime(new Date("2026-10-14T18:00:00Z"));
      expect(
        (await read("awaiting_posting:reconciliation:transfer")).meta
          .totalCount,
      ).toBe(0);
      expect((await read("reconciliation:transfer")).items).toEqual([
        expect.objectContaining({ id: transfer.shortcode, executor: "human" }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A friend credit is spending evidence but not a change to the vendor receipt.
// This boundary guards hydration/filter disagreement and accidental money loss.
describe("vendor paperwork and household reimbursements", () => {
  const ctx = withTestDb();
  const loadDataQualities: typeof readDataQualities = async (...args) => {
    await publishQualityFixtures(ctx.db, "purchase");
    return readDataQualities(...args);
  };
  it("does not report pending allocations as posted settlement", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Pending vendor",
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: moneyToMinor(10),
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: purchase.id,
      name: "Pending item",
      cost: moneyToMinor(10),
      date: "2026-09-01",
      lineKind: "principal",
      economicRole: "vendor",
      costType: "services",
      trade: "other",
    });
    const pending = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-09-01",
      amount: moneyToMinor(10),
    });
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      transactionId: pending.id,
      purchaseId: purchase.id,
      amountMinor: moneyToMinor(10),
    });
    const inspector = await purchaseOperatorReport(ctx.db, purchase.shortcode);
    expect(inspector.operator?.summary).toContain("Awaiting settlement");
    const stats = inspector.blocks.find((block) => block.kind === "stats");
    expect(stats?.figures.find((f) => f.label === "Settled")?.value).toBeNull();
  });
  it("keeps the receipt at 120 and net spending at 80 across reads and filters", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Paperwork fixture restaurant",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: moneyToMinor(120),
    });
    for (const [name, cost, economicRole] of [
      ["Vendor bill", 120, "vendor"],
      ["Friend share returned", -40, "reimbursement"],
    ] as const) {
      await createPurchaseEventRecord(ctx.db, "expense", {
        lineKind: "principal",
        purchaseId: purchase.id,
        name,
        cost: nullableWholeCentToMinor(cost),
        date: "2026-09-01",
        economicRole,
        costType: "services",
        trade: "other",
      });
    }
    const detail = await readPurchaseById(ctx.db, purchase.id);
    expect(detail).toMatchObject({
      expenseTotal: 80,
      statedTotal: 120,
      reconciliation: "match",
    });
    const inspector = await purchaseOperatorReport(ctx.db, detail.id);
    expect(inspector.operator?.summary).not.toContain("Money not conserved");
    const list = await purchaseScaffold.read(ctx.db, {
      filters: { reconciliation: "match" },
      sorts: [],
      pagination: {
        pageIndex: 0,
        pageSize: 25,
      },
    });
    expect(list.data.map((row) => row.id)).toContain(detail.id);
    const quality = (
      await loadDataQualities(ctx.db, "purchase", [purchase.id])
    ).get(purchase.id);
    expect(quality).toBeDefined();
    expect(quality?.gaps.map((gap) => gap.check)).not.toContain(
      "paperwork_mismatch",
    );
  });
  it("leaves planned lines out of the total and the paperwork comparison", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Planned line fixture",
    });
    const order = (statedTotal: number) =>
      createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-01",
        statedTotal: moneyToMinor(statedTotal),
        defaultTrade: "other",
      });
    const line = (
      purchaseId: Awaited<ReturnType<typeof order>>["id"],
      cost: number,
      future: boolean,
    ) =>
      createPurchaseEventRecord(ctx.db, "expense", {
        lineKind: "principal",
        purchaseId,
        name: "Synthetic line",
        cost: nullableWholeCentToMinor(cost),
        date: "2026-09-01",
        economicRole: "vendor",
        costType: "services",
        trade: "other",
        future,
      });
    const mixed = await order(100);
    await line(mixed.id, 100, false);
    await line(mixed.id, 30, true);
    const plannedOnly = await order(50);
    await line(plannedOnly.id, 40, true);

    expect(await readPurchaseById(ctx.db, mixed.id)).toMatchObject({
      expenseTotal: 100,
      expenseCount: 2,
      reconciliation: "match",
    });
    expect(await readPurchaseById(ctx.db, plannedOnly.id)).toMatchObject({
      expenseTotal: 0,
      expenseCount: 1,
      reconciliation: "unknown",
    });
    const quality = await loadDataQualities(ctx.db, "purchase", [
      mixed.id,
      plannedOnly.id,
    ]);
    const mixedQuality = quality.get(mixed.id);
    const plannedOnlyQuality = quality.get(plannedOnly.id);
    expect(mixedQuality).toBeDefined();
    expect(plannedOnlyQuality).toBeDefined();
    expect(mixedQuality?.gaps.map((gap) => gap.check)).not.toContain(
      "paperwork_mismatch",
    );
    expect(plannedOnlyQuality?.gaps.map((gap) => gap.check)).not.toContain(
      "empty_expenses",
    );
  });
  it("preserves reimbursement classification, category override and booking lineage when split", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Split reimbursement category",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Split reimbursement fixture",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      statedTotal: moneyToMinor(120),
      defaultTrade: "other",
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      lineKind: "principal",
      name: "Original bill",
      purchaseId: purchase.id,
      cost: 12000n,
      date: "2026-09-01",
      costType: "services",
      trade: "other",
    });
    const bookingTransactionCode = testShortcode(
      "financialTransaction",
      "split-reimbursement",
    );
    const credit = await createPurchaseEventRecord(ctx.db, "expense", {
      lineKind: "principal",
      name: "Friend reimbursement",
      purchaseId: purchase.id,
      cost: -4000n,
      date: "2026-09-01",
      costType: "services",
      trade: "other",
      economicRole: "reimbursement",
      lineBasis: "allocation",
      spendingCategoryId: category.id,
      bookingTransactionCode,
    });
    const { items } = await splitExpense(
      ctx.db,
      splitExpenseInput.parse({
        expenseId: credit.shortcode,
        parts: [
          {
            lineKind: "principal",
            name: "First share",
            cost: -25,
            costType: "services",
            trade: "other",
          },
          {
            lineKind: "principal",
            name: "Second share",
            cost: -15,
            costType: "services",
            trade: "other",
          },
        ],
      }),
      ctx.actor,
    );
    for (const item of items)
      expect(item).toMatchObject({
        economicRole: "reimbursement",
        lineBasis: "allocation",
        bookingTransactionCode,
        spendingCategoryId: category.shortcode,
      });
    expect(await readPurchaseById(ctx.db, purchase.id)).toMatchObject({
      expenseTotal: 80,
      reconciliation: "match",
    });
  });
});

describe("purchase category origin", () => {
  const ctx = withTestDb();

  it("records an accepted source category through the ordinary Purchase writer", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic supported service purpose",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic supported service seller",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-20",
      vendorId: vendor.id,
    });
    const { output } = await updatePurchase(
      ctx.db,
      purchase.shortcode,
      { spendingCategoryId: category.shortcode },
      ctx.actor,
      { spendingCategoryOrigin: "source" },
    );
    expect(output.spendingCategoryOrigin).toBe("source");
    expect(output.spendingCategoryId).toBe(category.shortcode);
  });

  it("keeps legacy fallback provenance pending review until an explicit category save", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic fallback purpose",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic fallback vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-20",
      vendorId: vendor.id,
      spendingCategoryId: category.id,
    });
    const legacy = await readPurchaseById(ctx.db, purchase.id);
    expect(legacy.spendingCategoryOrigin).toBe("legacy");
    expect(legacy.dataQuality.gaps.map((gap) => gap.check)).toContain(
      "purchase_spending_category_origin",
    );
    const { output: reviewed } = await updatePurchase(
      ctx.db,
      purchase.shortcode,
      { spendingCategoryId: category.shortcode },
      ctx.actor,
    );
    expect(reviewed.spendingCategoryOrigin).toBe("manual");
    expect(reviewed.dataQuality.gaps.map((gap) => gap.check)).not.toContain(
      "purchase_spending_category_origin",
    );
    const [stored] = await getDb(ctx.db)
      .select()
      .from(purchaseTable)
      .where(eq(purchaseTable.id, purchase.id))
      .limit(1);
    expect(stored?.spendingCategoryId).toBe(category.id);
  });
});

// Old evidence must not enumerate every intervening date in a queue read.
// Preserve complete-day boundaries, every weekday, future/null dates, and the
// household midnight across daylight-saving changes without a holiday calendar.
describe("settlement posting grace", () => {
  const ctx = withTestDb();

  it("bounds posting-age work independently of evidence age", async () => {
    const statement = sql`WITH evidence(start) AS (VALUES
      ('2000-01-01'::date), ('2026-10-14'::date), (NULL::date), ('2026-11-01'::date)
    ) SELECT start, ${awaitingPostingSql(sql`evidence.start`, new Date("2026-10-15T12:00:00Z"))} AS awaiting FROM evidence`;
    const rows = z
      .array(z.object({ awaiting: z.boolean() }))
      .parse(await getDb(ctx.db).execute(statement, "objects"));
    expect(rows.map((row) => row.awaiting)).toEqual([false, true, true, true]);
    const result = await getDb(ctx.db).execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`,
      "objects",
    );
    const plans = z
      .array(
        z.object({ "QUERY PLAN": z.array(z.object({ Plan: z.unknown() })) }),
      )
      .parse(result);
    const nodeSchema = z.object({
      "Node Type": z.string(),
      "Actual Rows": z.number().default(0),
      "Actual Loops": z.number().default(0),
      "Rows Removed by Filter": z.number().default(0),
      Plans: z.array(z.unknown()).optional(),
    });
    let generatedRows = 0;
    const visit = (value: unknown) => {
      const node = nodeSchema.parse(value);
      if (node["Node Type"] === "Function Scan")
        generatedRows +=
          (node["Actual Rows"] + node["Rows Removed by Filter"]) *
          node["Actual Loops"];
      node.Plans?.forEach(visit);
    };
    for (const row of plans)
      row["QUERY PLAN"].forEach(({ Plan }) => visit(Plan));
    expect(generatedRows).toBeLessThan(100);
  });

  it("matches complete business-day counting across weekdays and household midnight", async () => {
    for (let offset = 0; offset < 15; offset++) {
      const now = new Date(Date.UTC(2026, 9, 4 + offset, 12));
      const result = await getDb(ctx.db).execute(
        sql`WITH evidence(start) AS (VALUES
        ('2026-10-05'::date), ('2026-10-06'::date), ('2026-10-07'::date),
        ('2026-10-08'::date), ('2026-10-09'::date), ('2026-10-10'::date),
        ('2026-10-11'::date), (NULL::date), ('2026-11-01'::date)
      ) SELECT start::text, ${awaitingPostingSql(sql`evidence.start`, now)} AS awaiting,
        (SELECT count(*) < 2 FROM generate_series(evidence.start + 1,
          ${householdLocalDate(now)}::date - 1, interval '1 day') day
          WHERE extract(isodow FROM day) BETWEEN 1 AND 5) AS expected
      FROM evidence`,
        "objects",
      );
      const rows = z
        .array(
          z.object({
            start: z.string().nullable(),
            awaiting: z.boolean(),
            expected: z.boolean(),
          }),
        )
        .parse(result);
      for (const { start, awaiting, expected } of rows)
        expect(awaiting, `${householdLocalDate(now)} / ${start}`).toBe(
          expected,
        );
    }
    for (const [start, now, expected] of [
      ["2026-03-06", "2026-03-11T06:59:59Z", true],
      ["2026-03-06", "2026-03-11T07:00:00Z", false],
      ["2026-10-30", "2026-11-04T07:59:59Z", true],
      ["2026-10-30", "2026-11-04T08:00:00Z", false],
    ] as const) {
      const result = await getDb(ctx.db).execute(
        sql`SELECT ${awaitingPostingSql(sql`${start}::date`, new Date(now))} AS awaiting`,
        "objects",
      );
      expect(result).toEqual([{ awaiting: expected }]);
    }
  });
});
