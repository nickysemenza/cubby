import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { readFinanceAnomalies } from "~/domains/observability/server/repo/finance-anomalies";
import { readRunHealthRows } from "~/domains/run/server/repo/run-health";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { runStep } from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery } from "./engine";
import { executePlotSparklines } from "./sparklines";

describe("batched plot reads", () => {
  const ctx = withTestDb();
  const dates = {
    dateFrom: "2026-04-01",
    dateTo: "2026-05-31",
    granularity: "month",
  } as const;

  it("runs an empty grouped planting.count plot read without failing", async () => {
    const result = await executePlotQuery(
      { db: ctx.db, actorContext: ctx.actor } as AuthenticatedOperationContext,
      {
        ...dates,
        series: [{ metric: "planting.count", groupBy: "plantId" }],
        compare: "none",
      },
      { loadCoachingOverview: vi.fn() },
    );
    expect(result.series.find((s) => s.role === "rollup")?.count).toBe(0);
  });

  it("reads measured steps and shows Run history through grouped counts and purpose sparks", async () => {
    const run = await insertFieldsFixture(ctx.db, "run", {
      purpose: "derived_refresh",
      trigger: "scheduled",
      actorName: "Synthetic agent",
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic@example.test",
      createdAt: new Date("2026-04-06T18:00:00Z"),
      status: "completed",
      routine: true,
    });
    const startedAt = new Date("2026-04-06T18:00:02Z");
    const endedAt = new Date("2026-04-06T18:00:03.234Z");
    await getDb(ctx.db)
      .insert(runStep)
      .values([
        {
          runId: run.id,
          key: "scan",
          label: "Scan",
          position: 0,
          state: "done",
          startedAt,
          endedAt,
        },
        {
          runId: run.id,
          key: "pending",
          label: "Pending",
          position: 1,
          state: "queued",
        },
      ]);

    const health = await readRunHealthRows(ctx.db, run.id, endedAt);
    expect(health.passes).toEqual([
      {
        source: "step",
        key: "scan",
        label: "Scan",
        sampleCount: 1,
        lastDurationMs: 1234,
        p50DurationMs: 1234,
        durationHistory: [{ at: endedAt.toISOString(), ms: 1234 }],
      },
    ]);

    const actor = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const regular = await executePlotQuery(
      actor,
      {
        ...dates,
        series: [{ metric: "run.count", groupBy: "routine" }],
        compare: "none",
      },
      { loadCoachingOverview: vi.fn() },
    );
    const routine = regular.series.find(
      ({ breakdownKey }) => breakdownKey === "true",
    );
    expect(routine?.values).toEqual([1, 0]);
    expect(routine?.drill?.filters).toContainEqual({
      id: "routine",
      value: true,
    });
    const sparklines = await executePlotSparklines(actor, {
      ...dates,
      metric: "run.count",
      dimension: "purpose",
      ids: ["derived_refresh", "bad-purpose"],
    });
    expect(sparklines.seriesById).toMatchObject({
      derived_refresh: { values: [1, null] },
    });
    expect(Object.keys(sparklines.seriesById)).toEqual(["derived_refresh"]);
  });

  it("compares the same step across prior Runs without importing unrelated or later timings", async () => {
    async function sample(
      day: number,
      ms: number,
      routine = true,
      key = "scan",
    ) {
      const createdAt = new Date(Date.UTC(2026, 3, day, 12));
      const endedAt = new Date(createdAt.getTime() + ms);
      const run = await insertFieldsFixture(ctx.db, "run", {
        purpose: "derived_refresh",
        trigger: "scheduled",
        actorName: "Sample",
        actorUserId: ctx.actor.userId,
        actorEmail: "sample@example.test",
        status: "completed",
        createdAt,
        endedAt,
        routine,
      });
      await getDb(ctx.db)
        .insert(runStep)
        .values({
          runId: run.id,
          key,
          label: "Step " + day,
          position: 0,
          state: "done",
          startedAt: createdAt,
          endedAt,
        });
      return run;
    }
    await sample(1, 100);
    await sample(2, 700, false);
    await sample(3, 900, true, "process");
    const anchor = await sample(4, 200);
    await sample(5, 800);
    const health = await readRunHealthRows(ctx.db, anchor.id, new Date());
    expect(health.passes).toEqual([
      {
        source: "step",
        key: "scan",
        label: "Step 4",
        sampleCount: 2,
        lastDurationMs: 200,
        p50DurationMs: 150,
        durationHistory: [
          { at: "2026-04-01T12:00:00.100Z", ms: 100 },
          { at: "2026-04-04T12:00:00.200Z", ms: 200 },
        ],
      },
    ]);
  });

  it("matches parent category allocations and preserves an observed zero", async () => {
    const parent = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Example parent",
    });
    const child = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Example child",
      parentId: parent.id,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Zero-cost synthetic line",
      lineKind: "principal",
      costType: "materials",
      cost: 0n,
      date: "2026-04-06",
      spendingCategoryId: child.id,
    });
    const actor = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const spark = await executePlotSparklines(actor, {
      ...dates,
      metric: "expense.spending_net",
      dimension: "spendingCategory",
      ids: [child.shortcode],
      filters: { spendingCategoryParent: parent.shortcode },
    });
    expect(spark.seriesById[child.shortcode]).toMatchObject({
      values: [0, null],
      total: 0,
      min: 0,
    });
  });

  it("batches exact category trends over the same spend as category spikes", async () => {
    const parent = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Example parent",
    });
    const child = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Example child",
      parentId: parent.id,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Example vendor",
    });
    const charge = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      spendingCategoryId: parent.id,
      date: "2026-04-06",
    });
    for (const values of [
      { date: "2026-04-06", cost: 3000n },
      { date: "2026-05-06", cost: 8000n },
      { date: "2026-05-06", cost: -1000n },
      { date: "2026-05-06", cost: 9000n, spendingCategoryId: child.id },
      { date: "2026-05-06", cost: 500n, future: true },
      { date: "2026-05-06", cost: 500n, deletedAt: new Date() },
      {
        date: null,
        cost: 0n,
        spendingCategoryId: child.id,
      },
    ]) {
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Synthetic line",
        lineKind: "principal",
        costType: "materials",
        purchaseId: charge.id,
        ...values,
      });
    }
    const actor = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const { seriesById } = await executePlotSparklines(actor, {
      ...dates,
      metric: "expense.spending_net",
      dimension: "spendingCategory",
      categoryMode: "exact",
      ids: [parent.shortcode, child.id],
    });
    expect(seriesById[parent.shortcode]?.values).toEqual([3000, 7000]);
    expect(seriesById[child.id]?.values).toEqual([0, 9000]);

    const report = await readFinanceAnomalies(
      ctx.db,
      new Date("2026-05-31T19:00:00Z"),
    );
    expect(report.categorySpikes).toMatchObject([
      {
        categoryShortcode: parent.shortcode,
        current30dCents: seriesById[parent.shortcode]!.latest,
        trailingAvgCents: 1000,
      },
    ]);
  });

  it("uses a fixed SQL budget for five and fifty distinct visible vendors", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 50; index++) {
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: "Sample supplier " + index,
      });
      ids.push(vendor.shortcode);
    }
    const actor = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    for (const metric of [
      "expense.spending_net",
      "purchase.count",
      "email.count",
    ] as const) {
      const measure = (size: number) =>
        withDatabaseOperationMetrics(async (metrics) => {
          const result = await executePlotSparklines(actor, {
            ...dates,
            metric,
            dimension: "vendor",
            ids: ids.slice(0, size),
          });
          expect(Object.keys(result.seriesById)).toHaveLength(size);
          return metrics.queryCount;
        });
      const small = await measure(5);
      expect(small).toBeGreaterThan(0);
      expect({ metric, queryCount: await measure(50) }).toEqual({
        metric,
        queryCount: small,
      });
    }
  });

  it("returns an empty Mail coverage series for a visible Vendor and omits deleted Vendors", async () => {
    const live = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Vendor",
    });
    const deleted = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Deleted Synthetic Vendor",
      deletedAt: new Date("2026-04-07T18:00:00Z"),
    });
    const actor = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const { seriesById } = await executePlotSparklines(actor, {
      ...dates,
      metric: "email.count",
      dimension: "vendor",
      ids: [live.shortcode, deleted.shortcode],
    });
    expect(seriesById).toEqual({
      [live.shortcode]: {
        values: [null, null],
        total: 0,
        min: null,
        p50: null,
        max: null,
        latest: null,
        priorPeriodDeltaPct: null,
      },
    });
  });
});
