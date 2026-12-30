import {
  dbMetricsBucketSchema,
  dbMetricsReleaseRowSchema,
  dbMetricsRowSchema,
} from "@cubby/schemas/ai";
import { z } from "zod";

import {
  analyticsCountSchema,
  analyticsIsoTimestampSchema,
  queryAnalyticsEngineSql,
  sqlDateTimeLiteral,
  TELEMETRY_DATASET,
  TELEMETRY_EVENT_INDEX,
} from "./analytics-engine";
import { createLogger } from "./log";

const log = createLogger("db-metrics");

// ClickHouse JSON can encode numeric aggregates as strings.
const quantileFields = {
  invocations: analyticsCountSchema,
  durationMsP50: analyticsCountSchema,
  durationMsP95: analyticsCountSchema,
  queryCountP50: analyticsCountSchema,
  queryCountP95: analyticsCountSchema,
  queryActiveWallMsP50: analyticsCountSchema,
  queryActiveWallMsP95: analyticsCountSchema,
  acquireActiveWallMsP50: analyticsCountSchema,
  acquireActiveWallMsP95: analyticsCountSchema,
  clientQueueActiveWallMsP50: analyticsCountSchema,
  clientQueueActiveWallMsP95: analyticsCountSchema,
  errorCount: analyticsCountSchema,
  refusalCount: analyticsCountSchema,
  acquireCountP95: analyticsCountSchema,
  queryMaxDurationMsP95: analyticsCountSchema,
};

const workloadMetricRow = dbMetricsRowSchema
  .omit({ release: true, releaseCount: true, releases: true })
  .extend(quantileFields);

const releaseMetricRow = dbMetricsReleaseRowSchema.extend({
  route: z.string(),
  workload: z.string(),
  latestAt: z.string(),
  ...quantileFields,
});

const bucketMetricRow = dbMetricsBucketSchema.extend({
  bucketStart: analyticsIsoTimestampSchema,
  invocations: analyticsCountSchema,
  durationMsP50: analyticsCountSchema,
  durationMsP95: analyticsCountSchema,
  durationMsP99: analyticsCountSchema,
  queryActiveWallMsP50: analyticsCountSchema,
  queryActiveWallMsP95: analyticsCountSchema,
  queryActiveWallMsP99: analyticsCountSchema,
  errorCount: analyticsCountSchema,
  rateLimitedCount: analyticsCountSchema,
});

const ERROR_COUNT_SELECT = `SUM(IF(blob3 = 'error' OR (double10 >= 500 AND double10 != 503), _sample_interval, 0)) AS errorCount`;

const QUANTILE_SELECT = `
      SUM(_sample_interval) AS invocations,
      quantileExactWeighted(0.50)(double1, _sample_interval) AS durationMsP50,
      quantileExactWeighted(0.95)(double1, _sample_interval) AS durationMsP95,
      quantileExactWeighted(0.50)(double2, _sample_interval) AS queryCountP50,
      quantileExactWeighted(0.95)(double2, _sample_interval) AS queryCountP95,
      quantileExactWeighted(0.50)(double3, _sample_interval) AS queryActiveWallMsP50,
      quantileExactWeighted(0.95)(double3, _sample_interval) AS queryActiveWallMsP95,
      quantileExactWeighted(0.50)(double6, _sample_interval) AS acquireActiveWallMsP50,
      quantileExactWeighted(0.95)(double6, _sample_interval) AS acquireActiveWallMsP95,
      quantileExactWeighted(0.50)(double8, _sample_interval) AS clientQueueActiveWallMsP50,
      quantileExactWeighted(0.95)(double8, _sample_interval) AS clientQueueActiveWallMsP95,
      ${ERROR_COUNT_SELECT},
      SUM(IF(double10 = 429 OR double10 = 503, _sample_interval, 0)) AS refusalCount,
      quantileExactWeighted(0.95)(double5, _sample_interval) AS acquireCountP95,
      quantileExactWeighted(0.95)(double4, _sample_interval) AS queryMaxDurationMsP95`;

const DAY_MS = 24 * 60 * 60_000;

export async function readDbMetrics(now = new Date()) {
  const observedAt = now.toISOString();
  const windowEnd = observedAt;
  const windowStart = new Date(now.getTime() - DAY_MS).toISOString();
  const where = `WHERE index1 = '${TELEMETRY_EVENT_INDEX.dbOp}'
    AND timestamp >= ${sqlDateTimeLiteral(new Date(windowStart))}
    AND timestamp < ${sqlDateTimeLiteral(now)}`;
  const [workloads, releaseRows, buckets] = await Promise.all([
    queryAnalyticsEngineSql(
      `
      SELECT blob1 AS route, blob2 AS workload,
        ${QUANTILE_SELECT}
      FROM ${TELEMETRY_DATASET}
      ${where}
      GROUP BY blob1, blob2
      ORDER BY durationMsP95 DESC, invocations DESC
      LIMIT 100`,
      workloadMetricRow,
    ),
    queryAnalyticsEngineSql(
      `
      SELECT blob1 AS route, blob2 AS workload, blob5 AS release,
        MAX(timestamp) AS latestAt,
        ${QUANTILE_SELECT}
      FROM ${TELEMETRY_DATASET}
      ${where}
      GROUP BY blob1, blob2, blob5
      ORDER BY latestAt DESC, invocations DESC
      LIMIT 250`,
      releaseMetricRow,
    ).catch((error: unknown) => {
      log.warn("DB release metrics query failed", { error });
      return null;
    }),
    queryAnalyticsEngineSql(
      `
      SELECT toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS bucketStart,
        SUM(_sample_interval) AS invocations,
        quantileExactWeighted(0.50)(double1, _sample_interval) AS durationMsP50,
        quantileExactWeighted(0.95)(double1, _sample_interval) AS durationMsP95,
        quantileExactWeighted(0.99)(double1, _sample_interval) AS durationMsP99,
        quantileExactWeighted(0.50)(double3, _sample_interval) AS queryActiveWallMsP50,
        quantileExactWeighted(0.95)(double3, _sample_interval) AS queryActiveWallMsP95,
        quantileExactWeighted(0.99)(double3, _sample_interval) AS queryActiveWallMsP99,
        ${ERROR_COUNT_SELECT},
        SUM(IF(double10 = 429, _sample_interval, 0)) AS rateLimitedCount
      FROM ${TELEMETRY_DATASET}
      ${where}
      GROUP BY bucketStart
      ORDER BY bucketStart
      LIMIT 25`,
      bucketMetricRow,
    ).catch((error: unknown) => {
      log.warn("DB hourly metrics query failed", { error });
      return null;
    }),
  ]);

  if (!workloads) {
    return {
      rows: null,
      buckets,
      releasesAvailable: false,
      observedAt,
      windowStart,
      windowEnd,
    };
  }

  const releasesAvailable = releaseRows !== null;
  const byKey = new Map<
    string,
    Array<z.infer<typeof dbMetricsReleaseRowSchema>>
  >();
  for (const row of releaseRows ?? []) {
    const key = `${row.route}\0${row.workload}`;
    const list = byKey.get(key) ?? [];
    const {
      route: _route,
      workload: _workload,
      latestAt: _latestAt,
      ...rel
    } = row;
    list.push(rel);
    byKey.set(key, list);
  }

  const rows = workloads.map((row) => {
    const releases = byKey.get(`${row.route}\0${row.workload}`) ?? [];
    return {
      ...row,
      release: releases[0]?.release ?? "",
      releaseCount: releases.length,
      releases,
    };
  });
  return {
    rows,
    buckets,
    releasesAvailable,
    observedAt,
    windowStart,
    windowEnd,
  };
}
