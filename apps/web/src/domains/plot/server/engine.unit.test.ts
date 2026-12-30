import type { CoachingOverviewOut } from "@cubby/schemas/coaching";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { testShortcode } from "@cubby/schemas/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vite-plus/test";

import { readDailyHealthQuantity } from "~/domains/health/server/repo/archive";
import { summarizeAiUsage } from "~/server/ai/repo/ai-usage";
import { createDatabase } from "~/server/db/database-runtime";
import { createAppError } from "~/server/errors/app-error";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery, trimLeadingEmptyBuckets } from "./engine";
import { OTHER_BUCKET, selectFoldedGroups } from "./fold";
import { executePlotSparklines, summarizeSparkline } from "./sparklines";

function makeBucket(month: string): PlotQueryOutput["buckets"][number] {
  return {
    key: month,
    label: month,
    start: `${month}-01`,
    end: `${month}-28`,
    isPartial: false,
  };
}

function makeSeries(
  overrides: Partial<PlotSeriesOut> & { values: Array<number | null> },
): PlotSeriesOut {
  return {
    id: "s0",
    requestId: "s0",
    metric: "expense.spending_net",
    label: "Net spend",
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    role: "named",
    rank: 0,
    additive: true,
    countNoun: ["expense", "expenses"],
    semanticTone: null,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    compareValues: null,
    total: 100,
    compareTotal: null,
    count: 1,
    drill: null,
    meta: undefined,
    ...overrides,
  };
}

describe("trimLeadingEmptyBuckets", () => {
  it("keeps coverage, quality and comparison data on the same dates", () => {
    const result = trimLeadingEmptyBuckets({
      buckets: [makeBucket("2026-01"), makeBucket("2026-02")],
      dateFrom: "2026-01-01",
      series: [
        makeSeries({
          values: [null, 0],
          compareValues: [2, 1],
          missingPolicy: "gap",
          meta: {
            sampleCounts: [0, 3],
            dayMasks: [0, 7],
            eligibleCounts: [0, 4],
            quality: ["missing", "partial"],
          },
        }),
      ],
    });
    expect(result.series[0]).toMatchObject({
      values: [0],
      compareValues: [1],
      meta: {
        sampleCounts: [3],
        dayMasks: [7],
        eligibleCounts: [4],
        quality: ["partial"],
      },
    });
  });

  it("trims leading zero buckets for zero-filled metrics and advances dateFrom", () => {
    const buckets = [
      makeBucket("2020-01"),
      makeBucket("2020-02"),
      makeBucket("2020-03"),
      makeBucket("2020-04"),
    ];
    const series = [
      makeSeries({
        missingPolicy: "zero",
        values: [0, 0, 5000, 0],
        compareValues: [10, 20, 30, 40],
      }),
    ];

    const res = trimLeadingEmptyBuckets({
      buckets,
      series,
      dateFrom: "2020-01-01",
    });

    expect(res.dateFrom).toBe("2020-03-01");
    expect(res.buckets.map((b) => b.key)).toEqual(["2020-03", "2020-04"]);
    expect(res.series[0]?.values).toEqual([5000, 0]);
    expect(res.series[0]?.compareValues).toEqual([30, 40]);
  });

  it("keeps leading zero for gap-policy metrics where 0 is a valid reading", () => {
    const buckets = [makeBucket("2020-01"), makeBucket("2020-02")];
    const series = [
      makeSeries({
        metric: "coaching.trend_weight",
        unit: "pounds",
        aggregation: "avg",
        missingPolicy: "gap",
        values: [null, 0],
      }),
    ];

    const res = trimLeadingEmptyBuckets({
      buckets,
      series,
      dateFrom: "2020-01-01",
    });

    expect(res.dateFrom).toBe("2020-02-01");
    expect(res.series[0]?.values).toEqual([0]);
  });

  it("leaves buckets untouched when all values are empty", () => {
    const buckets = [makeBucket("2020-01"), makeBucket("2020-02")];
    const series = [makeSeries({ missingPolicy: "zero", values: [0, 0] })];

    const res = trimLeadingEmptyBuckets({
      buckets,
      series,
      dateFrom: "2020-01-01",
    });

    expect(res.dateFrom).toBe("2020-01-01");
    expect(res.buckets.length).toBe(2);
  });
});

it("uses rollup activity when leading named groups have no values", () => {
  const buckets = [
    makeBucket("2020-01"),
    makeBucket("2020-02"),
    makeBucket("2020-03"),
  ];
  const result = trimLeadingEmptyBuckets({
    buckets,
    dateFrom: "2020-01-01",
    series: [
      makeSeries({ values: [0, 0, 10] }),
      makeSeries({
        role: "rollup",
        values: [0, 40, 10],
        compareValues: [1, 2, 3],
      }),
    ],
  });
  expect(result.dateFrom).toBe("2020-02-01");
  expect(result.series[1]).toMatchObject({
    values: [40, 10],
    compareValues: [2, 3],
  });
});

it("shares concurrent coaching reads within a plot query and warns for unsupported comparison", async () => {
  const context = {
    actorContext: { channel: "web" },
  } as AuthenticatedOperationContext;
  const loadCoachingOverview = vi.fn(
    async () => ({ series: [] }) as unknown as CoachingOverviewOut,
  );
  const input = {
    dateFrom: "2026-01-10",
    dateTo: "2026-01-16",
    compare: "previous_period",
    granularity: "day",
    series: [
      { metric: "coaching.trend_weight" },
      { metric: "coaching.scale_weight" },
      { metric: "coaching.protein" },
    ],
  } as const;
  const query = () =>
    executePlotQuery(
      context,
      { ...input, series: [...input.series] },
      { loadCoachingOverview },
    );
  const result = await query();
  expect(loadCoachingOverview).toHaveBeenCalledTimes(2);
  expect(result.series.map((series) => series.metric)).toEqual(
    input.series.map(({ metric }) => metric),
  );
  expect(result.series[2]?.compareValues).toBeNull();
  expect(result.warnings).toEqual([
    "Metric coaching.protein does not support compare=previous_period.",
  ]);
  await query();
  expect(loadCoachingOverview).toHaveBeenCalledTimes(4);
});

function captureSql(respond: (statement: string) => unknown[][]) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const client = drizzle({
    client: {
      query: async (query: { text: string }, values: unknown[] = []) => {
        queries.push({ text: query.text, values });
        const rows = respond(query.text);
        return { rows, rowCount: rows.length };
      },
    } as never,
  });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, queries };
}

it("reads declared count measures from kernel group summaries and margins without hydrating records", async () => {
  const bucket = "2026-01-01";
  const summary = (path: string[], label: string, count: number) => ({
    key: JSON.stringify(path),
    path,
    label,
    count,
    parentCount: 3,
    fraction: count / 3,
    overlapping: false,
    subtree: false,
    metrics: {},
  });
  const { db, queries } = captureSql(() => [
    [
      {
        ids: [],
        count: 3,
        membershipCount: 3,
        memberships: [],
        groups: [
          summary(["VND-TEST"], "Example vendor", 2),
          summary(["VND-TEST", bucket], bucket, 2),
          summary([FILTER_NONE], "No vendor", 1),
          summary([FILTER_NONE, bucket], bucket, 1),
        ],
        margins: [{ dimensions: [1], path: [bucket], count: 3, metrics: {} }],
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
      dateFrom: "2026-01-10",
      dateTo: "2026-01-16",
      granularity: "month",
      compare: "none",
      series: [{ metric: "purchase.count", groupBy: "vendor", topN: 1 }],
    },
    { loadCoachingOverview: vi.fn() },
  );

  expect(queries).toHaveLength(1);
  expect(queries[0]?.text).toContain('from "Purchase"');
  expect(queries[0]?.text).toContain('"Purchase"."deletedAt"');
  expect(queries[0]?.text).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
  expect(queries[0]?.values.slice(-2)).toEqual([0, 0]);
  expect(queries[0]?.values).toEqual(
    expect.arrayContaining(["2026-01-10", "2026-01-16", "month"]),
  );
  expect(result.series).toMatchObject([
    {
      role: "named",
      values: [2],
      drill: {
        entity: "purchase",
        pivotGroupBy: "vendorId",
        dateFilterId: "date",
        filters: [{ id: "vendorId", value: ["VND-TEST"] }],
      },
    },
    {
      role: "unresolved",
      values: [1],
      drill: { filters: [{ id: "vendorId", value: [FILTER_NONE] }] },
    },
    { role: "rollup", values: [3], total: 3, count: 3 },
  ]);
});

it("bounds both live and archived AI usage to the requested end day", async () => {
  const { db, queries } = captureSql(() => []);
  await summarizeAiUsage(db, 3, "by_feature", "2026-01-05");
  expect(queries).toHaveLength(1);
  const query = queries[0]!;
  const liveEnd = /\."createdAt" < \$(\d+)::timestamp/.exec(query.text);
  const archivedEnd = /"AiUsageDailyRollup"\."day" <= \$(\d+)/.exec(query.text);
  expect(liveEnd).not.toBeNull();
  expect(archivedEnd).not.toBeNull();
  expect(query.values[Number(liveEnd?.[1]) - 1]).toBe(
    "2026-01-06T08:00:00.000Z",
  );
  expect(query.values[Number(archivedEnd?.[1]) - 1]).toBe("2026-01-05");
  expect(query.values).toContain("2026-01-03");
});

it("normalizes mixed health units before choosing a daily source or averaging readings", async () => {
  let dayQueryCount = 0;
  const { db } = captureSql((statement) => {
    if (statement.includes('from "HealthStream"')) {
      return [[`stream-${dayQueryCount + 1}`, true]];
    }
    dayQueryCount += 1;
    return dayQueryCount === 1
      ? [
          [
            "2026-01-05",
            {
              bySourceUnit: [
                { source: "", unit: "ms", sum: 80, count: 2 },
                { source: "", unit: "s", sum: 0.1, count: 1 },
              ],
            },
          ],
        ]
      : [
          [
            "2026-01-05",
            {
              bySourceUnit: [
                { source: "Watch", unit: "kJ", sum: 418.4, count: 1 },
                { source: "Watch", unit: "kcal", sum: 20, count: 1 },
                { source: "Phone", unit: "kcal", sum: 110, count: 1 },
              ],
            },
          ],
        ];
  });
  const member = "00000000-0000-4000-8000-000000000000" as Parameters<
    typeof readDailyHealthQuantity
  >[1];
  const hrv = await readDailyHealthQuantity(
    db,
    member,
    "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
    "2026-01-05",
    "2026-01-05",
  );
  expect(hrv.unit).toBe("ms");
  expect(hrv.byDay.get("2026-01-05")).toBe(60);
  const energy = await readDailyHealthQuantity(
    db,
    member,
    "HKQuantityTypeIdentifierActiveEnergyBurned",
    "2026-01-05",
    "2026-01-05",
  );
  expect(energy.unit).toBe("kcal");
  expect(energy.byDay.get("2026-01-05")).toBeCloseTo(120);
});

it("shares transit observations and rolls up percentiles over all eligible shipments", async () => {
  const created = "2026-01-05T08:00:00Z";
  const observation = (kind: ShipmentObservationInput["kind"], value: string) =>
    ({
      kind,
      time: { kind: "instant", value },
      timeBasis: "stated_event",
      sourceEventKey: null,
      rawStatus: "Example status",
      location: null,
      carrierId: null,
      carrierName: null,
      trackingNumber: "EXAMPLE-123",
    }) satisfies ShipmentObservationInput;
  const { db, queries } = captureSql((statement) =>
    statement.includes('from "ShipmentObservation"')
      ? [
          [
            "one-start",
            "one",
            observation("carrier_possession", "2026-01-05T10:00:00Z"),
          ],
          ["one-end", "one", observation("delivered", "2026-01-05T20:00:00Z")],
          [
            "two-start",
            "two",
            observation("carrier_possession", "2026-01-05T10:00:00Z"),
          ],
          ["two-end", "two", observation("delivered", "2026-01-06T16:00:00Z")],
        ]
      : [
          [
            "one",
            created,
            "VND-TEST",
            "Example carrier",
            null,
            "SHP-TEST",
            null,
            null,
            "incoming",
          ],
          [
            "two",
            created,
            null,
            null,
            null,
            "SHP-DEMO",
            null,
            null,
            "incoming",
          ],
        ],
  );
  const context = {
    db,
    actorContext: { channel: "web" },
  } as AuthenticatedOperationContext;
  const result = await executePlotQuery(
    context,
    {
      dateFrom: "2026-01-01",
      dateTo: "2026-01-31",
      granularity: "month",
      compare: "none",
      series: [
        { metric: "shipment.transit_p50_hours", groupBy: "carrier" },
        { metric: "shipment.transit_p90_hours", groupBy: "carrier" },
      ],
    },
    { loadCoachingOverview: vi.fn() },
  );
  expect(queries).toHaveLength(2);
  const rollups = result.series.filter(({ role }) => role === "rollup");
  expect(rollups).toMatchObject([
    {
      additive: false,
      values: [20],
      total: 20,
      count: 2,
      meta: { sampleCount: 2 },
    },
    {
      additive: false,
      values: [28],
      total: 28,
      count: 2,
      meta: { sampleCount: 2 },
    },
  ]);
  const unresolved = result.series.filter(({ role }) => role === "unresolved");
  expect(unresolved.map(({ total }) => total)).toEqual([30, 30]);
  expect(result.series.every((series) => !series.drill)).toBe(true);
});

it("resolves visible Vendors in bulk and reads the same number of grouped queries for any page size", async () => {
  const code = "VEN-2345";
  const id = "00000000-0000-4000-8000-000000000001";
  const { db, queries } = captureSql((statement) => {
    if (statement.includes('from "Vendor"')) return [[id, code]];
    return [
      [
        {
          ids: [],
          count: 3,
          membershipCount: 3,
          memberships: [],
          groups: ["2026-01-01", "2026-03-01"].map((day, index) => ({
            key: JSON.stringify([code, day]),
            path: [code, day],
            label: day,
            count: index + 1,
            parentCount: 3,
            fraction: (index + 1) / 3,
            overlapping: false,
            metrics: {},
          })),
          margins: [],
          metrics: {},
        },
      ],
    ];
  });
  const context = {
    db,
    actorContext: { channel: "mcp" },
  } as AuthenticatedOperationContext;
  const input = {
    metric: "purchase.count" as const,
    dimension: "vendor" as const,
    dateFrom: "2026-01-01",
    dateTo: "2026-03-31",
    granularity: "month" as const,
  };
  const first = await executePlotSparklines(context, { ...input, ids: [code] });
  expect(queries).toHaveLength(2);
  const second = await executePlotSparklines(context, {
    ...input,
    ids: [
      id,
      code,
      "VEN-6789",
      "PRD-2345",
      ...Array.from(
        { length: 46 },
        (_, index) =>
          `VEN-2A${String.fromCharCode(65 + Math.floor(index / 7))}${2 + (index % 7)}`,
      ),
    ],
  });
  expect(queries).toHaveLength(4);
  expect(queries[2]?.text).toContain('"Vendor"."deletedAt"');
  expect(queries[3]?.text).toContain('from "Purchase"');
  expect(queries[3]?.text).toMatch(/= ANY\(/u);
  expect(second.seriesById).toEqual({
    [id]: first.seriesById[code],
    [code]: {
      values: [1, null, 2],
      total: 3,
      min: 1,
      p50: 1.5,
      max: 2,
      latest: 2,
      priorPeriodDeltaPct: null,
    },
  });
});

it("preserves observed zero and reports missing summaries and undefined deltas", () => {
  expect(summarizeSparkline([null, 4, 0])).toEqual({
    values: [null, 4, 0],
    total: 4,
    min: 0,
    p50: 2,
    max: 4,
    latest: 0,
    priorPeriodDeltaPct: -100,
  });
  expect(summarizeSparkline([null, null])).toMatchObject({
    min: null,
    p50: null,
    max: null,
    latest: null,
    priorPeriodDeltaPct: null,
  });
  expect(summarizeSparkline([0, 4]).priorPeriodDeltaPct).toBeNull();
});

it("budgets grouped values across both periods before loading a source", async () => {
  const context = {
    actorContext: { channel: "web" },
  } as AuthenticatedOperationContext;
  const loadCoachingOverview = vi.fn();
  await expect(
    executePlotQuery(
      context,
      {
        dateFrom: "2021-01-01",
        dateTo: "2025-12-31",
        granularity: "day",
        compare: "previous_period",
        series: [
          { metric: "coaching.scale_weight" },
          { metric: "shipment.count", groupBy: "carrier", topN: 20 },
          { metric: "expense.spending_net", groupBy: "vendor", topN: 20 },
        ],
      },
      { loadCoachingOverview },
    ),
  ).rejects.toThrow("fewer groups");
  expect(loadCoachingOverview).not.toHaveBeenCalled();
});

it("keeps denied formula inputs separate from another member's visible series", async () => {
  const denied = testShortcode("ledgerParty", "denied");
  const allowed = testShortcode("ledgerParty", "allowed");
  const output = await executePlotQuery(
    { actorContext: { channel: "web" } } as AuthenticatedOperationContext,
    {
      dateFrom: "2026-01-01",
      dateTo: "2026-01-01",
      granularity: "day",
      compare: "none",
      series: [
        {
          seriesKey: "a",
          metric: "coaching.scale_weight",
          filters: { member: allowed },
        },
        {
          seriesKey: "b",
          metric: "coaching.scale_weight",
          filters: { member: denied },
        },
      ],
      formulas: ["a", "b"].map((requestId) => ({
        id: "copy-" + requestId,
        label: "Scale",
        expression: { nodes: [{ op: "ref", requestId }] },
      })),
    },
    {
      loadCoachingOverview: async (_, input) => {
        if (input.memberId === denied)
          throw createAppError("HOUSEHOLD_MEMBER_REQUIRED", "Member required");
        return {
          series: [{ date: "2026-01-01", scaleWeightKg: 70 }],
        } as unknown as CoachingOverviewOut;
      },
    },
  );
  expect(output.series).toHaveLength(1);
  expect(output.formulas?.[0]?.values[0]).toBeGreaterThan(0);
  expect(output.formulas?.[1]?.formula.reasonCode).toBe("denied_dependency");
  expect(output.formulas?.[1]?.values).toEqual([null]);
});

it("keeps a clamped monthly formula partial without source metadata", async () => {
  const output = await executePlotQuery(
    { actorContext: { channel: "web" } } as AuthenticatedOperationContext,
    {
      dateFrom: "2024-01-15",
      dateTo: "2024-01-31",
      granularity: "month",
      compare: "none",
      series: [{ metric: "coaching.scale_weight", seriesKey: "scale" }],
      formulas: [
        {
          id: "copy",
          label: "Scale",
          expression: { nodes: [{ op: "ref", requestId: "scale" }] },
        },
      ],
    },
    {
      loadCoachingOverview: async () =>
        ({
          series: [{ date: "2024-01-20", scaleWeightKg: 70 }],
        }) as unknown as CoachingOverviewOut,
    },
  );
  expect(output.formulas?.[0]?.meta?.quality).toEqual(["partial"]);
});

describe("selectFoldedGroups", () => {
  it("orders equal counts by key, preserves prior-only unresolved groups, and labels prior-only Other", () => {
    const folded = selectFoldedGroups(
      [
        { key: "b", label: "Beta", count: 3 },
        { key: "a", label: "Alpha", count: 3 },
        { key: "c", label: "Gamma", count: 1 },
      ],
      [
        { key: "a", label: "Alpha", count: 2 },
        { key: "d", label: "Delta", count: 4 },
        {
          key: "__missing__",
          label: "Unattributed",
          count: 1,
          resolution: "unresolved",
        },
      ],
      2,
    );
    expect(folded).toEqual([
      { key: "a", label: "Alpha" },
      { key: "b", label: "Beta" },
      { key: OTHER_BUCKET, label: "Other (1)" },
      {
        key: "__missing__",
        label: "Unattributed",
        resolution: "unresolved",
      },
    ]);

    const priorOnly = selectFoldedGroups(
      [{ key: "a", label: "Alpha", count: 2 }],
      [
        { key: "a", label: "Alpha", count: 1 },
        { key: "legacy", label: "Legacy", count: 5 },
      ],
      2,
    );
    expect(priorOnly).toEqual([
      { key: "a", label: "Alpha" },
      { key: OTHER_BUCKET, label: "Other (prior only)" },
    ]);
  });
});
