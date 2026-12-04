import { dbMetricsRowSchema } from "@cubby/schemas/ai";

import {
  analyticsCountSchema,
  queryAnalyticsEngineSql,
  TELEMETRY_DATASET,
  TELEMETRY_EVENT_INDEX,
} from "./analytics-engine";

// ClickHouse JSON can encode numeric aggregates as strings.
const metricRow = dbMetricsRowSchema.extend({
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
});

export async function readDbMetrics() {
  const rows = await queryAnalyticsEngineSql(
    `
    SELECT blob1 AS route, blob2 AS workload, blob5 AS release,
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
      quantileExactWeighted(0.95)(double8, _sample_interval) AS clientQueueActiveWallMsP95
    FROM ${TELEMETRY_DATASET}
    WHERE index1 = '${TELEMETRY_EVENT_INDEX.dbOp}' AND timestamp >= NOW() - INTERVAL '1' DAY
    GROUP BY blob1, blob2, blob5
    ORDER BY durationMsP95 DESC, invocations DESC
    LIMIT 100`,
    metricRow,
  );
  return { rows };
}
