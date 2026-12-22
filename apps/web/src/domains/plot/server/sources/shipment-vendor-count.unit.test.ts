import {
  FILTER_ANY,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
} from "@cubby/schemas/filter-sentinel-fields";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
} from "~/domains/shipment/server/repo/shipment-vendor";
import { loadEntityScaffold } from "~/server/entity-kernel/plugins";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery } from "../engine";
import { MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS } from "../entity-pivot";
import { OTHER_BUCKET } from "../fold";
import { captureSql, summary } from "./entity-pivot.fixtures";

describe("shipment.count vendor multiple-merchants drill construction", () => {
  beforeAll(async () => {
    await loadEntityScaffold("shipment");
  }, 20_000);

  it("emits complement vendor filters for Multiple merchants and Other containing Multiple merchants", async () => {
    const april = "2026-04-01";
    const { db, queries } = captureSql(() => [
      [
        {
          ids: [],
          count: 9,
          membershipCount: 9,
          memberships: [],
          groups: [
            summary(["VND-AAA1"], "Alpha Shop", 5, 9),
            summary(["VND-AAA1", april], april, 5, 5),
            summary(["VND-BBB2"], "Beta Shop", 2, 9),
            summary(["VND-BBB2", april], april, 2, 2),
            summary(
              [SHIPMENT_MULTIPLE_MERCHANTS_KEY],
              SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
              1,
              9,
            ),
            summary([SHIPMENT_MULTIPLE_MERCHANTS_KEY, april], april, 1, 1),
            summary([FILTER_NONE], "No vendor", 1, 9),
            summary([FILTER_NONE, april], april, 1, 1),
          ],
          margins: [
            {
              dimensions: [1],
              dimensionKeys: ["activityDate"],
              path: [april],
              count: 9,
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

    const full = await executePlotQuery(
      context,
      {
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        granularity: "month",
        compare: "none",
        series: [{ metric: "shipment.count", groupBy: "vendor" }],
      },
      { loadCoachingOverview: vi.fn() },
    );

    expect(queries[0]?.text).toContain("ShipmentItem");
    expect(queries[0]?.values).toContain(SHIPMENT_MULTIPLE_MERCHANTS_KEY);
    expect(queries[0]?.values).toContain(SHIPMENT_MULTIPLE_MERCHANTS_LABEL);

    const multi = full.series.find(
      (s) => s.breakdownKey === SHIPMENT_MULTIPLE_MERCHANTS_KEY,
    );
    expect(multi?.drill).toMatchObject({
      entity: "shipment",
      pivotGroupBy: "merchantGroupId",
      filters: [
        {
          id: "merchantGroupId",
          value: [
            FILTER_ANY,
            `${FILTER_NOT_PREFIX}VND-AAA1`,
            `${FILTER_NOT_PREFIX}VND-BBB2`,
          ],
        },
      ],
    });

    const folded = await executePlotQuery(
      context,
      {
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        granularity: "month",
        compare: "none",
        series: [{ metric: "shipment.count", groupBy: "vendor", topN: 1 }],
      },
      { loadCoachingOverview: vi.fn() },
    );

    const other = folded.series.find((s) => s.breakdownKey === OTHER_BUCKET);
    expect(other?.count).toBe(3);
    expect(other?.drill).toMatchObject({
      entity: "shipment",
      pivotGroupBy: "merchantGroupId",
      filters: [
        {
          id: "merchantGroupId",
          value: [FILTER_ANY, `${FILTER_NOT_PREFIX}VND-AAA1`],
        },
      ],
    });
  });

  it("suppresses the Multiple merchants drill cleanly when single-merchant siblings exceed the drill bound", async () => {
    const april = "2026-04-01";
    const vendorGroups = Array.from(
      { length: MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS + 1 },
      (_, index) => {
        const code = `VND-${String(index).padStart(4, "0")}`;
        return [
          summary([code], `Merchant ${index}`, 2, 105),
          summary([code, april], april, 2, 2),
        ];
      },
    ).flat();
    const { db } = captureSql(() => [
      [
        {
          ids: [],
          count: 105,
          membershipCount: 105,
          memberships: [],
          groups: [
            summary(
              [SHIPMENT_MULTIPLE_MERCHANTS_KEY],
              SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
              3,
              105,
            ),
            summary([SHIPMENT_MULTIPLE_MERCHANTS_KEY, april], april, 3, 3),
            ...vendorGroups,
          ],
          margins: [
            {
              dimensions: [1],
              dimensionKeys: ["activityDate"],
              path: [april],
              count: 105,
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
        dateTo: "2026-04-30",
        granularity: "month",
        compare: "none",
        series: [{ metric: "shipment.count", groupBy: "vendor", topN: 5 }],
      },
      { loadCoachingOverview: vi.fn() },
    );

    const multi = result.series.find(
      (s) => s.breakdownKey === SHIPMENT_MULTIPLE_MERCHANTS_KEY,
    );
    expect(multi?.count).toBe(3);
    expect(multi?.drill).toBeNull();
  });
});
