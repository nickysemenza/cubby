import { entitySchema } from "@cubby/schemas/entity";
import { kernelStage, type KernelGap } from "@cubby/schemas/kernel/stage";
import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import {
  splitExpenseInput,
  type PurchaseFilters,
} from "@cubby/schemas/purchase";
import { rawPurchaseListItemOut } from "@cubby/schemas/purchase-raw-read";
import { testShortcode } from "@cubby/schemas/testing";
import { moneyToMinor, nullableWholeCentToMinor } from "@cubby/shared";
import { eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { createRepoEntity } from "tooling/factories/repo";
import { seedFieldSuggestion } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, purchase as purchaseTable } from "~/server/db/schema";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { awaitingPostingSql } from "~/server/domains/financial-transaction/repo/settlement-grace";
import { pricedOrderLinesWait } from "~/server/domains/financial-transaction/repo/work-facts";
import { readRecordWorkQueue } from "~/server/domains/work/service/work-queue-read";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { loadDataQualities as readDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { listWorkCauseKeys, needsYou, reconcileNow } from "~/server/kernel/api";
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

// The `purchasesNotReconciling` Problem filters `reconciliation=mismatch`. That
// worklist must be the `paperwork_mismatch` gap (declared binding), so a
// recorded `expected_mismatch` exception removes a purchase from it.
// Shared aggregates must retain zero and signed totals, cent tolerance, vendor
// line liveness and null-cost counts while waivers remain durable.
describe("purchase reconciliation=mismatch filter", () => {
  const ctx = withTestDb();
  const purchaseList = async (
    db: Database,
    filters: PurchaseFilters,
    sorts: SortParams[],
    pagination: PaginationParams,
  ) => {
    await publishQualityFixtures(ctx.db, "purchase");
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

  it("shows one paperwork evidence wait on the Purchase as order ownership changes", async () => {
    const purchase = await makePurchase("work-routing", 100, 50);
    await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: `work:purchase:${purchase.id}` },
    ]);
    const waits = async () =>
      (
        await needsYou(ctx.db, {
          actor: "evidence",
          entities: ["purchase", "expense"],
          limit: 25,
        })
      ).items.filter((item) =>
        /priced (paperwork|order) lines/u.test(item.firstGap),
      );
    expect(await waits()).toMatchObject([
      {
        shortcode: purchase.shortcode,
        firstGap: expect.stringContaining("priced paperwork lines"),
      },
    ]);

    expect(await listWorkCauseKeys(ctx.db, null)).toContainEqual({
      reconciler: "purchaseEvent",
      gapKind: "evidence",
    });

    // Model the persisted owning order output, including its existing Expense.
    await repositoryQueries(ctx.db).execute(sql`
      INSERT INTO "RecordKey" ("scopeKind", "scopeKey", entity, "naturalKey", "entityId")
      SELECT 'purchaseEvent', 'order:synthetic-work', ${entitySchema.enum.purchase}, ${"purchase"}, ${purchase.id}::uuid
      UNION ALL
      SELECT 'purchaseEvent', 'order:synthetic-work', ${entitySchema.enum.expense}, ${"line"}, id
      FROM "Expense" WHERE "purchaseId" = ${purchase.id}`);
    const orderWait = {
      kind: "evidence",
      input: pricedOrderLinesWait,
      workClass: "evidence_wait",
      holdKind: null,
      cause: "purchaseEvent.order.priced-order-lines-wait",
      roster: "stable",
      actor: "agent",
      since: null,
      until: null,
      actions: [],
      inputHash: null,
    } satisfies KernelGap;
    await repositoryQueries(ctx.db).execute(sql`
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps)
      VALUES ('purchaseEvent', 'order:synthetic-work', 1, 'synthetic', ${kernelStage.enum.waiting},
        ${orderWait.actor}, ${orderWait.input}, ${JSON.stringify([orderWait])}::jsonb)`);
    const { syncWorkItemsForScopes } = await import("~/server/kernel/api");
    await syncWorkItemsForScopes(ctx.db, [
      { kind: "purchaseEvent", key: "order:synthetic-work" },
      { kind: "purchaseEvent", key: `work:purchase:${purchase.id}` },
    ]);
    expect(await waits()).toMatchObject([
      {
        shortcode: purchase.shortcode,
        firstGap: expect.stringContaining("priced order lines"),
      },
    ]);
  });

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
        reason: "expected_mismatch",
        note: "Receipt rounding residual verified by hand.",
      },
      ctx.actor,
    );

    const after = await mismatchIds();
    expect(after).toContain(mismatch.shortcode);
    expect(after).not.toContain(excepted.shortcode);
  });
});

// The Expenses, Reconciles and Settlement cells print server-composed text
// (`display.labelPath`) so no client re-derives the verdict.
describe("purchase list display labels", () => {
  const ctx = withTestDb();
  const purchaseList = async (
    db: Database,
    filters: PurchaseFilters,
    sorts: SortParams[],
    pagination: PaginationParams,
  ) => {
    await publishQualityFixtures(ctx.db, "purchase");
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
    expect(row?.reconciliationLabel).toBe("Needs review -$50.00");
    expect(row?.financialReconciliationLabel).toMatch(/ · 0$/);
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

  it("sums live costs including credits and excludes unactionable purchase research", async () => {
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
    for (const target of [order, empty])
      await seedFieldSuggestion(
        ctx.db,
        {
          entity: "purchase",
          recordId: target.id,
          field: "notes",
          currentValue: null,
          suggestedValue: "Synthetic Work note",
          confidence: 0.9,
          model: "typesafe/jev",
          kind: "addition",
          status: "pending",
          createdAt: new Date(),
        },
        true,
      );
    await drainStoredDerived(ctx.db);
    const suggestions = await read("suggestions:field");
    expect(suggestions.items).toHaveLength(2);
    expect(
      suggestions.items.find((row) => row.id === order.shortcode),
    ).toMatchObject({ amount: 23, date: "2026-09-01" });
    expect(
      suggestions.items.find((row) => row.id === empty.shortcode)?.amount,
    ).toBeNull();
    const research = await read("purchase_vendor_account");
    expect(research.items).toEqual([]);
    expect(research.meta.totalCount).toBe(0);
    expect(
      (
        await readRecordWorkQueue(ctx.db, {
          id: planned.shortcode,
          memberPartyId: null,
          memberOnly: false,
        })
      ).items,
    ).toEqual([]);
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
    const accountId = await resolveOrThrow(
      ctx.db,
      "financialAccount",
      account.output.id,
    );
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
          actions: [
            {
              id: "pair-transfer",
              label: "Pair transfer",
              scope: "item",
              target: "guided-flow",
            },
          ],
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
    expect(quality?.gaps.map((gap) => gap.check)).not.toContain(
      "paperwork_mismatch",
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
    const stored = await getRelationalDb(ctx.db).query.purchase.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(purchaseTable.id, purchase.id)),
      },
    });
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
      expect({
        day: householdLocalDate(now),
        actual: rows.map(({ start, awaiting }) => ({ start, awaiting })),
      }).toEqual({
        day: householdLocalDate(now),
        actual: rows.map(({ start, expected }) => ({
          start,
          awaiting: expected,
        })),
      });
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
