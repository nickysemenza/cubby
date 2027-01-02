import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { PLOT_METRIC_BY_ID, type PlotDrillFilter } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import type { GroupedQueryResult } from "~/server/generic/list/repo/grouped-query";

import {
  foldEntityPivot,
  indexGroupedQueryPeriod,
  MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS,
  requestedEntityPivotMargins,
  type EntityPivotDimension,
  type EntityPivotDrillBuilder,
} from "./entity-pivot";
import { OTHER_BUCKET, ROLLUP_BUCKET } from "./fold";
import { buildTimeSpine } from "./spine";
import type { PlotSourceContext } from "./types";

const SHIPMENT_DIMS: Record<string, EntityPivotDimension> = {
  carrier: { groupBy: "carrier", field: "carrierId", filterId: "carrierId" },
  shipmentStatus: {
    groupBy: "shipmentStatus",
    field: "shipmentStatus",
    filterId: "shipmentStatus",
  },
  vendor: { groupBy: "vendor", field: "vendorId", filterId: "vendorId" },
};

interface SyntheticShipment {
  id: string;
  day: string;
  carrier: { key: string; label: string };
  shipmentStatus: { key: string; label: string };
  vendor: { key: string; label: string };
}

/** Build a synthetic GroupedQueryResult directly from records for any dimension permutation. */
function buildGroupedResult(
  records: readonly SyntheticShipment[],
  dimensions: readonly EntityPivotDimension[],
  dateField: string,
  opts?: { timeFirst?: boolean; overlappingKeys?: ReadonlySet<string> },
): { result: GroupedQueryResult; queryDimensionKeys: string[] } {
  const fieldValue = (
    record: SyntheticShipment,
    field: string,
  ): { key: string; label: string } => {
    if (field === dateField) return { key: record.day, label: record.day };
    if (field === "carrierId") return record.carrier;
    if (field === "shipmentStatus") return record.shipmentStatus;
    if (field === "vendorId") return record.vendor;
    throw new Error(`Unknown field ${field}`);
  };

  const queryDimensionKeys = opts?.timeFirst
    ? [dateField, ...dimensions.map((d) => d.field)]
    : [...dimensions.map((d) => d.field), dateField];

  const groups: GroupedQueryResult["groups"] = [];
  for (let depth = 1; depth <= queryDimensionKeys.length; depth++) {
    const byPath = new Map<
      string,
      { path: string[]; label: string; ids: Set<string> }
    >();
    for (const record of records) {
      const resolved = queryDimensionKeys
        .slice(0, depth)
        .map((field) => fieldValue(record, field));
      const path = resolved.map((r) => r.key);
      const id = JSON.stringify(path);
      let entry = byPath.get(id);
      if (!entry) {
        entry = { path, label: resolved.at(-1)!.label, ids: new Set() };
        byPath.set(id, entry);
      }
      entry.ids.add(record.id);
    }
    for (const [key, entry] of byPath) {
      groups.push({
        key,
        path: entry.path,
        label: entry.label,
        count: entry.ids.size,
        parentCount: records.length,
        fraction: records.length ? entry.ids.size / records.length : null,
        overlapping: opts?.overlappingKeys?.has(key) ?? false,
        subtree: false,
        metrics: {},
      });
    }
  }

  const marginSpecs = requestedEntityPivotMargins(dimensions, dateField);
  const margins: GroupedQueryResult["margins"] = [];
  for (const spec of marginSpecs) {
    const dimKeys = spec.map(String);
    const dimIndices = dimKeys.map((key) => queryDimensionKeys.indexOf(key));
    const byPath = new Map<string, { path: string[]; ids: Set<string> }>();
    for (const record of records) {
      const path = dimKeys.map((field) => fieldValue(record, field).key);
      const id = JSON.stringify(path);
      let entry = byPath.get(id);
      if (!entry) {
        entry = { path, ids: new Set() };
        byPath.set(id, entry);
      }
      entry.ids.add(record.id);
    }
    for (const entry of byPath.values()) {
      margins.push({
        dimensions: dimIndices,
        dimensionKeys: dimKeys,
        path: entry.path,
        count: entry.ids.size,
        metrics: {},
      });
    }
  }

  return {
    queryDimensionKeys,
    result: {
      ids: [],
      count: new Set(records.map((r) => r.id)).size,
      membershipCount: records.length,
      memberships: [],
      groups,
      margins,
      metrics: {},
    },
  };
}

const buildDrill: EntityPivotDrillBuilder = (segments, nextDimension) => {
  const filters: PlotDrillFilter[] = [];
  for (const segment of segments) {
    if (segment.key === OTHER_BUCKET) {
      if (
        !segment.otherKeys?.length ||
        segment.otherKeys.length > MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS
      ) {
        return null;
      }
      filters.push({
        id: segment.dimension.filterId,
        value: [...segment.otherKeys],
      });
    } else {
      filters.push({
        id: segment.dimension.filterId,
        value: [segment.key],
      });
    }
  }
  return {
    entity: "shipment",
    filters,
    supportsPivot: true,
    pivotGroupBy: nextDimension?.field ?? segments.at(-1)?.dimension.field,
    dateFilterId: "activityDate",
  };
};

function makeCtx(
  dateFrom: string,
  dateTo: string,
  topN?: number,
): PlotSourceContext {
  const spine = buildTimeSpine(dateFrom, dateTo, "month");
  return {
    requestId: "s0",
    descriptor: PLOT_METRIC_BY_ID.get("shipment.count")!,
    request: {
      metric: "shipment.count",
      topN,
    },
    spine,
    compareSpine: null,
    granularity: "month",
    compare: "none",
    compareRange: null,
    dateFrom,
    dateTo,
    seriesIndex: 0,
    queryCache: new Map(),
    operationContext: {} as never,
  };
}

describe("entity-pivot", () => {
  const currentRecords: SyntheticShipment[] = [
    {
      id: "sh-1",
      day: "2026-04-01",
      carrier: { key: "C1", label: "Carrier Alpha" },
      shipmentStatus: { key: "delivered", label: "Delivered" },
      vendor: { key: "V1", label: "Vendor One" },
    },
    {
      id: "sh-2",
      day: "2026-04-01",
      carrier: { key: "C1", label: "Carrier Alpha" },
      shipmentStatus: { key: "delivered", label: "Delivered" },
      vendor: { key: "V2", label: "Vendor Two" },
    },
    {
      id: "sh-3",
      day: "2026-05-01",
      carrier: { key: "C1", label: "Carrier Alpha" },
      shipmentStatus: { key: "in_transit", label: "In transit" },
      vendor: { key: "V1", label: "Vendor One" },
    },
    {
      id: "sh-4",
      day: "2026-05-01",
      carrier: { key: "C2", label: "Carrier Beta" },
      shipmentStatus: { key: "delivered", label: "Delivered" },
      vendor: { key: "V1", label: "Vendor One" },
    },
    {
      id: "sh-5",
      day: "2026-04-01",
      carrier: { key: FILTER_NONE, label: "No carrier" },
      shipmentStatus: { key: "delivered", label: "Delivered" },
      vendor: { key: FILTER_NONE, label: "No vendor" },
    },
  ];

  it("emits 3 categorical + time prefix totals, sparse leaves, and precise drills across permutations", () => {
    const ctx = makeCtx("2026-04-01", "2026-05-31", 7);
    const permutations: EntityPivotDimension[][] = [
      [
        SHIPMENT_DIMS.carrier!,
        SHIPMENT_DIMS.shipmentStatus!,
        SHIPMENT_DIMS.vendor!,
      ],
      [
        SHIPMENT_DIMS.vendor!,
        SHIPMENT_DIMS.carrier!,
        SHIPMENT_DIMS.shipmentStatus!,
      ],
      [
        SHIPMENT_DIMS.shipmentStatus!,
        SHIPMENT_DIMS.vendor!,
        SHIPMENT_DIMS.carrier!,
      ],
    ];

    let firstPermutationSeries: ReturnType<typeof foldEntityPivot>["series"] =
      [];
    for (const [idx, dims] of permutations.entries()) {
      const { result, queryDimensionKeys } = buildGroupedResult(
        currentRecords,
        dims,
        "activityDate",
      );
      const snapshot = indexGroupedQueryPeriod({
        result,
        spine: ctx.spine,
        granularity: "month",
        dimensions: dims,
        dateField: "activityDate",
        queryDimensionKeys,
      });
      const { series, warnings } = foldEntityPivot({
        ctx,
        dimensions: dims,
        current: snapshot,
        previous: null,
        buildDrill,
      });

      expect(warnings).toEqual([]);
      const rollup = series.find((s) => s.role === "rollup" && !s.path?.length);
      expect(rollup).toMatchObject({
        breakdownKey: ROLLUP_BUCKET,
        total: 5,
        count: 5,
        values: [3, 2],
      });
      expect(rollup?.path).toBeUndefined();

      // Every emitted prefix level sums to rollup total (disjoint partition).
      for (const depth of [1, 2, 3]) {
        const atDepth = series.filter((s) => s.path?.length === depth);
        expect(atDepth.reduce((sum, s) => sum + (s.total ?? 0), 0)).toBe(5);
        expect(atDepth.reduce((sum, s) => sum + (s.values[0] ?? 0), 0)).toBe(3);
        expect(atDepth.reduce((sum, s) => sum + (s.values[1] ?? 0), 0)).toBe(2);
      }

      // Sparse: 5 distinct leaf combinations exist out of 3x2x3 = 18 Cartesian cells.
      const leaves = series.filter((s) => s.path?.length === 3);
      expect(leaves).toHaveLength(5);
      if (idx === 0) firstPermutationSeries = series;
    }

    // Check exact path & drill targets on [carrier, shipmentStatus, vendor].
    const c1Prefix = firstPermutationSeries.find(
      (s) => s.path?.length === 1 && s.path[0]?.key === "C1",
    );
    expect(c1Prefix).toMatchObject({
      total: 3,
      values: [2, 1],
      path: [{ dimension: "carrier", key: "C1", label: "Carrier Alpha" }],
      drill: {
        entity: "shipment",
        pivotGroupBy: "shipmentStatus",
        filters: [{ id: "carrierId", value: ["C1"] }],
      },
    });

    const c1Delivered = firstPermutationSeries.find(
      (s) =>
        s.path?.length === 2 &&
        s.path[0]?.key === "C1" &&
        s.path[1]?.key === "delivered",
    );
    expect(c1Delivered).toMatchObject({
      total: 2,
      values: [2, 0],
      drill: {
        entity: "shipment",
        pivotGroupBy: "vendorId",
        filters: [
          { id: "carrierId", value: ["C1"] },
          { id: "shipmentStatus", value: ["delivered"] },
        ],
      },
    });

    const c1DeliveredV2 = firstPermutationSeries.find(
      (s) =>
        s.path?.length === 3 &&
        s.path[0]?.key === "C1" &&
        s.path[1]?.key === "delivered" &&
        s.path[2]?.key === "V2",
    );
    expect(c1DeliveredV2).toMatchObject({
      total: 1,
      values: [1, 0],
      drill: {
        entity: "shipment",
        pivotGroupBy: "vendorId",
        filters: [
          { id: "carrierId", value: ["C1"] },
          { id: "shipmentStatus", value: ["delivered"] },
          { id: "vendorId", value: ["V2"] },
        ],
      },
    });
  });

  it("freezes current-window membership, preserves unknown & Other parity, and builds reproducible Other drills", () => {
    const ctx = makeCtx("2026-04-01", "2026-05-31", 1);
    const priorSpine = buildTimeSpine("2026-02-01", "2026-03-31", "month");
    const dims = [SHIPMENT_DIMS.carrier!, SHIPMENT_DIMS.shipmentStatus!];

    const priorRecords: SyntheticShipment[] = [
      {
        id: "p-1",
        day: "2026-02-01",
        carrier: { key: "C1", label: "Carrier Alpha" },
        shipmentStatus: { key: "delivered", label: "Delivered" },
        vendor: { key: "V1", label: "Vendor One" },
      },
      {
        id: "p-2",
        day: "2026-03-01",
        carrier: { key: "C3", label: "Prior-Only Carrier" },
        shipmentStatus: { key: "delivered", label: "Delivered" },
        vendor: { key: "V1", label: "Vendor One" },
      },
      {
        id: "p-3",
        day: "2026-03-01",
        carrier: { key: "C1", label: "Carrier Alpha" },
        shipmentStatus: { key: "exception", label: "Exception" },
        vendor: { key: "V1", label: "Vendor One" },
      },
    ];

    const cur = buildGroupedResult(currentRecords, dims, "activityDate");
    const prev = buildGroupedResult(priorRecords, dims, "activityDate");

    const { series } = foldEntityPivot({
      ctx,
      dimensions: dims,
      current: indexGroupedQueryPeriod({
        result: cur.result,
        spine: ctx.spine,
        granularity: "month",
        dimensions: dims,
        dateField: "activityDate",
        queryDimensionKeys: cur.queryDimensionKeys,
      }),
      previous: indexGroupedQueryPeriod({
        result: prev.result,
        spine: priorSpine,
        granularity: "month",
        dimensions: dims,
        dateField: "activityDate",
        queryDimensionKeys: prev.queryDimensionKeys,
      }),
      buildDrill,
    });

    // Depth 1 (topN=1): C1 kept, C2 folded into Other (1) + prior C3 folded into Other's compare,
    // FILTER_NONE preserved separately as unresolved.
    const depth1 = series.filter((s) => s.path?.length === 1);
    expect(depth1.map((s) => [s.role, s.path?.[0]?.key])).toEqual([
      ["rollup", "C1"],
      ["other", OTHER_BUCKET],
      ["rollup", FILTER_NONE],
    ]);

    const otherCarrier = depth1.find((s) => s.role === "other")!;
    expect(otherCarrier).toMatchObject({
      label: "Other (1)",
      total: 1,
      count: 1,
      values: [0, 1],
      compareTotal: 1,
      compareValues: [0, 1],
      drill: {
        entity: "shipment",
        filters: [{ id: "carrierId", value: ["C2"] }],
      },
    });

    const unknownCarrier = depth1.find(
      (s) => s.path?.[0]?.key === FILTER_NONE,
    )!;
    expect(unknownCarrier).toMatchObject({
      total: 1,
      values: [1, 0],
      compareTotal: 0,
      compareValues: [0, 0],
      drill: {
        entity: "shipment",
        filters: [{ id: "carrierId", value: [FILTER_NONE] }],
      },
    });

    // Depth 2 under C1 (topN=1): "delivered" kept (2), "in_transit" folded into Other (1)
    // alongside prior-only "exception" (1).
    const c1Children = series.filter(
      (s) => s.path?.length === 2 && s.path[0]?.key === "C1",
    );
    expect(c1Children.map((s) => [s.role, s.path?.[1]?.key])).toEqual([
      ["named", "delivered"],
      ["other", OTHER_BUCKET],
    ]);
    expect(c1Children[1]).toMatchObject({
      total: 1,
      values: [0, 1],
      compareTotal: 1,
      compareValues: [0, 1],
      drill: {
        entity: "shipment",
        filters: [
          { id: "carrierId", value: ["C1"] },
          { id: "shipmentStatus", value: ["in_transit"] },
        ],
      },
    });

    // Other at depth 1 is NOT expanded to depth 2.
    expect(
      series.filter(
        (s) => s.path?.length === 2 && s.path[0]?.key === OTHER_BUCKET,
      ),
    ).toHaveLength(0);
  });

  it("resolves keyed margins and categorical nodes even when time is placed before categorical dimensions", () => {
    const ctx = makeCtx("2026-04-01", "2026-05-31", 7);
    const dims = [SHIPMENT_DIMS.carrier!, SHIPMENT_DIMS.shipmentStatus!];
    const timeFirst = buildGroupedResult(currentRecords, dims, "activityDate", {
      timeFirst: true,
    });
    const timeLast = buildGroupedResult(currentRecords, dims, "activityDate");

    const snapshot = indexGroupedQueryPeriod({
      result: timeFirst.result,
      spine: ctx.spine,
      granularity: "month",
      dimensions: dims,
      dateField: "activityDate",
      queryDimensionKeys: timeFirst.queryDimensionKeys,
    });
    const baselineSnapshot = indexGroupedQueryPeriod({
      result: timeLast.result,
      spine: ctx.spine,
      granularity: "month",
      dimensions: dims,
      dateField: "activityDate",
      queryDimensionKeys: timeLast.queryDimensionKeys,
    });

    expect(snapshot.bucketTotals).toEqual([3, 2]);
    expect(snapshot.nodes.size).toBe(baselineSnapshot.nodes.size);
    expect(snapshot.nodes.get(JSON.stringify(["C1"]))).toMatchObject({
      label: "Carrier Alpha",
      count: 3,
      total: 3,
      values: [2, 1],
    });
    expect(
      snapshot.nodes.get(JSON.stringify(["C1", "delivered"])),
    ).toMatchObject({
      label: "Delivered",
      count: 2,
      total: 2,
      values: [2, 0],
    });
    expect(snapshot.childrenByParent.get("[]")?.length).toBe(3);
    expect(snapshot.childrenByParent.get(JSON.stringify(["C1"]))?.length).toBe(
      2,
    );

    const foldedTimeFirst = foldEntityPivot({
      ctx,
      dimensions: dims,
      current: snapshot,
      previous: null,
      buildDrill,
    });
    const foldedTimeLast = foldEntityPivot({
      ctx,
      dimensions: dims,
      current: baselineSnapshot,
      previous: null,
      buildDrill,
    });
    expect(foldedTimeFirst).toEqual(foldedTimeLast);
  });

  it("preserves server distinct subtotals and marks overlapping dimensions non-additive", () => {
    const ctx = makeCtx("2026-04-01", "2026-05-31", 1);
    const dims = [SHIPMENT_DIMS.vendor!];
    // Simulate 2 distinct records where one record belongs to both V1 and V2 (overlapping=true).
    const result: GroupedQueryResult = {
      ids: [],
      count: 2,
      membershipCount: 3,
      memberships: [],
      groups: [
        {
          key: JSON.stringify(["V1"]),
          path: ["V1"],
          label: "Vendor One",
          count: 2,
          parentCount: 2,
          fraction: 1,
          overlapping: true,
          subtree: false,
          metrics: {},
        },
        {
          key: JSON.stringify(["V1", "2026-04-01"]),
          path: ["V1", "2026-04-01"],
          label: "2026-04-01",
          count: 2,
          parentCount: 2,
          fraction: 1,
          overlapping: true,
          subtree: false,
          metrics: {},
        },
        {
          key: JSON.stringify(["V2"]),
          path: ["V2"],
          label: "Vendor Two",
          count: 1,
          parentCount: 2,
          fraction: 0.5,
          overlapping: true,
          subtree: false,
          metrics: {},
        },
        {
          key: JSON.stringify(["V2", "2026-04-01"]),
          path: ["V2", "2026-04-01"],
          label: "2026-04-01",
          count: 1,
          parentCount: 2,
          fraction: 0.5,
          overlapping: true,
          subtree: false,
          metrics: {},
        },
      ],
      margins: [
        {
          dimensions: [1],
          dimensionKeys: ["activityDate"],
          path: ["2026-04-01"],
          count: 2,
          metrics: {},
        },
      ],
      metrics: {},
    };

    const snapshot = indexGroupedQueryPeriod({
      result,
      spine: ctx.spine,
      granularity: "month",
      dimensions: dims,
      dateField: "activityDate",
      queryDimensionKeys: ["vendorId", "activityDate"],
    });
    const { series } = foldEntityPivot({
      ctx,
      dimensions: dims,
      current: snapshot,
      previous: null,
      buildDrill,
    });

    const v1 = series.find((s) => s.breakdownKey === "V1")!;
    const other = series.find((s) => s.role === "other")!;
    const rollup = series.find((s) => s.role === "rollup" && !s.path?.length)!;

    expect(v1.additive).toBe(false);
    expect(other.additive).toBe(false);
    expect(other.count).toBeNull();
    // Server distinct rollup remains 2 (never 2 + 1 = 3).
    expect(rollup.total).toBe(2);
    expect(rollup.count).toBe(2);
  });

  it("enforces series and cell budgets cleanly without dropping depth-1 totals or rollup", () => {
    const ctx = makeCtx("2026-04-01", "2026-05-31", 7);
    const dims = [
      SHIPMENT_DIMS.carrier!,
      SHIPMENT_DIMS.shipmentStatus!,
      SHIPMENT_DIMS.vendor!,
    ];
    const { result, queryDimensionKeys } = buildGroupedResult(
      currentRecords,
      dims,
      "activityDate",
    );
    const snapshot = indexGroupedQueryPeriod({
      result,
      spine: ctx.spine,
      granularity: "month",
      dimensions: dims,
      dateField: "activityDate",
      queryDimensionKeys,
    });

    const { series, warnings } = foldEntityPivot({
      ctx,
      dimensions: dims,
      current: snapshot,
      previous: null,
      buildDrill,
      bounds: { maxSeries: 5, maxCells: 100 },
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("budget");
    expect(series.filter((s) => s.path?.length === 1)).toHaveLength(3);
    expect(series.length).toBeLessThanOrEqual(5);
    expect(
      series.find((s) => s.role === "rollup" && !s.path?.length)?.total,
    ).toBe(5);

    const tight = foldEntityPivot({
      ctx,
      dimensions: dims,
      current: snapshot,
      previous: snapshot,
      buildDrill,
      bounds: { maxSeries: 1, maxCells: 4 },
    });
    expect(tight.series).toHaveLength(1);
    expect(tight.series[0]).toMatchObject({
      role: "rollup",
      total: 5,
      compareTotal: 5,
    });
    expect(tight.warnings).toHaveLength(1);

    const compared = foldEntityPivot({
      ctx,
      dimensions: dims,
      current: snapshot,
      previous: snapshot,
      buildDrill,
      bounds: { maxSeries: 50, maxCells: 12 },
    });
    const cells = compared.series.reduce(
      (count, row) =>
        count + row.values.length + (row.compareValues?.length ?? 0),
      0,
    );
    expect(cells).toBeLessThanOrEqual(12);
    expect(compared.series.map(({ role, total }) => [role, total])).toEqual([
      ["other", 4],
      ["unresolved", 1],
      ["rollup", 5],
    ]);
  });
});
