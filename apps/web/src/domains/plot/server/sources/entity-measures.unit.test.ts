import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { drizzle } from "drizzle-orm/node-postgres";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { loadEntityScaffold } from "~/server/entity-kernel/plugins";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery } from "../engine";
import { OTHER_BUCKET, ROLLUP_BUCKET } from "../fold";

function captureSql(rowsForQuery: (callIndex: number) => unknown[]) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const fakePool = {
    query: async (
      config: { text: string; values?: unknown[]; rowMode?: string },
      params?: unknown[],
    ) => {
      const idx = queries.length;
      queries.push({
        text: config.text,
        values: params ?? config.values ?? [],
      });
      const rows = rowsForQuery(idx);
      if (config.rowMode === "array") {
        return { rows, rowCount: rows.length };
      }
      return {
        rows: rows.map((row) =>
          Array.isArray(row) ? { payload: row[0] } : { payload: row },
        ),
        rowCount: rows.length,
      };
    },
  };
  const client = drizzle({ client: fakePool as never });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, queries };
}

const summary = (
  path: string[],
  label: string,
  count: number,
  parentCount = count,
) => ({
  key: JSON.stringify(path),
  path,
  label,
  count,
  parentCount,
  fraction: parentCount ? count / parentCount : null,
  overlapping: false,
  subtree: false,
  metrics: {},
});

describe("entity-measures dimensions[] execution", () => {
  beforeAll(async () => {
    await loadEntityScaffold("shipment");
  }, 20_000);

  it("executes shipment.count with 3 categorical dimensions + independent time and keyed margins", async () => {
    const april = "2026-04-01";
    const may = "2026-05-01";
    const { db, queries } = captureSql(() => [
      [
        {
          ids: [],
          count: 4,
          membershipCount: 4,
          memberships: [],
          groups: [
            summary(["VND-CAR1"], "Carrier Alpha", 3, 4),
            summary(["VND-CAR1", "delivered"], "Delivered", 2, 3),
            summary(["VND-CAR1", "delivered", "VND-SHP1"], "Shop One", 2, 2),
            summary(["VND-CAR1", "delivered", "VND-SHP1", april], april, 2, 2),
            summary(["VND-CAR1", "in_transit"], "In transit", 1, 3),
            summary(["VND-CAR1", "in_transit", "VND-SHP2"], "Shop Two", 1, 1),
            summary(["VND-CAR1", "in_transit", "VND-SHP2", may], may, 1, 1),
            summary([FILTER_NONE], "No carrier", 1, 4),
            summary([FILTER_NONE, "delivered"], "Delivered", 1, 1),
            summary([FILTER_NONE, "delivered", FILTER_NONE], "No vendor", 1, 1),
            summary([FILTER_NONE, "delivered", FILTER_NONE, may], may, 1, 1),
          ],
          margins: [
            {
              dimensions: [3],
              dimensionKeys: ["activityDate"],
              path: [april],
              count: 2,
              metrics: {},
            },
            {
              dimensions: [3],
              dimensionKeys: ["activityDate"],
              path: [may],
              count: 2,
              metrics: {},
            },
            {
              dimensions: [0, 3],
              dimensionKeys: ["carrierId", "activityDate"],
              path: ["VND-CAR1", april],
              count: 2,
              metrics: {},
            },
            {
              dimensions: [0, 3],
              dimensionKeys: ["carrierId", "activityDate"],
              path: ["VND-CAR1", may],
              count: 1,
              metrics: {},
            },
            {
              dimensions: [0, 3],
              dimensionKeys: ["carrierId", "activityDate"],
              path: [FILTER_NONE, may],
              count: 1,
              metrics: {},
            },
            {
              dimensions: [0, 1, 3],
              dimensionKeys: ["carrierId", "shipmentStatus", "activityDate"],
              path: ["VND-CAR1", "delivered", april],
              count: 2,
              metrics: {},
            },
            {
              dimensions: [0, 1, 3],
              dimensionKeys: ["carrierId", "shipmentStatus", "activityDate"],
              path: ["VND-CAR1", "in_transit", may],
              count: 1,
              metrics: {},
            },
            {
              dimensions: [0, 1, 3],
              dimensionKeys: ["carrierId", "shipmentStatus", "activityDate"],
              path: [FILTER_NONE, "delivered", may],
              count: 1,
              metrics: {},
            },
          ],
          metrics: {},
        },
      ],
    ]);

    const context = {
      db,
      actorContext: { channel: "mcp" },
    } as AuthenticatedOperationContext;

    const result = await executePlotQuery(
      context,
      {
        dateFrom: "2026-04-01",
        dateTo: "2026-05-31",
        granularity: "month",
        compare: "none",
        series: [
          {
            metric: "shipment.count",
            dimensions: ["carrier", "shipmentStatus", "vendor"],
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );

    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toContain('from "Shipment"');
    expect(queries[0]?.text).toContain("path[1:4]");
    expect(queries[0]?.values).toEqual(
      expect.arrayContaining([
        JSON.stringify(["activityDate"]),
        JSON.stringify(["carrierId", "activityDate"]),
        JSON.stringify(["carrierId", "shipmentStatus", "activityDate"]),
      ]),
    );
    expect(queries[0]?.values.slice(-2)).toEqual([0, 0]);

    const rollup = result.series.find(
      (s) => s.role === "rollup" && !s.path?.length,
    );
    expect(rollup).toMatchObject({
      breakdownKey: ROLLUP_BUCKET,
      values: [2, 2],
      total: 4,
      count: 4,
    });

    const carrierSubtotal = result.series.find(
      (s) => s.path?.length === 1 && s.path[0]?.key === "VND-CAR1",
    );
    expect(carrierSubtotal).toMatchObject({
      role: "rollup",
      values: [2, 1],
      total: 3,
      drill: {
        entity: "shipment",
        pivotGroupBy: "shipmentStatus",
        dateFilterId: "activityDate",
        filters: [{ id: "carrierId", value: ["VND-CAR1"] }],
      },
    });

    const leaf = result.series.find(
      (s) =>
        s.path?.length === 3 &&
        s.path[0]?.key === "VND-CAR1" &&
        s.path[1]?.key === "delivered" &&
        s.path[2]?.key === "VND-SHP1",
    );
    expect(leaf).toMatchObject({
      values: [2, 0],
      total: 2,
      drill: {
        entity: "shipment",
        pivotGroupBy: "merchantGroupId",
        dateFilterId: "activityDate",
        filters: [
          { id: "carrierId", value: ["VND-CAR1"] },
          { id: "shipmentStatus", value: ["delivered"] },
          { id: "merchantGroupId", value: ["VND-SHP1"] },
        ],
      },
    });

    const unknownLeaf = result.series.find(
      (s) =>
        s.path?.length === 3 &&
        s.path[0]?.key === FILTER_NONE &&
        s.path[2]?.key === FILTER_NONE,
    );
    expect(unknownLeaf).toMatchObject({
      role: "unresolved",
      values: [0, 1],
      drill: {
        entity: "shipment",
        filters: [
          { id: "carrierId", value: [FILTER_NONE] },
          { id: "shipmentStatus", value: ["delivered"] },
          { id: "merchantGroupId", value: [FILTER_NONE] },
        ],
      },
    });
  });

  it("memoizes identical entity grouped queries and aligns current/prior Other and Unknown", async () => {
    const currentMonth = "2026-04-01";
    const priorMonth = "2026-03-01";
    const currentPayload = {
      ids: [],
      count: 3,
      membershipCount: 3,
      memberships: [],
      groups: [
        summary(["VND-CAR1"], "Carrier Alpha", 2, 3),
        summary(["VND-CAR1", currentMonth], currentMonth, 2, 2),
        summary(["VND-CAR2"], "Carrier Beta", 1, 3),
        summary(["VND-CAR2", currentMonth], currentMonth, 1, 1),
      ],
      margins: [
        {
          dimensions: [1],
          dimensionKeys: ["activityDate"],
          path: [currentMonth],
          count: 3,
          metrics: {},
        },
      ],
      metrics: {},
    };
    const priorPayload = {
      ids: [],
      count: 2,
      membershipCount: 2,
      memberships: [],
      groups: [
        summary(["VND-CAR1"], "Carrier Alpha", 1, 2),
        summary(["VND-CAR1", priorMonth], priorMonth, 1, 1),
        summary(["VND-CAR3"], "Carrier Gamma", 1, 2),
        summary(["VND-CAR3", priorMonth], priorMonth, 1, 1),
      ],
      margins: [
        {
          dimensions: [1],
          dimensionKeys: ["activityDate"],
          path: [priorMonth],
          count: 2,
          metrics: {},
        },
      ],
      metrics: {},
    };

    const { db, queries } = captureSql((idx) => [
      [idx === 0 ? currentPayload : priorPayload],
    ]);
    const context = {
      db,
      actorContext: { channel: "mcp" },
    } as AuthenticatedOperationContext;

    const result = await executePlotQuery(
      context,
      {
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        granularity: "month",
        compare: "previous_period",
        series: [
          {
            seriesKey: "first",
            metric: "shipment.count",
            dimensions: ["carrier"],
            topN: 1,
          },
          {
            seriesKey: "second",
            metric: "shipment.count",
            dimensions: ["carrier"],
            topN: 1,
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );

    // 2 SQL queries total (current + prior), NOT 4, thanks to per-request memoization.
    expect(queries).toHaveLength(2);

    const other = result.series.find(
      (s) => s.requestId === "first" && s.role === "other",
    );
    expect(other).toMatchObject({
      breakdownKey: OTHER_BUCKET,
      label: "Other (1)",
      values: [1],
      total: 1,
      compareValues: [1],
      compareTotal: 1,
      path: [{ dimension: "carrier", key: OTHER_BUCKET, label: "Other (1)" }],
      drill: {
        entity: "shipment",
        filters: [{ id: "carrierId", value: ["VND-CAR2"] }],
      },
    });
  });
});
