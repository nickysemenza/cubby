import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { PlotMetricId, PlotSemanticTone } from "@cubby/schemas/plot";
import { and, asc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";

import {
  archiveMember,
  getHealthWeights,
  readDailyHealthQuantity,
  readSleepingHeartRate,
} from "~/domains/health/server/repo/archive";
import { kgToLb } from "~/lib/body-weight";
import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  CURRENT_HEALTH_ROLLUP_VERSION,
  healthDay,
  healthReading as reading,
  healthStream as stream,
} from "~/server/db/schema";

import {
  aggregateSleepByWakeDate,
  type SleepNightSummary,
  type SleepStageKey,
} from "../../sleep-aggregation";
import { bucketDaily, pairCompareValues, type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  plotSeries,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type QuantityMetric = Exclude<
  Extract<PlotMetricId, `health.${string}`>,
  | "health.sleep_duration"
  | "health.sleep_stages"
  | "health.sleeping_hr"
  | "health.lean_body_mass"
>;
const QUANTITY_TYPES: Record<QuantityMetric, string> = {
  "health.steps": "HKQuantityTypeIdentifierStepCount",
  "health.active_energy": "HKQuantityTypeIdentifierActiveEnergyBurned",
  "health.resting_hr": "HKQuantityTypeIdentifierRestingHeartRate",
  "health.hrv": "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
  "health.exercise_minutes": "HKQuantityTypeIdentifierAppleExerciseTime",
  "health.body_fat": "HKQuantityTypeIdentifierBodyFatPercentage",
  "health.bmi": "HKQuantityTypeIdentifierBodyMassIndex",
};

/**
 * Combine direct HealthKit lean body mass (kg) with a fat-free mass fallback
 * (`weight × (1 − body fat %)`) for days missing a direct reading, returning lb.
 */
export function mergeLeanBodyMassDays(
  directKg: ReadonlyMap<string, number>,
  weightsKg: ReadonlyMap<string, number>,
  bodyFatPct: ReadonlyMap<string, number>,
): Map<string, number> {
  const byDay = new Map<string, number>();
  for (const [day, kg] of directKg) {
    if (Number.isFinite(kg) && kg > 0) {
      byDay.set(day, kgToLb(kg));
    }
  }
  for (const [day, weightKg] of weightsKg) {
    if (byDay.has(day)) continue;
    const bf = bodyFatPct.get(day);
    if (
      bf == null ||
      !Number.isFinite(weightKg) ||
      weightKg <= 0 ||
      !Number.isFinite(bf) ||
      bf <= 0 ||
      bf >= 100
    ) {
      continue;
    }
    const derivedKg = weightKg * (1 - bf / 100);
    if (Number.isFinite(derivedKg) && derivedKg > 0) {
      byDay.set(day, kgToLb(derivedKg));
    }
  }
  return byDay;
}

const SLEEP_STAGES: ReadonlyArray<{
  key: SleepStageKey;
  label: string;
  semanticTone: PlotSemanticTone;
  optionalIfZero?: boolean;
}> = [
  { key: "asleepDeep", label: "Deep", semanticTone: "sleep_deep" },
  { key: "asleepCore", label: "Core", semanticTone: "sleep_core" },
  { key: "asleepREM", label: "REM", semanticTone: "sleep_rem" },
  {
    key: "asleepUnspecified",
    label: "Unspecified",
    semanticTone: "sleep_unspecified",
    optionalIfZero: true,
  },
  {
    key: "awake",
    label: "Awake",
    semanticTone: "sleep_awake",
    optionalIfZero: true,
  },
];

type PlotSleepNight = SleepNightSummary & {
  sleepingHrBpm?: number | null;
  fromRollup?: true;
};

async function querySleepRange(
  ctx: PlotSourceContext,
  db: Database,
  memberId: LedgerPartyId,
  dateFrom: string,
  dateTo: string,
): Promise<Map<string, PlotSleepNight>> {
  const [sleepStream] = await memoizePlotQuery(
    ctx,
    JSON.stringify(["sleep-stream", memberId]),
    async () =>
      getDb(db)
        .select({
          id: stream.id,
          daysRolledUp: stream.daysRolledUp,
          rollupVersion: stream.rollupVersion,
        })
        .from(stream)
        .where(
          and(
            eq(stream.memberId, memberId),
            eq(stream.type, "HKCategoryTypeIdentifierSleepAnalysis"),
          ),
        )
        .limit(1),
  );
  if (!sleepStream) return new Map();

  if (
    sleepStream.daysRolledUp &&
    Number(sleepStream.rollupVersion) >= CURRENT_HEALTH_ROLLUP_VERSION
  ) {
    const dayRows = await getDb(db)
      .select({ date: healthDay.date, stages: healthDay.stages })
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream.id),
          gte(healthDay.date, dateFrom),
          lte(healthDay.date, dateTo),
        ),
      )
      .orderBy(asc(healthDay.date));
    const nights = new Map<string, PlotSleepNight>();
    for (const row of dayRows) {
      const sleep = row.stages?.sleep;
      if (!sleep || sleep.asleepIntervals.length === 0) continue;
      nights.set(row.date, {
        wakeDate: row.date,
        totalAsleepHours: sleep.totalAsleepHours,
        stages: {
          asleepDeep: sleep.asleepDeep,
          asleepCore: sleep.asleepCore,
          asleepREM: sleep.asleepREM,
          asleepUnspecified: sleep.asleepUnspecified,
          awake: sleep.awake,
        },
        asleepIntervals: sleep.asleepIntervals.map((iv) => ({
          start: new Date(iv.start),
          end: new Date(iv.end),
        })),
        sleepingHrBpm: sleep.sleepingHrBpm,
        fromRollup: true,
      });
    }
    return nights;
  }

  // Legacy un-rolled stream fallback: bounded GiST range read.
  // Pad by 2 days on both sides so intervals crossing 18:00 boundaries clip accurately.
  const queryStart = householdDateTime(shiftPlainDate(dateFrom, -2));
  const queryEnd = householdDateTime(shiftPlainDate(dateTo, 2));

  // Uses HealthReading_stream_range_gist_idx (`(streamId, tsrange(start, end, '[]'))`
  // WHERE label IS NOT NULL AND start IS NOT NULL AND end IS NOT NULL AND start <= end)
  // with exact boundary parity (`end >= queryStart AND start < queryEnd`, including zero-length intervals).
  const startUtcIso = queryStart.toISOString();
  const endUtcIso = queryEnd.toISOString();
  const rows = await getDb(db)
    .select({
      start: reading.start,
      end: reading.end,
      label: reading.label,
    })
    .from(reading)
    .where(
      and(
        eq(reading.streamId, sleepStream.id),
        isNotNull(reading.label),
        isNotNull(reading.start),
        isNotNull(reading.end),
        lte(reading.start, reading.end),
        sql`tsrange(${reading.start}, ${reading.end}, '[]') && tsrange((${startUtcIso}::timestamptz AT TIME ZONE 'UTC'), (${endUtcIso}::timestamptz AT TIME ZONE 'UTC'), '[)')`,
      ),
    );

  const samples = rows.flatMap((r) =>
    r.start && r.end ? [{ start: r.start, end: r.end, label: r.label }] : [],
  );

  return aggregateSleepByWakeDate(samples, { dateFrom, dateTo });
}

export async function runHealthPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const memberCode = ctx.request.filters?.member;
  const member = await memoizePlotQuery(
    ctx,
    JSON.stringify(["health-member", memberCode]),
    () => archiveMember(ctx.operationContext, memberCode),
  );
  const db = ctx.operationContext.db;
  const metric = ctx.request.metric;
  const loadSleep = (spine: TimeSpine) => {
    const { effectiveDateFrom: from, effectiveDateTo: to } = spine;
    return memoizePlotQuery(
      ctx,
      JSON.stringify(["health-sleep", member.id, from, to]),
      () => querySleepRange(ctx, db, member.id, from, to),
    );
  };

  if (metric === "health.sleep_stages") {
    const nights = await loadSleep(ctx.spine);
    const priorNights = ctx.compareSpine
      ? await loadSleep(ctx.compareSpine)
      : null;
    const series = SLEEP_STAGES.flatMap(
      ({ key, label, semanticTone, optionalIfZero }) => {
        const projectStage = (source: typeof nights, spine: TimeSpine) => {
          const days = new Map(
            [...source].map(([day, night]) => [day, night.stages[key]]),
          );
          return bucketDaily(days, spine, ctx.granularity, "avg");
        };
        const current = projectStage(nights, ctx.spine);
        const previous =
          priorNights && ctx.compareSpine
            ? projectStage(priorNights, ctx.compareSpine)
            : null;
        if (
          optionalIfZero &&
          !current.values.some((v) => v != null && v > 0) &&
          !previous?.values.some((v) => v != null && v > 0)
        )
          return [];
        const { values, total, sampleCount, sampleCounts, dayMasks } = current;
        return [
          plotSeries(ctx, {
            id: `${ctx.requestId}:${key}`,
            label,
            breakdownKey: key,
            breakdownLabel: label,
            semanticTone,
            values,
            total,
            count: sampleCount,
            compareValues: previous
              ? pairCompareValues(previous.values, values.length)
              : null,
            compareTotal: previous?.total ?? null,
            meta: {
              sampleCount,
              sampleCounts,
              ...(dayMasks ? { dayMasks } : {}),
            },
          }),
        ];
      },
    );
    return {
      series: series.map((stage, rank) => ({ ...stage, rank })),
      warnings: [],
    };
  }

  const loadQuantityDays = (hkType: string, spine: TimeSpine) =>
    memoizePlotQuery(
      ctx,
      JSON.stringify([
        "health-qty",
        member.id,
        hkType,
        spine.effectiveDateFrom,
        spine.effectiveDateTo,
      ]),
      async () => {
        const { byDay } = await readDailyHealthQuantity(
          db,
          member.id,
          hkType,
          spine.effectiveDateFrom,
          spine.effectiveDateTo,
          (load) =>
            memoizePlotQuery(
              ctx,
              JSON.stringify(["quantity-stream", member.id, hkType]),
              load,
            ),
        );
        return byDay;
      },
    );

  const loadDays = async (spine: TimeSpine): Promise<Map<string, number>> => {
    if (metric === "health.sleep_duration") {
      return new Map(
        [...(await loadSleep(spine))].map(([day, night]) => [
          day,
          night.totalAsleepHours,
        ]),
      );
    }
    if (metric === "health.sleeping_hr") {
      const nights = await loadSleep(spine);
      if (nights.size === 0) return new Map();
      const allRolledUp = [...nights.values()].every(
        (night) => night.fromRollup === true,
      );
      if (allRolledUp) {
        const byDay = new Map<string, number>();
        for (const [day, night] of nights) {
          if (
            night.sleepingHrBpm != null &&
            Number.isFinite(night.sleepingHrBpm)
          )
            byDay.set(day, night.sleepingHrBpm);
        }
        return byDay;
      }
      return readSleepingHeartRate(
        db,
        member.id,
        [...nights.values()].flatMap(({ wakeDate, asleepIntervals }) =>
          asleepIntervals.map((interval) => ({ wakeDate, ...interval })),
        ),
      );
    }
    if (metric === "health.lean_body_mass") {
      // Run sequentially to stay within the Worker's single-socket MCP budget.
      const directKg = await loadQuantityDays(
        "HKQuantityTypeIdentifierLeanBodyMass",
        spine,
      );
      const weightsKg = await memoizePlotQuery(
        ctx,
        JSON.stringify([
          "health-weights",
          member.id,
          spine.effectiveDateFrom,
          spine.effectiveDateTo,
        ]),
        () =>
          getHealthWeights(
            db,
            member.id,
            spine.effectiveDateFrom,
            spine.effectiveDateTo,
          ),
      );
      const bodyFatPct = await loadQuantityDays(
        "HKQuantityTypeIdentifierBodyFatPercentage",
        spine,
      );
      return mergeLeanBodyMassDays(directKg, weightsKg, bodyFatPct);
    }
    return loadQuantityDays(QUANTITY_TYPES[metric as QuantityMetric], spine);
  };
  const project = async (spine: TimeSpine) =>
    bucketDaily(await loadDays(spine), spine, ctx.granularity, "avg");
  const current = await project(ctx.spine);
  const previous = ctx.compareSpine ? await project(ctx.compareSpine) : null;
  return {
    series: [
      plotSeries(ctx, {
        values: current.values,
        total: current.total,
        count: current.sampleCount,
        compareValues: previous
          ? pairCompareValues(previous.values, current.values.length)
          : null,
        compareTotal: previous?.total ?? null,
        meta: {
          sampleCount: current.sampleCount,
          sampleCounts: current.sampleCounts,
          ...(current.dayMasks ? { dayMasks: current.dayMasks } : {}),
        },
      }),
    ],
    warnings: [],
  };
}
