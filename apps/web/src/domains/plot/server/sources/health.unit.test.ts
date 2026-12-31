import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import {
  evaluatePlotFormula,
  PLOT_METRIC_BY_ID,
  type PlotFormulaRequest,
} from "@cubby/schemas/plot";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vite-plus/test";

import { readDailyHealthQuantity } from "~/domains/health/server/repo/archive";
import { kgToLb } from "~/lib/body-weight";
import { householdDateTime } from "~/lib/household-date";
import { createDatabase } from "~/server/db/database-runtime";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { aggregateSleepByWakeDate } from "../../sleep-aggregation";
import { buildTimeSpine } from "../spine";
import { mergeLeanBodyMassDays, runHealthPlotSource } from "./health";

it("retains prior-only stages and distinguishes a measured zero from a missing night", async () => {
  const queryCache = new Map<string, Promise<unknown>>();
  queryCache.set(
    JSON.stringify(["health-member", undefined]),
    Promise.resolve({ id: "member" }),
  );
  const current = { dateFrom: "2026-03-03", dateTo: "2026-03-04" };
  const previous = { dateFrom: "2026-03-01", dateTo: "2026-03-02" };
  for (const range of [current, previous]) {
    const nights = aggregateSleepByWakeDate(
      [
        {
          start: householdDateTime(range.dateFrom, 60),
          end: householdDateTime(range.dateFrom, 180),
          label: range === previous ? "asleepUnspecified" : "asleepCore",
        },
      ],
      range,
    );
    queryCache.set(
      JSON.stringify(["health-sleep", "member", range.dateFrom, range.dateTo]),
      Promise.resolve(nights),
    );
  }
  const metric = "health.sleep_stages";
  const result = await runHealthPlotSource({
    operationContext: {} as AuthenticatedOperationContext,
    ...current,
    granularity: "day",
    compare: "previous_period",
    compareRange: previous,
    spine: buildTimeSpine(current.dateFrom, current.dateTo, "day"),
    compareSpine: buildTimeSpine(previous.dateFrom, previous.dateTo, "day"),
    request: { metric, groupBy: "sleepStage" },
    requestId: "stages",
    descriptor: PLOT_METRIC_BY_ID.get(metric)!,
    seriesIndex: 0,
    queryCache,
  });
  const unspecified = result.series.find(
    (s) => s.breakdownKey === "asleepUnspecified",
  );
  expect(unspecified).toMatchObject({
    values: [0, null],
    compareValues: [2, null],
    compareTotal: 2,
    meta: { sampleCounts: [1, 0] },
  });
  expect(unspecified?.meta?.dayMasks).toBeUndefined();
  expect(result.series.some((s) => s.breakdownKey === "awake")).toBe(false);
});

it("emits aligned weekly dayMasks for sleep stages and duration so REM % total succeeds", async () => {
  const queryCache = new Map<string, Promise<unknown>>();
  queryCache.set(
    JSON.stringify(["health-member", undefined]),
    Promise.resolve({ id: "member" }),
  );
  // Two ISO weeks: 2026-01-05..2026-01-11 (Mon + Wed) and 2026-01-12..2026-01-18 (Tue).
  const range = { dateFrom: "2026-01-05", dateTo: "2026-01-18" };
  const nights = aggregateSleepByWakeDate(
    [
      // Mon Jan 5: 1h REM + 7h Core = 8h asleep
      {
        start: householdDateTime("2026-01-05", 60),
        end: householdDateTime("2026-01-05", 120),
        label: "asleepREM",
      },
      {
        start: householdDateTime("2026-01-05", 120),
        end: householdDateTime("2026-01-05", 540),
        label: "asleepCore",
      },
      // Wed Jan 7: 1h REM + 7h Core = 8h asleep
      {
        start: householdDateTime("2026-01-07", 60),
        end: householdDateTime("2026-01-07", 120),
        label: "asleepREM",
      },
      {
        start: householdDateTime("2026-01-07", 120),
        end: householdDateTime("2026-01-07", 540),
        label: "asleepCore",
      },
      // Tue Jan 13: 4h REM + 4h Core = 8h asleep
      {
        start: householdDateTime("2026-01-13", 60),
        end: householdDateTime("2026-01-13", 300),
        label: "asleepREM",
      },
      {
        start: householdDateTime("2026-01-13", 300),
        end: householdDateTime("2026-01-13", 540),
        label: "asleepCore",
      },
    ],
    range,
  );
  queryCache.set(
    JSON.stringify(["health-sleep", "member", range.dateFrom, range.dateTo]),
    Promise.resolve(nights),
  );

  const spine = buildTimeSpine(range.dateFrom, range.dateTo, "week");
  const stagesRes = await runHealthPlotSource({
    operationContext: {} as AuthenticatedOperationContext,
    ...range,
    granularity: "week",
    compare: "none",
    compareRange: null,
    spine,
    compareSpine: null,
    request: { metric: "health.sleep_stages", groupBy: "sleepStage" },
    requestId: "stages",
    descriptor: PLOT_METRIC_BY_ID.get("health.sleep_stages")!,
    seriesIndex: 0,
    queryCache,
  });
  const durationRes = await runHealthPlotSource({
    operationContext: {} as AuthenticatedOperationContext,
    ...range,
    granularity: "week",
    compare: "none",
    compareRange: null,
    spine,
    compareSpine: null,
    request: { metric: "health.sleep_duration" },
    requestId: "asleep",
    descriptor: PLOT_METRIC_BY_ID.get("health.sleep_duration")!,
    seriesIndex: 1,
    queryCache,
  });

  const expectedMasks = [(1 << 0) | (1 << 2), 1 << 1];
  const rem = stagesRes.series.find((s) => s.breakdownKey === "asleepREM")!;
  const asleep = durationRes.series[0]!;
  expect(rem.meta?.dayMasks).toEqual(expectedMasks);
  expect(asleep.meta?.dayMasks).toEqual(expectedMasks);

  const remShareReq: PlotFormulaRequest = {
    id: "rem-share",
    label: "REM share",
    expression: {
      nodes: [
        { op: "ref", requestId: "stages", breakdownKey: "asleepREM" },
        { op: "ref", requestId: "asleep" },
        {
          op: "ratio",
          numerator: 0,
          denominator: 1,
          mode: "ratio_of_sums",
          scale: "percent",
        },
      ],
    },
  };
  const out = evaluatePlotFormula(remShareReq, {
    bucketCount: spine.buckets.length,
    granularity: "week",
    series: [...stagesRes.series, asleep],
  });
  // Total REM = 6h over 3 nights (avg 2h), total asleep = 24h (avg 8h) -> 25%.
  expect(out.values).toEqual([12.5, 50]);
  expect(out.total).toBeCloseTo(25, 5);
  expect(out.formula.warnings).toEqual([]);
});

describe("mergeLeanBodyMassDays", () => {
  it("converts direct HealthKit lean body mass from kg to lb and prefers direct over derived", () => {
    const directKg = new Map([
      ["2026-11-10", 61.5],
      ["2026-12-16", 61.3],
    ]);
    const weightsKg = new Map([
      ["2026-08-01", 74.0],
      ["2026-12-16", 72.3],
    ]);
    const bodyFatPct = new Map([
      ["2026-08-01", 16.0],
      ["2026-12-16", 15.2],
    ]);

    const merged = mergeLeanBodyMassDays(directKg, weightsKg, bodyFatPct);

    // Direct readings win on overlapping dates (61.3 kg, not 72.3 * 0.848 = 61.3104 kg).
    expect(merged.get("2026-11-10")).toBeCloseTo(kgToLb(61.5), 6);
    expect(merged.get("2026-12-16")).toBeCloseTo(kgToLb(61.3), 6);
    // Missing direct reading derives fat-free mass from weight × (1 − body fat %).
    expect(merged.get("2026-08-01")).toBeCloseTo(kgToLb(74.0 * 0.84), 6);
  });

  it("skips days with missing or out-of-range weight or body fat %", () => {
    const directKg = new Map([["2026-11-01", 0]]);
    const weightsKg = new Map([
      ["2026-01-01", 75.0], // no body fat
      ["2026-01-02", 0], // non-positive weight
      ["2026-01-03", 75.0], // 0% body fat
      ["2026-01-04", 75.0], // 100% body fat
      ["2026-01-05", 75.0], // valid
    ]);
    const bodyFatPct = new Map([
      ["2026-01-02", 18.0],
      ["2026-01-03", 0],
      ["2026-01-04", 100],
      ["2026-01-05", 20.0],
    ]);

    const merged = mergeLeanBodyMassDays(directKg, weightsKg, bodyFatPct);

    expect([...merged.keys()]).toEqual(["2026-01-05"]);
    expect(merged.get("2026-01-05")).toBeCloseTo(kgToLb(60.0), 6);
  });
});

describe("readDailyHealthQuantity body-composition rules", () => {
  const memberId = "00000000-0000-4000-8000-000000000010" as LedgerPartyId;

  function mockHealthDb(
    rawDays: {
      day: string;
      unit: string;
      source: string;
      sum: number;
      count: number;
    }[],
    from: string,
    through: string,
    nextDay: string,
    rolledUpV2 = false,
  ) {
    const queries: Array<{ text: string; params: unknown[] }> = [];
    const client = drizzle({
      client: {
        query: async (query: { text: string }, params: unknown[]) => {
          if (/from "HealthStream"/i.test(query.text)) {
            return { rows: [[42, rolledUpV2]], rowCount: 1 };
          }
          queries.push({ text: query.text, params });
          if (rolledUpV2) {
            const byDate = new Map<
              string,
              {
                source: string;
                unit: string;
                sum: number;
                count: number;
              }[]
            >();
            for (const row of rawDays) {
              const list = byDate.get(row.day) ?? [];
              list.push({
                source: row.source,
                unit: row.unit,
                sum: row.sum,
                count: row.count,
              });
              byDate.set(row.day, list);
            }
            const rows = [...byDate.entries()].map(([day, bySourceUnit]) => [
              day,
              { bySourceUnit },
            ]);
            return { rows, rowCount: rows.length };
          }
          return { rows: rawDays, rowCount: rawDays.length };
        },
      } as never,
    });
    const db = createDatabase(() => ({
      client,
      withConnection: (fn) => fn(client),
    }));
    const assertQuerySource = () => {
      expect(queries).toHaveLength(1);
      const q = queries[0]!;
      expect(q.text).toMatch(
        rolledUpV2 ? /from "HealthDay"/i : /from "HealthReading"/i,
      );
      expect(q.params).toEqual(
        expect.arrayContaining(
          rolledUpV2
            ? [from, through]
            : [
                householdDateTime(from).toISOString(),
                householdDateTime(nextDay).toISOString(),
                from,
                through,
              ],
        ),
      );
    };
    return { db, assertQuerySource };
  }

  it.each([false, true])(
    "prefers InBody over competing sources on the same day for body fat %% (rolledUpV2=%s)",
    async (rolledUpV2) => {
      const { db, assertQuerySource } = mockHealthDb(
        [
          // Another app appears first with a higher sum, but InBody must win.
          {
            day: "2026-03-10",
            source: "com.sbs.diet",
            unit: "%",
            sum: 0.19,
            count: 1,
          },
          {
            day: "2026-03-10",
            source: "com.inbody.inbody2014",
            unit: "%",
            sum: 0.155,
            count: 1,
          },
          {
            day: "2026-03-11",
            source: "com.sbs.diet",
            unit: "%",
            sum: 0.18,
            count: 1,
          },
        ],
        "2026-03-01",
        "2026-03-31",
        "2026-04-01",
        rolledUpV2,
      );

      const { byDay, unit } = await readDailyHealthQuantity(
        db,
        memberId,
        "HKQuantityTypeIdentifierBodyFatPercentage",
        "2026-03-01",
        "2026-03-31",
      );

      assertQuerySource();
      expect(unit).toBe("%");
      expect(byDay.get("2026-03-10")).toBeCloseTo(15.5, 4);
      expect(byDay.get("2026-03-11")).toBeCloseTo(18.0, 4);
    },
  );

  it.each([false, true])(
    "normalizes LeanBodyMass from lb to kg and preserves BMI count readings (rolledUpV2=%s)",
    async (rolledUpV2) => {
      const leanMock = mockHealthDb(
        [
          {
            day: "2026-12-10",
            source: "com.inbody.inbody2014",
            unit: "kg",
            sum: 61.3,
            count: 1,
          },
          {
            day: "2026-12-11",
            source: "com.other.scale",
            unit: "lb",
            sum: 132.277,
            count: 1,
          },
        ],
        "2026-12-01",
        "2026-12-31",
        "2027-01-01",
        rolledUpV2,
      );

      const lean = await readDailyHealthQuantity(
        leanMock.db,
        memberId,
        "HKQuantityTypeIdentifierLeanBodyMass",
        "2026-12-01",
        "2026-12-31",
      );
      leanMock.assertQuerySource();
      expect(lean.unit).toBe("kg");
      expect(lean.byDay.get("2026-12-10")).toBeCloseTo(61.3, 4);
      expect(lean.byDay.get("2026-12-11")).toBeCloseTo(60.0, 2);

      const bmiMock = mockHealthDb(
        [
          {
            day: "2026-12-10",
            source: "com.inbody.inbody2014",
            unit: "count",
            sum: 23.1,
            count: 1,
          },
        ],
        "2026-12-01",
        "2026-12-31",
        "2027-01-01",
        rolledUpV2,
      );

      const bmi = await readDailyHealthQuantity(
        bmiMock.db,
        memberId,
        "HKQuantityTypeIdentifierBodyMassIndex",
        "2026-12-01",
        "2026-12-31",
      );
      bmiMock.assertQuerySource();
      expect(bmi.unit).toBe("count");
      expect(bmi.byDay.get("2026-12-10")).toBeCloseTo(23.1, 4);
    },
  );
});
