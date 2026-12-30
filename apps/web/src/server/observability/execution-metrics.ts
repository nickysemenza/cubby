import { derivedDrainStats, executionMetrics } from "@cubby/schemas/ai";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_START,
  QUIET_HOURS_END,
} from "@cubby/schemas/values/client-constants";
import { z } from "zod";

import { getTelemetryDataset } from "~/server/cf-env";

import {
  analyticsCountSchema as count,
  analyticsIsoTimestampSchema,
  analyticsTimestampSchema,
  queryAnalyticsEngineSql,
  sqlDateTimeLiteral,
  sqlStringLiteral,
  TELEMETRY_DATASET,
  TELEMETRY_EVENT_INDEX,
} from "./analytics-engine";

// oxlint-disable-next-line cubby/no-inline-display-format -- extracts the Pacific hour for metrics
const pacificHour = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  hourCycle: "h23",
  timeZone: HOUSEHOLD_TIMEZONE,
});

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const QUIET_NO_PROGRESS_CLAIMS =
  "SUM(IF(blob4='quiet' AND (double2>0 OR blob2='waiting'),_sample_interval,0))";
const QUEUE_WORKLOADS = [
  "queue",
  "queue.placed",
  "scheduled",
  "scheduled.placed",
];

const isQuietPacificHour = (hour: number) =>
  hour >= QUIET_HOURS_START || hour < QUIET_HOURS_END;

/**
 * The last day's Pacific quiet hours as UTC timestamp ranges, computed here so
 * the Analytics Engine filter needs no time-zone support.
 */
function quietWindowSql(now: Date): string {
  const end = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS;
  const ranges: [number, number][] = [];
  for (let at = end - DAY_MS; at < end; at += HOUR_MS) {
    if (!isQuietPacificHour(Number(pacificHour.format(at)))) continue;
    const last = ranges.at(-1);
    if (last && last[1] === at) last[1] = at + HOUR_MS;
    else ranges.push([at, at + HOUR_MS]);
  }
  return `(${ranges
    .map(
      ([from, to]) =>
        `(timestamp>=${sqlDateTimeLiteral(new Date(from))} AND timestamp<${sqlDateTimeLiteral(new Date(to))})`,
    )
    .join(" OR ")})`;
}

export async function readExecutionMetrics(now = new Date()) {
  const empty = {
    passes: [],
    wakes: [],
    asks: [],
    neonTimeline: [],
    laneContention: [],
    quietWakes: [],
    queueWorkloads: [],
    jobWorkloads: [],
    expensiveQueries: [],
    derivedDrains: null,
  };
  if (!getTelemetryDataset()) return empty;
  const nowMs = now.getTime();
  const startMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
  const from = sqlDateTimeLiteral(new Date(nowMs - DAY_MS));
  const until = sqlDateTimeLiteral(now);
  const lastDay = (event: keyof typeof TELEMETRY_EVENT_INDEX) =>
    `FROM ${TELEMETRY_DATASET} WHERE index1='${TELEMETRY_EVENT_INDEX[event]}'
      AND timestamp>=${from} AND timestamp<${until}`;
  const [
    passes,
    wakes,
    asks,
    lanes,
    hours,
    quietNoProgressHours,
    quietWakes,
    queueWorkloads,
    jobWorkloads,
    expensiveQueries,
    derivedDrains,
  ] = await Promise.all([
    queryAnalyticsEngineSql(
      `SELECT blob1 AS name,SUM(_sample_interval) AS pages,
      quantileExactWeighted(0.5)(double1,_sample_interval) AS durationMsP50,
      quantileExactWeighted(0.95)(double1,_sample_interval) AS durationMsP95,
      SUM(IF(blob2='error',_sample_interval,0)) AS errors,
      ${QUIET_NO_PROGRESS_CLAIMS} AS quietNoProgressClaims ${lastDay("passPage")} GROUP BY name ORDER BY pages DESC`,
      executionMetrics.shape.passes.element.extend({
        pages: count,
        durationMsP50: count,
        durationMsP95: count,
        errors: count,
        quietNoProgressClaims: count,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT blob1 AS source,SUM(_sample_interval) AS count,SUM(double1*_sample_interval) AS cronFallbackCount ${lastDay("wake")} GROUP BY source`,
      executionMetrics.shape.wakes.element.extend({
        count,
        cronFallbackCount: count,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT blob1 AS feature,blob2 AS tier,blob3 AS rung,SUM(_sample_interval) AS calls,SUM(double1*_sample_interval) AS rateLimited ${lastDay("askCall")} GROUP BY feature,tier,rung ORDER BY calls DESC`,
      executionMetrics.shape.asks.element.extend({
        calls: count,
        rateLimited: count,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT blob1 AS lane,SUM(_sample_interval) AS count ${lastDay("gateContention")} GROUP BY lane`,
      executionMetrics.shape.laneContention.element.extend({ count }),
    ),
    queryAnalyticsEngineSql(
      `SELECT toStartOfInterval(timestamp,INTERVAL '1' HOUR) AS hour,SUM(_sample_interval) AS wakeCount,MAX(double7) AS maxAcquireMs,
      SUM(IF(blob6='routine',_sample_interval,0)) AS routine ${lastDay("dbOp")} AND double5>0 AND timestamp>=${sqlDateTimeLiteral(new Date(startMs))} GROUP BY hour ORDER BY hour`,
      z.object({
        hour: analyticsTimestampSchema,
        wakeCount: count,
        maxAcquireMs: count,
        routine: count,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT toStartOfInterval(timestamp,INTERVAL '1' HOUR) AS hour,
      ${QUIET_NO_PROGRESS_CLAIMS} AS quietNoProgressClaims ${lastDay("passPage")} AND timestamp>=${sqlDateTimeLiteral(new Date(startMs))} GROUP BY hour ORDER BY hour`,
      z.object({
        hour: analyticsTimestampSchema,
        quietNoProgressClaims: count,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT blob1 AS route,blob2 AS workload,blob4 AS operations,blob6 AS routineFlag,SUM(_sample_interval) AS invocations,
      SUM(double2*_sample_interval) AS queries,SUM(double5*_sample_interval) AS acquires,MAX(double7) AS maxAcquireMs ${lastDay("dbOp")} AND double5>0 AND ${quietWindowSql(now)}
      GROUP BY route,workload,operations,routineFlag ORDER BY acquires DESC LIMIT 25`,
      z.object({
        route: z.string(),
        workload: z.string(),
        operations: z.string(),
        routineFlag: z.string().catch(""),
        invocations: count,
        queries: count,
        acquires: count,
        maxAcquireMs: count,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT blob2 AS workload,blob1 AS route,SUM(_sample_interval) AS invocations,SUM(double2*_sample_interval) AS queries,
      SUM(double5*_sample_interval) AS acquires,SUM(double3*_sample_interval) AS totalQueryMs ${lastDay("dbOp")} AND double5>0
      AND blob2 IN (${QUEUE_WORKLOADS.map(sqlStringLiteral).join(",")}) GROUP BY workload,route ORDER BY queries DESC LIMIT 20`,
      executionMetrics.shape.queueWorkloads.unwrap().element.extend({
        invocations: count,
        queries: count,
        acquires: count,
        totalQueryMs: count,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT blob1 AS job,SUM(_sample_interval) AS runs,SUM(double2*_sample_interval) AS queries,
      SUM(double3*_sample_interval) AS totalQueryMs ${lastDay("dbJob")} GROUP BY job ORDER BY totalQueryMs DESC LIMIT 25`,
      executionMetrics.shape.jobWorkloads.unwrap().element.extend({
        runs: count,
        queries: count,
        totalQueryMs: count,
      }),
    ),
    // Counters reset when Postgres restarts, so keep each statement's heaviest reading, not its latest.
    queryAnalyticsEngineSql(
      `SELECT blob1 AS queryId,blob2 AS role,argMax(blob3,double3) AS query,argMax(double1,double3) AS calls,
      argMax(double2,double3) AS pagesPerCall,MAX(double3) AS totalPages,argMax(double4,double3) AS share,
      argMax(double5,double3) AS meanMs,MAX(timestamp) AS lastFlaggedAt ${lastDay("expensiveQuery")}
      GROUP BY queryId,role ORDER BY totalPages DESC LIMIT 20`,
      executionMetrics.shape.expensiveQueries.unwrap().element.extend({
        calls: count,
        pagesPerCall: count,
        totalPages: count,
        share: z.coerce.number(),
        meanMs: count,
        lastFlaggedAt: analyticsIsoTimestampSchema,
      }),
    ),
    queryAnalyticsEngineSql(
      `SELECT SUM(_sample_interval) AS batches,SUM(double2*_sample_interval) AS rows,
      quantileExactWeighted(0.5)(double1,_sample_interval) AS lagMsP50,
      quantileExactWeighted(0.95)(double1,_sample_interval) AS lagMsP95,
      MAX(double1) AS lagMsMax,
      SUM(IF(blob1='error',_sample_interval,0)) AS failures ${lastDay("derivedDrain")}`,
      derivedDrainStats.extend({
        batches: count,
        rows: count,
        lagMsP50: count,
        lagMsP95: count,
        lagMsMax: count,
        failures: count,
      }),
    ),
  ]);
  const observed = new Map(hours?.map((row) => [row.hour.getTime(), row]));
  const quietNoProgress = new Map(
    quietNoProgressHours?.map((row) => [
      row.hour.getTime(),
      row.quietNoProgressClaims,
    ]),
  );
  const hasTimeline = Boolean(hours?.length || quietNoProgressHours?.length);
  const neonTimeline = hasTimeline
    ? Array.from({ length: 24 }, (_, offset) => {
        const at = new Date(startMs + offset * HOUR_MS);
        const row = observed.get(at.getTime());
        const hour = Number(pacificHour.format(at));
        const isQuiet = isQuietPacificHour(hour);
        return {
          hour: at.toISOString(),
          pacificHour: hour,
          wakeCount: row?.wakeCount ?? 0,
          maxAcquireMs: row?.maxAcquireMs ?? 0,
          quietRoutineWakes: isQuiet ? (row?.routine ?? 0) : 0,
          quietNoProgressClaims: isQuiet
            ? (quietNoProgress.get(at.getTime()) ?? 0)
            : 0,
        };
      })
    : [];
  return {
    passes: passes ?? [],
    wakes: wakes ?? [],
    asks: asks ?? [],
    laneContention: lanes ?? [],
    neonTimeline,
    quietWakes: (quietWakes ?? []).map(({ routineFlag, ...row }) => ({
      ...row,
      routine: routineFlag === "routine",
    })),
    queueWorkloads: queueWorkloads ?? [],
    jobWorkloads: jobWorkloads ?? [],
    expensiveQueries: expensiveQueries ?? [],
    derivedDrains: derivedDrains?.[0]?.batches ? derivedDrains[0] : null,
  };
}
