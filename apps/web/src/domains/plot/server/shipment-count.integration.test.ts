import { PLOT_PRESETS } from "@cubby/schemas/plot";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { shipmentScaffold } from "~/domains/shipment/server/repo/entity-repository";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { refreshDerivedForWrite } from "~/server/generic/derived/service/refresh";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
import { derivedComputes } from "~/server/workflows/derived-computes";

import { executePlotQuery } from "./engine";
import { executePlotShipmentRows } from "./shipment-rows";

describe("shipment.count", () => {
  const ctx = withTestDb();

  it("matches list and pivot counts for late evidence, carrier and status", async () => {
    const carrier = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Example Parcel Carrier",
    });
    const other = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Other Example Carrier",
    });
    const record = (
      key: string,
      carrierId: typeof carrier.shortcode,
      kind: "in_transit" | "delivered",
      day: string,
    ) =>
      recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/package",
            externalKey: key,
            capturedAt: "2026-08-01T16:00:00Z",
            content: key,
          },
          purchaseId: null,
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: key,
              distinctPackageEvidence: null,
              carrierId,
              carrierName: null,
              trackingNumber: key,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: "scan",
                  kind,
                  timeBasis: "stated_event",
                  time: { kind: "instant", value: `${day}T19:00:00Z` },
                  rawStatus: "Synthetic carrier scan",
                  location: null,
                  carrierId,
                  carrierName: null,
                  trackingNumber: key,
                },
              ],
            },
          ],
        },
        ctx.actor,
      );

    const captures = [
      await record(
        "SYNTH-111111",
        carrier.shortcode,
        "delivered",
        "2026-04-06",
      ),
      await record(
        "SYNTH-222222",
        carrier.shortcode,
        "in_transit",
        "2026-04-08",
      ),
      await record("SYNTH-333333", other.shortcode, "delivered", "2026-04-06"),
      await record(
        "SYNTH-444444",
        carrier.shortcode,
        "delivered",
        "2026-05-06",
      ),
    ];
    const ids = await resolveLiveShortcodes(
      ctx.db,
      captures.flatMap(({ shipmentIds }) => shipmentIds),
      "shipment",
    );
    await refreshDerivedForWrite(ctx.db, derivedComputes, [
      {
        table: "Shipment",
        ids: [...ids.values()],
        columns: ["createdAt"],
        created: true,
      },
    ]);

    const dateFrom = "2026-04-01";
    const dateTo = "2026-04-30";
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const result = await executePlotQuery(
      context,
      {
        dateFrom,
        dateTo,
        granularity: "month",
        compare: "none",
        series: [
          {
            metric: "shipment.count",
            groupBy: "shipmentStatus",
            filters: { carrier: carrier.shortcode },
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );

    // April has three active packages and two confirmed deliveries. Neither
    // delivered package has an order link. May and August must stay out.
    const detail = await executePlotShipmentRows(context, {
      dateFrom,
      dateTo,
      basis: "order",
      inclusion: "all",
      sortBy: "date",
      sortDir: "asc",
      page: 1,
      pageSize: 25,
    });
    expect(detail).toMatchObject({
      totalCohort: 2,
      eligibleCount: 0,
      excludedCount: 2,
      p50: null,
      p90: null,
    });
    expect(detail.rows.map((row) => row.exclusionReason)).toEqual([
      "missing_purchase_link",
      "missing_purchase_link",
    ]);
    expect(detail.rows.map((row) => row.shipmentId).sort()).toEqual(
      [...captures[0]!.shipmentIds, ...captures[2]!.shipmentIds].sort(),
    );

    // The carrier report uses activity dates. The in-transit record belongs
    // here even though it has no delivery, and May stays outside April.
    const preset = PLOT_PRESETS.find(
      (p) => p.id === "shipments-carrier-volume",
    )!;
    const activity = await executePlotQuery(
      context,
      {
        dateFrom,
        dateTo,
        granularity: "month",
        compare: "previous_period",
        exactPivot: true,
        series: [...preset.series],
      },
      { loadCoachingOverview: vi.fn() },
    );
    expect(activity.series.find((s) => s.role === "rollup")?.count).toBe(3);
    for (const [carrierId, expected] of [
      [carrier.shortcode, captures.slice(0, 2)],
      [other.shortcode, captures.slice(2, 3)],
    ] as const) {
      const bucket = activity.series.find((s) => s.breakdownKey === carrierId);
      expect(bucket?.count).toBe(expected.length);
      expect(bucket?.drill).toMatchObject({
        dateFilterId: "activityDate",
        filters: [{ id: "carrierId", value: [carrierId] }],
      });
      const evidence = await shipmentScaffold.read(ctx.db, {
        filters: {
          activityDateFrom: dateFrom,
          activityDateTo: dateTo,
          carrierId: [carrierId],
        },
        pagination: { pageIndex: 0, pageSize: 20 },
        sorts: [],
        readIntent: "page",
      });
      expect(evidence.data.map((row) => row.id).sort()).toEqual(
        expected.flatMap((capture) => capture.shipmentIds).sort(),
      );
    }
    const split = await executePlotQuery(
      context,
      {
        dateFrom,
        dateTo,
        granularity: "week",
        compare: "previous_period",
        series: [
          {
            metric: "shipment.count",
            dimensions: ["carrier", "shipmentStatus", "vendor"],
            seriesKey: "packages",
          },
          { metric: "shipment.order_to_delivery_p50_days" },
        ],
        formulas: [
          {
            id: "volume",
            label: "Incoming packages",
            expression: { nodes: [{ op: "ref", requestId: "packages" }] },
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );
    const volume = split.series.filter((s) => s.requestId === "packages");
    expect(
      volume.find((s) => s.role === "rollup" && !s.path?.length)?.count,
    ).toBe(3);
    expect(
      volume
        .filter((s) => s.path?.length === 3)
        .reduce((sum, s) => sum + (s.count ?? 0), 0),
    ).toBe(3);
    expect(split.formulas?.[0]?.total).toBe(3);
    expect(
      split.series
        .find((s) => s.metric === "shipment.order_to_delivery_p50_days")
        ?.meta?.eligibleCounts?.reduce((a, b) => a + b, 0),
    ).toBe(detail.totalCohort);

    const filters = {
      activityDateFrom: dateFrom,
      activityDateTo: dateTo,
      carrierId: [carrier.shortcode],
    };
    const pivot = await shipmentScaffold.read(ctx.db, {
      filters: withListGroupBy(filters, [{ key: "shipmentStatus" }]),
      pagination: { pageIndex: 0, pageSize: 20 },
      sorts: [],
      readIntent: "page",
    });
    expect(result.series.find(({ role }) => role === "rollup")?.count).toBe(2);
    expect(pivot.count).toBe(2);
    for (const status of ["delivered", "in_transit"]) {
      const series = result.series.find(
        ({ breakdownKey }) => breakdownKey === status,
      );
      expect(series?.values).toEqual([1]);
      expect(series?.drill).toMatchObject({
        dateFilterId: "activityDate",
        pivotGroupBy: "shipmentStatus",
        filters: [
          { id: "carrierId", value: [carrier.shortcode] },
          { id: "shipmentStatus", value: [status] },
        ],
      });
      const list = await shipmentScaffold.read(ctx.db, {
        filters: { ...filters, shipmentStatus: [status] },
        pagination: { pageIndex: 0, pageSize: 20 },
        sorts: [],
        readIntent: "count",
      });
      expect(list.count).toBe(series?.count);
      expect(pivot.groups?.find(({ path }) => path[0] === status)?.count).toBe(
        series?.count,
      );
    }
  });
});
