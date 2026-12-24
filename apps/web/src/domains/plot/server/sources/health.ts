import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { PlotMetricId, PlotSemanticTone } from "@cubby/schemas/plot";
import { and, eq, isNotNull, lte, sql } from "drizzle-orm";

import {
  archiveMember,
  readDailyHealthQuantity,
  readSleepingHeartRate,
} from "~/domains/health/server/repo/archive";
import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  healthReading as reading,
  healthStream as stream,
} from "~/server/db/schema";

import {
  aggregateSleepByWakeDate,
  type SleepStageKey,
} from "../sleep-aggregation";
import { bucketDaily, pairCompareValues, type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  plotSeries,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type QuantityMetric = Exclude<
  Extract<PlotMetricId, `health.${string}`>,
  "health.sleep_duration" | "health.sleep_stages" | "health.sleeping_hr"
>;
const QUANTITY_TYPES: Record<QuantityMetric, string> = {
  "health.steps": "HKQuantityTypeIdentifierStepCount",
  "health.active_energy": "HKQuantityTypeIdentifierActiveEnergyBurned",
  "health.resting_hr": "HKQuantityTypeIdentifierRestingHeartRate",
  "health.hrv": "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
  "health.exercise_minutes": "HKQuantityTypeIdentifierAppleExerciseTime",
  "health.body_fat": "HKQuantityTypeIdentifierBodyFatPercentage",
};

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

async function querySleepRange(
  ctx: PlotSourceContext,
  db: Database,
  memberId: LedgerPartyId,
  dateFrom: string,
  dateTo: string,
) {
  // Pad by 1 day on both sides so intervals crossing 18:00 boundaries clip accurately.
  const queryStart = householdDateTime(shiftPlainDate(dateFrom, -2));
  const queryEnd = householdDateTime(shiftPlainDate(dateTo, 2));

  const [sleepStream] = await memoizePlotQuery(
    ctx,
    JSON.stringify(["sleep-stream", memberId]),
    async () =>
      getDb(db)
        .select({ id: stream.id })
        .from(stream)
        .where(
          and(
            eq(stream.memberId, memberId),
            eq(stream.type, "HKCategoryTypeIdentifierSleepAnalysis"),
          ),
        )
        .limit(1),
  );
  if (!sleepStream) return aggregateSleepByWakeDate([], { dateFrom, dateTo });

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
      return readSleepingHeartRate(
        db,
        member.id,
        [...nights.values()].flatMap(({ wakeDate, asleepIntervals }) =>
          asleepIntervals.map((interval) => ({ wakeDate, ...interval })),
        ),
      );
    }
    const { byDay } = await readDailyHealthQuantity(
      db,
      member.id,
      QUANTITY_TYPES[metric as QuantityMetric],
      spine.effectiveDateFrom,
      spine.effectiveDateTo,
      (load) =>
        memoizePlotQuery(
          ctx,
          JSON.stringify(["quantity-stream", member.id, metric]),
          load,
        ),
    );
    return byDay;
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
