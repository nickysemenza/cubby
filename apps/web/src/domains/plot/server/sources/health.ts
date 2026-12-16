import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { and, eq, gte, isNotNull, lt, sql } from "drizzle-orm";

import { archiveMember } from "~/domains/health/server/repo/archive";
import {
  HOUSEHOLD_TIMEZONE,
  householdDateTime,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  healthOrigin as origin,
  healthReading as reading,
  healthStream as stream,
} from "~/server/db/schema";

import {
  aggregateSleepByWakeDate,
  type SleepStageKey,
} from "../sleep-aggregation";
import { bucketKeyForDate, type TimeSpine } from "../spine";
import {
  paletteTokenAt,
  round2,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type HealthQuantityMetricId =
  | "health_steps"
  | "health_active_energy"
  | "health_resting_hr"
  | "health_hrv"
  | "health_exercise_minutes"
  | "health_body_fat";

type HealthMetricId =
  | "health_sleep_duration"
  | "health_sleep_stages"
  | HealthQuantityMetricId;

interface QuantitySpec {
  hkType: string;
  cumulative: boolean;
  normalize: (value: number, unit: string | null) => number | null;
}

const QUANTITY_SPECS: Record<HealthQuantityMetricId, QuantitySpec> = {
  health_steps: {
    hkType: "HKQuantityTypeIdentifierStepCount",
    cumulative: true,
    normalize: (value) => Math.round(value),
  },
  health_active_energy: {
    hkType: "HKQuantityTypeIdentifierActiveEnergyBurned",
    cumulative: true,
    normalize: (value, unit) => {
      if (!unit) return value;
      const u = unit.toLowerCase();
      if (u === "kj") return value / 4.184;
      if (u === "cal") return value / 1000;
      return value; // kcal / Cal
    },
  },
  health_resting_hr: {
    hkType: "HKQuantityTypeIdentifierRestingHeartRate",
    cumulative: false,
    normalize: (value) => value,
  },
  health_hrv: {
    hkType: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
    cumulative: false,
    normalize: (value, unit) => {
      if (unit?.toLowerCase() === "s") return value * 1000;
      return value; // ms
    },
  },
  health_exercise_minutes: {
    hkType: "HKQuantityTypeIdentifierAppleExerciseTime",
    cumulative: true,
    normalize: (value, unit) => {
      if (unit?.toLowerCase() === "s") return value / 60;
      if (unit?.toLowerCase() === "hr") return value * 60;
      return value; // min
    },
  },
  health_body_fat: {
    hkType: "HKQuantityTypeIdentifierBodyFatPercentage",
    cumulative: false,
    normalize: (value) => (value <= 1 ? value * 100 : value),
  },
};

const SLEEP_STAGE_META: ReadonlyArray<{
  key: SleepStageKey;
  label: string;
  colorToken: string;
  optionalIfZero?: boolean;
}> = [
  { key: "asleepDeep", label: "Deep", colorToken: "var(--chart-2)" },
  { key: "asleepREM", label: "REM", colorToken: "var(--chart-4)" },
  { key: "asleepCore", label: "Core", colorToken: "var(--chart-1)" },
  {
    key: "asleepUnspecified",
    label: "Asleep (unspecified)",
    colorToken: "var(--chart-7)",
    optionalIfZero: true,
  },
  {
    key: "awake",
    label: "Awake",
    colorToken: "var(--chart-3)",
    optionalIfZero: true,
  },
];

async function querySleepRange(
  db: Database,
  memberId: LedgerPartyId,
  dateFrom: string,
  dateTo: string,
) {
  // Pad by 1 day on both sides so intervals crossing 18:00 boundaries clip accurately.
  const queryStart = householdDateTime(shiftPlainDate(dateFrom, -2));
  const queryEnd = householdDateTime(shiftPlainDate(dateTo, 2));

  const rows = await getDb(db)
    .select({
      start: reading.start,
      end: reading.end,
      label: reading.label,
    })
    .from(reading)
    .innerJoin(stream, eq(stream.id, reading.streamId))
    .where(
      and(
        eq(stream.memberId, memberId),
        eq(stream.type, "HKCategoryTypeIdentifierSleepAnalysis"),
        isNotNull(reading.start),
        isNotNull(reading.end),
        gte(reading.end, queryStart),
        lt(reading.start, queryEnd),
      ),
    );

  const samples = rows.flatMap((r) =>
    r.start && r.end ? [{ start: r.start, end: r.end, label: r.label }] : [],
  );

  return aggregateSleepByWakeDate(samples, { dateFrom, dateTo });
}

async function queryQuantityRange(
  db: Database,
  memberId: LedgerPartyId,
  spec: QuantitySpec,
  dateFrom: string,
  dateTo: string,
): Promise<Map<string, number>> {
  const dayExpr = sql<string>`to_char((${reading.start} at time zone 'UTC') at time zone ${HOUSEHOLD_TIMEZONE}, 'YYYY-MM-DD')`;

  const rows = await getDb(db)
    .select({
      day: dayExpr,
      unit: origin.unit,
      source: origin.source,
      sum: sql<number>`sum(${reading.value})`.mapWith(Number),
      count: sql<number>`count(${reading.value})::int`.mapWith(Number),
    })
    .from(reading)
    .innerJoin(stream, eq(stream.id, reading.streamId))
    .innerJoin(origin, eq(origin.id, reading.originId))
    .where(
      and(
        eq(stream.memberId, memberId),
        eq(stream.type, spec.hkType),
        gte(reading.start, householdDateTime(dateFrom)),
        lt(reading.start, householdDateTime(shiftPlainDate(dateTo, 1))),
        isNotNull(reading.value),
      ),
    )
    .groupBy(sql`1, 2, 3`);

  const byDay = new Map<string, number>();

  if (spec.cumulative) {
    // Cumulative metrics (steps, active energy, exercise minutes): sum normalized
    // readings per (day, source), then keep the highest single source per day to
    // avoid Watch + iPhone double counting, matching `healthSeries` in `archive.ts`.
    const byDaySource = new Map<string, Map<string, number>>();
    for (const row of rows) {
      const normalized = spec.normalize(row.sum, row.unit);
      if (normalized === null || !Number.isFinite(normalized)) continue;
      let perSource = byDaySource.get(row.day);
      if (!perSource) {
        perSource = new Map();
        byDaySource.set(row.day, perSource);
      }
      perSource.set(row.source, (perSource.get(row.source) ?? 0) + normalized);
    }
    for (const [day, perSource] of byDaySource) {
      let best = -Infinity;
      for (const val of perSource.values()) {
        if (val > best) best = val;
      }
      if (Number.isFinite(best)) byDay.set(day, best);
    }
    return byDay;
  }

  // Non-cumulative metrics (HRV, resting HR, body fat): normalize each (day, unit,
  // source) mean before combining with exact per-unit sample counts so mixed units
  // (e.g. HRV in `s` and `ms`) average accurately instead of dropping secondary units.
  const accum = new Map<string, { weightedSum: number; count: number }>();
  for (const row of rows) {
    if (row.count <= 0) continue;
    const rawMean = row.sum / row.count;
    const normalizedMean = spec.normalize(rawMean, row.unit);
    if (normalizedMean === null || !Number.isFinite(normalizedMean)) continue;
    const existing = accum.get(row.day) ?? { weightedSum: 0, count: 0 };
    existing.weightedSum += normalizedMean * row.count;
    existing.count += row.count;
    accum.set(row.day, existing);
  }
  for (const [day, { weightedSum, count }] of accum) {
    if (count > 0) byDay.set(day, weightedSum / count);
  }
  return byDay;
}

function projectDayMapToSpine(
  dayMap: ReadonlyMap<string, number>,
  spine: TimeSpine,
  granularity: PlotSourceContext["granularity"],
): {
  values: (number | null)[];
  sampleCount: number;
  periodMean: number | null;
} {
  const sums = Array<number>(spine.buckets.length).fill(0);
  const counts = Array<number>(spine.buckets.length).fill(0);
  let sampleCount = 0;
  let totalRawSum = 0;

  for (const [day, val] of dayMap) {
    const key = bucketKeyForDate(day, granularity);
    const idx = spine.indexByKey.get(key);
    if (idx === undefined) continue;
    sums[idx] = (sums[idx] ?? 0) + val;
    counts[idx] = (counts[idx] ?? 0) + 1;
    totalRawSum += val;
    sampleCount += 1;
  }

  const values = sums.map((sum, i) => {
    const c = counts[i] ?? 0;
    return c > 0 ? round2(sum / c) : null;
  });

  return {
    values,
    sampleCount,
    periodMean: sampleCount > 0 ? round2(totalRawSum / sampleCount) : null,
  };
}

export async function runHealthPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const member = await archiveMember(
    ctx.operationContext,
    ctx.request.filters?.member,
  );
  const db = ctx.operationContext.db;
  const metric = ctx.request.metric as HealthMetricId;

  if (metric === "health_sleep_duration" || metric === "health_sleep_stages") {
    const nights = await querySleepRange(
      db,
      member.id,
      ctx.dateFrom,
      ctx.dateTo,
    );

    if (metric === "health_sleep_duration") {
      const dayMap = new Map<string, number>();
      for (const [wakeDate, summary] of nights) {
        dayMap.set(wakeDate, summary.totalAsleepHours);
      }
      const projected = projectDayMapToSpine(
        dayMap,
        ctx.spine,
        ctx.granularity,
      );

      let compareValues: (number | null)[] | null = null;
      let compareTotal: number | null = null;
      if (ctx.compareRange && ctx.compareSpine) {
        const prevNights = await querySleepRange(
          db,
          member.id,
          ctx.compareRange.dateFrom,
          ctx.compareRange.dateTo,
        );
        const prevMap = new Map<string, number>();
        for (const [wakeDate, summary] of prevNights) {
          prevMap.set(wakeDate, summary.totalAsleepHours);
        }
        const prevProjected = projectDayMapToSpine(
          prevMap,
          ctx.compareSpine,
          ctx.granularity,
        );
        compareValues = Array.from(
          { length: ctx.spine.buckets.length },
          (_, i) =>
            i < prevProjected.values.length
              ? (prevProjected.values[i] ?? null)
              : null,
        );
        compareTotal = prevProjected.periodMean;
      }

      return {
        series: [
          {
            id: ctx.requestId,
            requestId: ctx.requestId,
            metric,
            label: ctx.descriptor.label,
            unit: "hours",
            missingPolicy: "gap",
            aggregation: "avg",
            breakdownKey: null,
            breakdownLabel: null,
            emoji: null,
            colorToken: paletteTokenAt(ctx.seriesIndex),
            pattern: null,
            isRemainder: false,
            values: projected.values,
            compareValues,
            total: projected.periodMean,
            compareTotal,
            count: projected.sampleCount,
            drillFilter: null,
            meta: { sampleCount: projected.sampleCount },
          },
        ],
        warnings: [],
      };
    }

    // Sleep stages breakdown (REM, Deep, Core, Unspecified, Awake).
    const stageSeries: PlotSeriesOut[] = [];
    for (const meta of SLEEP_STAGE_META) {
      const dayMap = new Map<string, number>();
      let hasPositive = false;
      for (const [wakeDate, summary] of nights) {
        const hrs = summary.stages[meta.key];
        dayMap.set(wakeDate, hrs);
        if (hrs > 0) hasPositive = true;
      }
      if (meta.optionalIfZero && !hasPositive) continue;

      const projected = projectDayMapToSpine(
        dayMap,
        ctx.spine,
        ctx.granularity,
      );
      stageSeries.push({
        id: `${ctx.requestId}:${meta.key}`,
        requestId: ctx.requestId,
        metric,
        label: meta.label,
        unit: "hours",
        missingPolicy: "gap",
        aggregation: "avg",
        breakdownKey: meta.key,
        breakdownLabel: meta.label,
        emoji: null,
        colorToken: meta.colorToken,
        pattern: null,
        isRemainder: false,
        values: projected.values,
        compareValues: null,
        total: projected.periodMean,
        compareTotal: null,
        count: projected.sampleCount,
        drillFilter: null,
        meta: { sampleCount: projected.sampleCount },
      });
    }

    return { series: stageSeries, warnings: [] };
  }

  // Quantity metrics
  const spec = QUANTITY_SPECS[metric];
  const dayMap = await queryQuantityRange(
    db,
    member.id,
    spec,
    ctx.dateFrom,
    ctx.dateTo,
  );
  const projected = projectDayMapToSpine(dayMap, ctx.spine, ctx.granularity);

  let compareValues: (number | null)[] | null = null;
  let compareTotal: number | null = null;
  if (ctx.compareRange && ctx.compareSpine && ctx.descriptor.supportsCompare) {
    const prevMap = await queryQuantityRange(
      db,
      member.id,
      spec,
      ctx.compareRange.dateFrom,
      ctx.compareRange.dateTo,
    );
    const prevProjected = projectDayMapToSpine(
      prevMap,
      ctx.compareSpine,
      ctx.granularity,
    );
    compareValues = Array.from({ length: ctx.spine.buckets.length }, (_, i) =>
      i < prevProjected.values.length
        ? (prevProjected.values[i] ?? null)
        : null,
    );
    compareTotal = prevProjected.periodMean;
  }

  return {
    series: [
      {
        id: ctx.requestId,
        requestId: ctx.requestId,
        metric,
        label: ctx.descriptor.label,
        unit: ctx.descriptor.unit,
        missingPolicy: "gap",
        aggregation: "avg",
        breakdownKey: null,
        breakdownLabel: null,
        emoji: null,
        colorToken: paletteTokenAt(ctx.seriesIndex),
        pattern: null,
        isRemainder: false,
        values: projected.values,
        compareValues,
        total: projected.periodMean,
        compareTotal,
        count: projected.sampleCount,
        drillFilter: null,
        meta: { sampleCount: projected.sampleCount },
      },
    ],
    warnings: [],
  };
}
