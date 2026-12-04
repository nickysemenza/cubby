import { readFile } from "node:fs/promises";

import { entitySchema } from "@cubby/schemas/entity";
import { kernelStage, type KernelGap } from "@cubby/schemas/kernel/stage";
import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import type { PurchaseFilters } from "@cubby/schemas/purchase";
import { rawPurchaseListItemOut } from "@cubby/schemas/purchase-raw-read";
import { moneyToMinor, nullableWholeCentToMinor } from "@cubby/shared";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { pricedOrderLinesWait } from "~/server/domains/financial-transaction/repo/work-facts";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { listWorkCauseKeys, needsYou, reconcileNow } from "~/server/kernel/api";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { purchaseScaffold } from "./purchase";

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
    expect(await waits()).toMatchObject([
      {
        shortcode: purchase.shortcode,
        firstGap: expect.stringContaining("priced order lines"),
      },
    ]);

    const legacyKey = `work:purchase:${purchase.id}`;
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "ScopeState"
      SET gaps = '[{"kind":"decision","actor":"agent","input":"Synthetic obsolete paperwork","cohort":"purchasesNotReconciling","actions":[]}]'::jsonb
      WHERE "scopeKind" = 'purchaseEvent' AND "scopeKey" = ${legacyKey}`);
    const migration = await readFile(
      new URL(
        "../../../../../drizzle/20261204003350_retire_paperwork_agent_work/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await repositoryQueries(ctx.db).execute(sql.raw(migration));
    const { rows } = await repositoryQueries(ctx.db).execute<{
      gaps: unknown;
    }>(sql`
      SELECT gaps FROM "ScopeState" WHERE "scopeKind" = 'purchaseEvent' AND "scopeKey" = ${legacyKey}`);
    expect(rows).toEqual([{ gaps: [] }]);
    expect(await waits()).toMatchObject([{ shortcode: purchase.shortcode }]);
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
