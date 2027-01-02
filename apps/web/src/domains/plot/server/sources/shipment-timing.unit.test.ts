import {
  plotShipmentRowsOutputSchema,
  SHIPMENT_TIMING_METRICS,
  UNKNOWN_CARRIER_KEY,
} from "@cubby/schemas/plot";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { describe, expect, it } from "vite-plus/test";

import { OTHER_BUCKET, ROLLUP_BUCKET } from "../fold";
import { buildPlotShipmentRowsOutput } from "../shipment-rows";
import { buildTimeSpine } from "../spine";
import type { PlotSourceContext } from "../types";
import { runShipmentPlotSource } from "./shipment";
import {
  buildShipmentTimingSeries,
  evaluateShipmentTiming,
  interpolatedPercentile,
  UNKNOWN_CARRIER_LABEL,
  type ShipmentTimingInput,
  type ShipmentTimingObservationRecord,
} from "./shipment-timing";

function makeObs(
  id: string,
  kind: ShipmentObservationInput["kind"],
  time: ShipmentObservationInput["time"],
  timeBasis?: ShipmentObservationInput["timeBasis"],
  superseded = false,
): ShipmentTimingObservationRecord {
  return {
    id,
    superseded,
    event: {
      sourceEventKey: id,
      kind,
      time,
      ...(timeBasis !== undefined ? { timeBasis } : {}),
      rawStatus: `Synthetic ${kind}`,
      location: null,
      carrierId: null,
      carrierName: null,
      trackingNumber: "SYNTH-0001",
    },
  };
}

function makeShipment(
  overrides: Partial<ShipmentTimingInput> & { id: string },
): ShipmentTimingInput {
  return {
    shortcode: `SHP-${overrides.id.toUpperCase()}`,
    name: `Synthetic package ${overrides.id}`,
    trackingNumber: `TRK-${overrides.id}`,
    purpose: "incoming",
    createdAt: new Date("2026-08-15T12:00:00Z"), // intentionally late import date
    carrierKey: "VND-CAR1",
    carrierLabel: "Example Express",
    carrierShortcode: "VND-CAR1",
    carrierLogoUrl: "https://cdn.example/carrier.png",
    merchantShortcode: "VND-MRC1",
    merchantName: "Example Merchant",
    merchantLogoUrl: "https://cdn.example/merchant.png",
    merchantCount: 1,
    purchaseShortcode: "PUR-0001",
    purchaseDate: "2026-04-01",
    observations: [],
    ...overrides,
  };
}

function makePlotCtx(
  metric: PlotSourceContext["request"]["metric"],
  opts: {
    dateFrom?: string;
    dateTo?: string;
    granularity?: PlotSourceContext["granularity"];
    groupBy?: PlotSourceContext["request"]["groupBy"];
    topN?: number;
  } = {},
): PlotSourceContext {
  const dateFrom = opts.dateFrom ?? "2026-04-01";
  const dateTo = opts.dateTo ?? "2026-05-31";
  const granularity = opts.granularity ?? "month";
  const spine = buildTimeSpine(dateFrom, dateTo, granularity);
  const unit = metric.endsWith("_hours") ? "hours" : "days";
  const agg = metric.includes("p50") ? "p50" : "p90";
  return {
    operationContext: {} as PlotSourceContext["operationContext"],
    dateFrom,
    dateTo,
    granularity,
    compare: "none",
    compareRange: null,
    spine,
    compareSpine: null,
    request: {
      metric,
      groupBy: opts.groupBy,
      topN: opts.topN,
    },
    requestId: "s0",
    descriptor: {
      id: metric,
      source: "shipment",
      label: metric,
      shortLabel: metric,
      domain: "shipments",
      description: "Synthetic test descriptor",
      unit,
      missingPolicy: "gap",
      defaultAggregation: agg,
      defaultChart: "line",
      additive: false,
      countNoun: ["package", "packages"],
      entity: "shipment",
      supportedGranularities: ["day", "week", "month"],
      supportedGroupBys: ["carrier"],
      supportedFilters: ["carrier"],
      requiresHealthAccess: false,
      supportsCompare: false,
    },
    seriesIndex: 0,
    queryCache: new Map(),
  };
}

describe("evaluateShipmentTiming — acceptance fixtures", () => {
  it("handles a split order delivered across months, counting each incoming package in its delivery month", () => {
    const box1 = evaluateShipmentTiming(
      makeShipment({
        id: "split-1",
        purchaseDate: "2026-03-28",
        observations: [
          makeObs(
            "d1",
            "delivered",
            { kind: "instant", value: "2026-04-02T19:00:00Z" },
            "stated_event",
          ),
        ],
      }),
    );
    const box2 = evaluateShipmentTiming(
      makeShipment({
        id: "split-2",
        purchaseDate: "2026-03-28",
        observations: [
          makeObs(
            "d2",
            "delivered",
            { kind: "instant", value: "2026-05-03T19:00:00Z" },
            "stated_event",
          ),
        ],
      }),
    );

    expect(box1.cohortDay).toBe("2026-04-02");
    expect(box1.orderToDelivery).toEqual({
      eligible: true,
      days: 5,
      legacyTimeBasis: false,
    });
    expect(box2.cohortDay).toBe("2026-05-03");
    expect(box2.orderToDelivery).toEqual({
      eligible: true,
      days: 36,
      legacyTimeBasis: false,
    });

    const ctx = makePlotCtx("shipment.order_to_delivery_p50_days");
    const [series] = buildShipmentTimingSeries(ctx, [box1, box2], "order", 0.5);
    expect(series?.values).toEqual([5, 36]);
    expect(series?.meta?.sampleCounts).toEqual([1, 1]);
    expect(series?.meta?.eligibleCounts).toEqual([1, 1]);
  });

  it("excludes open packages and delivery estimates from the delivery cohort", () => {
    const openPkg = evaluateShipmentTiming(
      makeShipment({
        id: "open",
        observations: [
          makeObs(
            "t1",
            "in_transit",
            { kind: "instant", value: "2026-04-05T18:00:00Z" },
            "stated_event",
          ),
          makeObs(
            "e1",
            "delivered",
            { kind: "date", value: "2026-04-08" },
            "estimate",
          ),
        ],
      }),
    );
    expect(openPkg.cohortDay).toBeNull();
    expect(openPkg.carrierTransit).toEqual({
      eligible: false,
      reason: "undatable_delivery",
    });
  });

  it("excludes shipments shared by multiple distinct order dates", () => {
    const multiOrder = evaluateShipmentTiming(
      makeShipment({
        id: "multi-order",
        purchaseDate: "2026-04-01",
        distinctOrderDates: ["2026-04-01", "2026-04-03"],
        observations: [
          makeObs(
            "d1",
            "delivered",
            { kind: "date", value: "2026-04-06" },
            "stated_event",
          ),
        ],
      }),
    );
    expect(multiOrder.cohortDay).toBe("2026-04-06");
    expect(multiOrder.orderToDelivery).toEqual({
      eligible: false,
      reason: "multiple_order_dates",
    });
  });

  it("preserves same-day arrival as 0 days (never null)", () => {
    const sameDay = evaluateShipmentTiming(
      makeShipment({
        id: "same-day",
        purchaseDate: "2026-04-10",
        observations: [
          makeObs(
            "v1",
            "vendor_shipped",
            { kind: "date", value: "2026-04-10" },
            "stated_event",
          ),
          makeObs(
            "d1",
            "delivered",
            { kind: "instant", value: "2026-04-10T22:00:00Z" },
            "stated_event",
          ),
        ],
      }),
    );
    expect(sameDay.orderToDelivery).toEqual({
      eligible: true,
      days: 0,
      legacyTimeBasis: false,
    });
    expect(sameDay.noticeToDelivery).toMatchObject({
      eligible: true,
      days: 0,
    });
  });

  it("excludes missing order date, late dispatch notice, label-only, and conflicting deliveries", () => {
    const missingOrder = evaluateShipmentTiming(
      makeShipment({
        id: "missing-order",
        purchaseDate: null,
        purchaseShortcode: null,
        observations: [
          makeObs(
            "d1",
            "delivered",
            { kind: "date", value: "2026-04-12" },
            "stated_event",
          ),
        ],
      }),
    );
    expect(missingOrder.orderToDelivery).toEqual({
      eligible: false,
      reason: "missing_purchase_link",
    });

    const lateNotice = evaluateShipmentTiming(
      makeShipment({
        id: "late-notice",
        observations: [
          makeObs(
            "n1",
            "vendor_shipped",
            { kind: "date", value: "2026-04-14" },
            "notification_received",
          ),
          makeObs(
            "d1",
            "delivered",
            { kind: "date", value: "2026-04-12" },
            "stated_event",
          ),
        ],
      }),
    );
    expect(lateNotice.noticeToDelivery).toEqual({
      eligible: false,
      reason: "negative_duration",
    });

    const labelOnly = evaluateShipmentTiming(
      makeShipment({
        id: "label-only",
        observations: [
          makeObs(
            "l1",
            "label_created",
            { kind: "date", value: "2026-04-10" },
            "stated_event",
          ),
          makeObs(
            "d1",
            "delivered",
            { kind: "date", value: "2026-04-12" },
            "stated_event",
          ),
        ],
      }),
    );
    expect(labelOnly.noticeToDelivery).toEqual({
      eligible: false,
      reason: "label_only",
    });

    const conflicting = evaluateShipmentTiming(
      makeShipment({
        id: "conflict",
        observations: [
          makeObs(
            "d1",
            "delivered",
            { kind: "date", value: "2026-04-12" },
            "stated_event",
          ),
          makeObs(
            "d2",
            "delivered",
            { kind: "date", value: "2026-04-13" },
            "stated_event",
          ),
        ],
      }),
    );
    expect(conflicting.orderToDelivery).toEqual({
      eligible: false,
      reason: "conflicting_delivery_dates",
    });
    expect(conflicting.carrierTransit).toEqual({
      eligible: false,
      reason: "conflicting_delivery_times",
    });
  });

  it("handles daylight-saving transitions accurately for both exact hours and calendar days", () => {
    // 2026-03-08 is US spring-forward (23-hour day in America/Los_Angeles)
    const dst = evaluateShipmentTiming(
      makeShipment({
        id: "dst",
        purchaseDate: "2026-03-07",
        observations: [
          makeObs(
            "p1",
            "carrier_possession",
            { kind: "instant", value: "2026-03-08T01:30:00-08:00" },
            "stated_event",
          ),
          makeObs(
            "d1",
            "delivered",
            { kind: "instant", value: "2026-03-08T03:30:00-07:00" },
            "stated_event",
          ),
        ],
      }),
    );
    // 01:30 PST (09:30Z) to 03:30 PDT (10:30Z) is exactly 1 hour, not 2.
    expect(dst.carrierTransit).toEqual({ eligible: true, hours: 1 });
    expect(dst.orderToDelivery).toEqual({
      eligible: true,
      days: 1,
      legacyTimeBasis: false,
    });
  });

  it("prefers authoritative exact instants over compatible coarse siblings, rejects incompatible ones, and ignores superseded observations", () => {
    const compatible = evaluateShipmentTiming(
      makeShipment({
        id: "compat",
        observations: [
          makeObs(
            "p-exact",
            "carrier_possession",
            { kind: "instant", value: "2026-04-05T16:00:00Z" },
            "stated_event",
          ),
          makeObs(
            "p-coarse",
            "carrier_possession",
            { kind: "date", value: "2026-04-05" },
            "stated_event",
          ),
          makeObs(
            "d-exact-1",
            "delivered",
            { kind: "instant", value: "2026-04-06T16:00:00Z" },
            "stated_event",
          ),
          // Identical duplicate instant from a second capture
          makeObs(
            "d-exact-2",
            "delivered",
            { kind: "instant", value: "2026-04-06T16:00:00.000Z" },
            "stated_event",
          ),
          // Compatible coarse sibling on the same household day
          makeObs(
            "d-coarse",
            "delivered",
            { kind: "date", value: "2026-04-06" },
            "stated_event",
          ),
          // Superseded conflicting delivery is ignored
          makeObs(
            "d-old",
            "delivered",
            { kind: "date", value: "2026-04-09" },
            "stated_event",
            true,
          ),
        ],
      }),
    );
    expect(compatible.carrierTransit).toEqual({ eligible: true, hours: 24 });

    const incompatible = evaluateShipmentTiming(
      makeShipment({
        id: "incompat",
        observations: [
          makeObs(
            "p-exact",
            "carrier_possession",
            { kind: "instant", value: "2026-04-05T16:00:00Z" },
            "stated_event",
          ),
          makeObs(
            "d-exact",
            "delivered",
            { kind: "instant", value: "2026-04-06T16:00:00Z" },
            "stated_event",
          ),
          makeObs(
            "d-coarse-diff",
            "delivered",
            { kind: "date", value: "2026-04-07" },
            "stated_event",
          ),
        ],
      }),
    );
    expect(incompatible.carrierTransit).toEqual({
      eligible: false,
      reason: "conflicting_delivery_times",
    });
  });

  it("never invents a timezone for local timestamps and flags legacy unknown timeBasis", () => {
    const localOnly = evaluateShipmentTiming(
      makeShipment({
        id: "local-legacy",
        purchaseDate: "2026-04-01",
        observations: [
          makeObs("p-local", "carrier_possession", {
            kind: "local",
            value: "2026-04-02T09:00:00",
            timezone: null,
          }),
          makeObs("d-local", "delivered", {
            kind: "local",
            value: "2026-04-04T15:00:00",
            timezone: null,
          }),
        ],
      }),
    );
    expect(localOnly.orderToDelivery).toEqual({
      eligible: true,
      days: 3,
      legacyTimeBasis: true,
    });
    expect(localOnly.carrierTransit).toEqual({
      eligible: false,
      reason: "coarse_delivery_time",
    });
  });

  it("reconciles grouped series, Other (pooled samples), Unknown carrier, exclusions, and contributing rows", () => {
    const facts = [
      // Carrier A: 2 eligible (2d, 4d) + 1 notification-only excluded
      evaluateShipmentTiming(
        makeShipment({
          id: "a1",
          carrierKey: "VEN-AAAA",
          carrierLabel: "Carrier A",
          carrierShortcode: "VEN-AAAA",
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "a1d",
              "delivered",
              { kind: "date", value: "2026-04-03" },
              "stated_event",
            ),
          ],
        }),
      ),
      evaluateShipmentTiming(
        makeShipment({
          id: "a2",
          carrierKey: "VEN-AAAA",
          carrierLabel: "Carrier A",
          carrierShortcode: "VEN-AAAA",
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "a2d",
              "delivered",
              { kind: "date", value: "2026-04-05" },
              "stated_event",
            ),
          ],
        }),
      ),
      evaluateShipmentTiming(
        makeShipment({
          id: "a3",
          carrierKey: "VEN-AAAA",
          carrierLabel: "Carrier A",
          carrierShortcode: "VEN-AAAA",
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "a3d",
              "delivered",
              { kind: "date", value: "2026-04-06" },
              "notification_received",
            ),
          ],
        }),
      ),
      // Carrier B (folded into Other when topN = 1): 1 eligible (10d), multi-merchant
      evaluateShipmentTiming(
        makeShipment({
          id: "b1",
          carrierKey: "VEN-BBBB",
          carrierLabel: "Carrier B",
          carrierShortcode: "VEN-BBBB",
          merchantCount: 2,
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "b1d",
              "delivered",
              { kind: "date", value: "2026-04-11" },
              "stated_event",
            ),
          ],
        }),
      ),
      // Carrier C (also folded into Other when topN = 1): 1 eligible (20d)
      evaluateShipmentTiming(
        makeShipment({
          id: "c1",
          carrierKey: "VEN-CCCC",
          carrierLabel: "Carrier C",
          carrierShortcode: "VEN-CCCC",
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "c1d",
              "delivered",
              { kind: "date", value: "2026-04-21" },
              "stated_event",
            ),
          ],
        }),
      ),
      // Unknown carrier: 1 eligible (6d)
      evaluateShipmentTiming(
        makeShipment({
          id: "u1",
          carrierKey: UNKNOWN_CARRIER_KEY,
          carrierLabel: UNKNOWN_CARRIER_LABEL,
          carrierShortcode: null,
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "u1d",
              "delivered",
              { kind: "date", value: "2026-04-07" },
              "stated_event",
            ),
          ],
        }),
      ),
    ];

    const ctx = makePlotCtx("shipment.order_to_delivery_p50_days", {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      groupBy: "carrier",
      topN: 1,
    });
    const series = buildShipmentTimingSeries(ctx, facts, "order", 0.5);

    const carrierA = series.find((s) => s.breakdownKey === "VEN-AAAA");
    const other = series.find((s) => s.breakdownKey === OTHER_BUCKET);
    const unknown = series.find((s) => s.breakdownKey === UNKNOWN_CARRIER_KEY);
    const rollup = series.find((s) => s.breakdownKey === ROLLUP_BUCKET);

    expect(carrierA?.total).toBe(3); // p50 of [2, 4]
    expect(carrierA?.meta?.sampleCounts).toEqual([2]);
    expect(carrierA?.meta?.eligibleCounts).toEqual([3]);
    expect(carrierA?.meta?.exclusions).toEqual([
      { reason: "notification_only_delivery", count: 1 },
    ]);

    expect(other?.role).toBe("other");
    expect(other?.label).toBe("Other (2)");
    expect(other?.total).toBe(15); // p50 of pooled [10, 20]
    expect(other?.meta?.sampleCounts).toEqual([2]);

    expect(unknown?.role).toBe("unresolved");
    expect(unknown?.total).toBe(6);

    expect(rollup?.total).toBe(6); // p50 of [2, 4, 6, 10, 20]
    expect(rollup?.meta?.eligibleCounts).toEqual([6]);
    expect(rollup?.meta?.sampleCounts).toEqual([5]);

    // Reconcile contributing rows for Other (exact complement of topN = ["VEN-AAAA"])
    const otherRows = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      carrier: OTHER_BUCKET,
      excludeCarriers: ["VEN-AAAA"],
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 25,
    });
    expect(otherRows.totalCohort).toBe(2);
    expect(otherRows.eligibleCount).toBe(2);
    expect(otherRows.p50).toBe(other?.total);
    expect(otherRows.p90).toBe(interpolatedPercentile([10, 20], 0.9));

    const multiMerchantRow = otherRows.rows.find(
      (r) => r.shipmentId === "SHP-B1",
    );
    expect(multiMerchantRow?.merchantName).toBe("Multiple merchants");
    expect(multiMerchantRow?.merchantId).toBeNull();
    expect(multiMerchantRow?.merchantLogoUrl).toBeNull();

    // Reconcile overall rows against rollup
    const allRows = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      inclusion: "all",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 1,
      pageSize: 25,
    });
    expect(allRows.totalCohort).toBe(6);
    expect(allRows.eligibleCount).toBe(5);
    expect(allRows.excludedCount).toBe(1);
    expect(allRows.p50).toBe(rollup?.total);
    expect(allRows.exclusions).toEqual(rollup?.meta?.exclusions);
  });

  it("memoizes shipment timing facts across order, notice, and carrier metrics sharing one queryCache", async () => {
    const sharedCache = new Map<string, Promise<unknown>>();
    const cachedFacts = [
      evaluateShipmentTiming(
        makeShipment({
          id: "memo-1",
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "m-pos",
              "carrier_possession",
              { kind: "instant", value: "2026-04-02T16:00:00Z" },
              "stated_event",
            ),
            makeObs(
              "m-del",
              "delivered",
              { kind: "instant", value: "2026-04-04T16:00:00Z" },
              "stated_event",
            ),
          ],
        }),
      ),
    ];
    sharedCache.set(
      JSON.stringify(["shipment.timing", "2026-04-01", "2026-05-31", null]),
      Promise.resolve(cachedFacts),
    );

    const orderCtx = {
      ...makePlotCtx("shipment.order_to_delivery_p50_days"),
      queryCache: sharedCache,
    };
    const noticeCtx = {
      ...makePlotCtx("shipment.notice_to_delivery_p50_days"),
      queryCache: sharedCache,
    };
    const carrierCtx = {
      ...makePlotCtx("shipment.transit_p50_hours"),
      queryCache: sharedCache,
    };

    const [orderRes, noticeRes, carrierRes] = await Promise.all([
      runShipmentPlotSource(orderCtx),
      runShipmentPlotSource(noticeCtx),
      runShipmentPlotSource(carrierCtx),
    ]);

    expect(orderRes.series[0]?.total).toBe(3);
    expect(noticeRes.series[0]?.total).toBe(2);
    expect(carrierRes.series[0]?.total).toBe(48);
  });

  it("keeps conflicting delivery dates on one window-independent cohort day across chart and drills", () => {
    const conflicting = evaluateShipmentTiming(
      makeShipment({
        id: "conflict-cross-month",
        purchaseDate: "2026-11-01",
        observations: [
          makeObs(
            "d-nov",
            "delivered",
            { kind: "date", value: "2026-11-03" },
            "stated_event",
          ),
          makeObs(
            "d-dec",
            "delivered",
            { kind: "date", value: "2026-12-05" },
            "stated_event",
          ),
        ],
      }),
    );
    const cleanNov = evaluateShipmentTiming(
      makeShipment({
        id: "clean-nov",
        purchaseDate: "2026-11-05",
        observations: [
          makeObs(
            "d-clean",
            "delivered",
            { kind: "date", value: "2026-11-10" },
            "stated_event",
          ),
        ],
      }),
    );
    const conflictingNotice = evaluateShipmentTiming(
      makeShipment({
        id: "conflict-notice-only",
        purchaseDate: "2026-11-01",
        observations: [
          makeObs(
            "n-nov",
            "delivered",
            { kind: "date", value: "2026-11-04" },
            "notification_received",
          ),
          makeObs(
            "n-dec",
            "delivered",
            { kind: "date", value: "2026-12-02" },
            "notification_received",
          ),
        ],
      }),
    );

    expect(conflicting.cohortDay).toBe("2026-12-05");
    expect(conflicting.undatedDelivery).toBe(false);
    expect(cleanNov.cohortDay).toBe("2026-11-10");
    expect(conflictingNotice.cohortDay).toBe("2026-12-02");

    const facts = [conflicting, cleanNov];
    const ctx = makePlotCtx("shipment.order_to_delivery_p50_days", {
      dateFrom: "2026-11-01",
      dateTo: "2026-12-31",
      granularity: "month",
    });
    const [series] = buildShipmentTimingSeries(ctx, facts, "order", 0.5);
    expect(series?.meta?.eligibleCounts).toEqual([1, 1]);
    expect(series?.meta?.sampleCounts).toEqual([1, 0]);

    const novDrill = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      basis: "order",
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 25,
    });
    expect(novDrill.totalCohort).toBe(1);
    expect(novDrill.eligibleCount).toBe(1);
    expect(novDrill.excludedCount).toBe(0);
    expect(novDrill.rows.map((r) => r.shipmentId)).toEqual(["SHP-CLEAN-NOV"]);

    const decDrill = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-12-01",
      dateTo: "2026-12-31",
      basis: "order",
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 25,
    });
    expect(decDrill.totalCohort).toBe(1);
    expect(decDrill.eligibleCount).toBe(0);
    expect(decDrill.excludedCount).toBe(1);
    expect(decDrill.exclusions).toEqual([
      { reason: "conflicting_delivery_dates", count: 1 },
    ]);
    expect(decDrill.rows.map((r) => r.shipmentId)).toEqual([
      "SHP-CONFLICT-CROSS-MONTH",
    ]);
  });

  it("reports undated deliveries separately outside the dated window cohort with carrier filtering", () => {
    const dated = evaluateShipmentTiming(
      makeShipment({
        id: "dated-a",
        carrierKey: "VEN-AAAA",
        carrierLabel: "Carrier A",
        carrierShortcode: "VEN-AAAA",
        purchaseDate: "2026-04-01",
        observations: [
          makeObs(
            "d-dated",
            "delivered",
            { kind: "date", value: "2026-04-05" },
            "stated_event",
          ),
        ],
      }),
    );
    const undatedA = evaluateShipmentTiming(
      makeShipment({
        id: "undated-a",
        carrierKey: "VEN-AAAA",
        carrierLabel: "Carrier A",
        carrierShortcode: "VEN-AAAA",
        observations: [
          makeObs("d-u-a", "delivered", { kind: "unknown" }, "stated_event"),
        ],
      }),
    );
    const undatedB = evaluateShipmentTiming(
      makeShipment({
        id: "undated-b",
        carrierKey: "VEN-BBBB",
        carrierLabel: "Carrier B",
        carrierShortcode: "VEN-BBBB",
        observations: [
          makeObs(
            "d-u-b",
            "delivered",
            { kind: "unknown" },
            "notification_received",
          ),
        ],
      }),
    );
    const undatedUnknownCarrier = evaluateShipmentTiming(
      makeShipment({
        id: "undated-unk",
        carrierKey: UNKNOWN_CARRIER_KEY,
        carrierLabel: UNKNOWN_CARRIER_LABEL,
        carrierShortcode: null,
        observations: [makeObs("d-u-unk", "delivered", { kind: "unknown" })],
      }),
    );
    // Outgoing undated delivery and estimate-only open package must not count.
    const outgoingUndated = evaluateShipmentTiming(
      makeShipment({
        id: "outgoing-undated",
        purpose: "outgoing",
        observations: [
          makeObs("d-out", "delivered", { kind: "unknown" }, "stated_event"),
        ],
      }),
    );
    const estimateOnly = evaluateShipmentTiming(
      makeShipment({
        id: "est-only",
        observations: [
          makeObs("d-est", "delivered", { kind: "unknown" }, "estimate"),
        ],
      }),
    );
    // Undated confirmed delivery with a dated notification sibling belongs to the dated cohort, not undatedDeliveryCount.
    const undatedWithNoticeFallback = evaluateShipmentTiming(
      makeShipment({
        id: "undated-fallback",
        carrierKey: "VEN-AAAA",
        carrierLabel: "Carrier A",
        carrierShortcode: "VEN-AAAA",
        observations: [
          makeObs("d-u-conf", "delivered", { kind: "unknown" }, "stated_event"),
          makeObs(
            "d-u-notice",
            "delivered",
            { kind: "date", value: "2026-04-09" },
            "notification_received",
          ),
        ],
      }),
    );

    expect(undatedA.cohortDay).toBeNull();
    expect(undatedA.undatedDelivery).toBe(true);
    expect(undatedB.undatedDelivery).toBe(true);
    expect(undatedUnknownCarrier.undatedDelivery).toBe(true);
    expect(outgoingUndated.undatedDelivery).toBe(false);
    expect(estimateOnly.undatedDelivery).toBe(false);
    expect(undatedWithNoticeFallback.cohortDay).toBe("2026-04-09");
    expect(undatedWithNoticeFallback.undatedDelivery).toBe(false);

    const facts = [
      dated,
      undatedA,
      undatedB,
      undatedUnknownCarrier,
      outgoingUndated,
      estimateOnly,
      undatedWithNoticeFallback,
    ];

    const allRows = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 25,
    });
    expect(allRows.totalCohort).toBe(2);
    expect(allRows.eligibleCount).toBe(1);
    expect(allRows.excludedCount).toBe(1);
    expect(allRows.undatedDeliveryCount).toBe(3);
    expect(
      plotShipmentRowsOutputSchema.parse(allRows).undatedDeliveryCount,
    ).toBe(3);

    // Schema remains backwards compatible when undatedDeliveryCount is omitted.
    const { undatedDeliveryCount: _omitted, ...legacyPayload } = allRows;
    expect(
      plotShipmentRowsOutputSchema.parse(legacyPayload).undatedDeliveryCount,
    ).toBeUndefined();

    // Carrier filter scopes undatedDeliveryCount to that carrier.
    const carrierARows = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      carrier: "VEN-AAAA",
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 25,
    });
    expect(carrierARows.undatedDeliveryCount).toBe(1);

    // Other filter excludes kept carriers and unknown carrier.
    const otherRows = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      carrier: OTHER_BUCKET,
      excludeCarriers: ["VEN-AAAA"],
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 25,
    });
    expect(otherRows.totalCohort).toBe(0);
    expect(otherRows.undatedDeliveryCount).toBe(1);

    // Unknown carrier filter scopes undatedDeliveryCount to unresolved carriers.
    const unknownRows = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      carrier: UNKNOWN_CARRIER_KEY,
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 25,
    });
    expect(unknownRows.totalCohort).toBe(0);
    expect(unknownRows.undatedDeliveryCount).toBe(1);
  });

  it("preserves exact raw carrier transit hours for drill percentiles so chart and drill never diverge", () => {
    // Raw durations: 1.003h (3,610.8s) and 1.005h (3,618s).
    // Pre-rounding to 2 decimals gives [1.00, 1.01] -> p50 1.01, p90 1.01.
    // Preserving raw observations gives p50 = round2(1.004) = 1, p90 = round2(1.0048) = 1.
    const baseMs = Date.parse("2026-04-10T12:00:00.000Z");
    const pkg1 = evaluateShipmentTiming(
      makeShipment({
        id: "raw-1",
        observations: [
          makeObs(
            "p1",
            "carrier_possession",
            { kind: "instant", value: new Date(baseMs).toISOString() },
            "stated_event",
          ),
          makeObs(
            "d1",
            "delivered",
            {
              kind: "instant",
              value: new Date(baseMs + 3_610_800).toISOString(),
            },
            "stated_event",
          ),
        ],
      }),
    );
    const pkg2 = evaluateShipmentTiming(
      makeShipment({
        id: "raw-2",
        observations: [
          makeObs(
            "p2",
            "carrier_possession",
            { kind: "instant", value: new Date(baseMs).toISOString() },
            "stated_event",
          ),
          makeObs(
            "d2",
            "delivered",
            {
              kind: "instant",
              value: new Date(baseMs + 3_618_000).toISOString(),
            },
            "stated_event",
          ),
        ],
      }),
    );

    const facts = [pkg1, pkg2];
    const p50Ctx = makePlotCtx("shipment.transit_p50_hours", {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
    });
    const p90Ctx = makePlotCtx("shipment.transit_p90_hours", {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
    });
    const [chartP50] = buildShipmentTimingSeries(p50Ctx, facts, "carrier", 0.5);
    const [chartP90] = buildShipmentTimingSeries(p90Ctx, facts, "carrier", 0.9);

    const drill = buildPlotShipmentRowsOutput(facts, {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "carrier",
      inclusion: "all",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 1,
      pageSize: 25,
    });

    expect(chartP50?.total).toBe(1);
    expect(chartP90?.total).toBe(1);
    expect(drill.p50).toBe(chartP50?.total);
    expect(drill.p90).toBe(chartP90?.total);
  });

  it("rejects unproven Other carrier complement inputs in buildPlotShipmentRowsOutput", () => {
    const facts = [
      evaluateShipmentTiming(
        makeShipment({
          id: "s-1",
          carrierKey: "VEN-AAAA",
          carrierLabel: "Carrier A",
          carrierShortcode: "VEN-AAAA",
          purchaseDate: "2026-04-01",
          observations: [
            makeObs("d1", "delivered", { kind: "date", value: "2026-04-04" }),
          ],
        }),
      ),
    ];

    expect(() =>
      buildPlotShipmentRowsOutput(facts, {
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        basis: "order",
        carrier: OTHER_BUCKET,
        inclusion: "all",
        sortBy: "date",
        sortDir: "desc",
        page: 1,
        pageSize: 25,
      }),
    ).toThrow(/excludeCarriers/i);

    expect(() =>
      buildPlotShipmentRowsOutput(facts, {
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        basis: "order",
        carrier: OTHER_BUCKET,
        excludeCarriers: [],
        inclusion: "all",
        sortBy: "date",
        sortDir: "desc",
        page: 1,
        pageSize: 25,
      }),
    ).toThrow(/excludeCarriers/i);

    expect(() =>
      buildPlotShipmentRowsOutput(facts, {
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        basis: "order",
        carrier: "VEN-AAAA",
        excludeCarriers: ["VEN-BBBB"],
        inclusion: "all",
        sortBy: "date",
        sortDir: "desc",
        page: 1,
        pageSize: 25,
      }),
    ).toThrow(/excludeCarriers/i);
  });

  it("dispatches every SHIPMENT_TIMING_METRICS entry via the shared definition and warns on unknown metrics", async () => {
    const facts = [
      evaluateShipmentTiming(
        makeShipment({
          id: "timing-all-1",
          purchaseDate: "2026-04-01",
          observations: [
            makeObs(
              "ship1",
              "vendor_shipped",
              { kind: "date", value: "2026-04-02" },
              "stated_event",
            ),
            makeObs(
              "pos1",
              "carrier_possession",
              { kind: "instant", value: "2026-04-02T12:00:00Z" },
              "stated_event",
            ),
            makeObs(
              "del1",
              "delivered",
              { kind: "instant", value: "2026-04-04T12:00:00Z" },
              "stated_event",
            ),
          ],
        }),
      ),
    ];
    const queryCache = new Map<string, Promise<unknown>>([
      [
        JSON.stringify(["shipment.timing", "2026-04-01", "2026-04-30", null]),
        Promise.resolve(facts),
      ],
    ]);

    for (const timing of SHIPMENT_TIMING_METRICS) {
      const ctx = {
        ...makePlotCtx(timing.id, {
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
        }),
        queryCache,
      };
      const result = await runShipmentPlotSource(ctx);
      expect(result.warnings).toEqual([]);
      expect(result.series).toHaveLength(1);
      expect(result.series[0]?.count).toBe(1);
      expect(result.series[0]?.total).toBe(
        timing.basis === "order" ? 3 : timing.basis === "notice" ? 2 : 48,
      );
    }

    const unknownCtx = makePlotCtx(
      "shipment.unsupported_metric" as PlotSourceContext["request"]["metric"],
    );
    const unknownResult = await runShipmentPlotSource(unknownCtx);
    expect(unknownResult.series).toEqual([]);
    expect(unknownResult.warnings).toEqual([
      "Unsupported shipment metric: shipment.unsupported_metric.",
    ]);
  });
});
