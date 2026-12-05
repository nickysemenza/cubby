import { executionMetrics } from "@cubby/schemas/ai";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_START,
  QUIET_HOURS_END,
} from "@cubby/shared/client-constants";
import { z } from "zod";

import { getTelemetryDataset } from "~/server/cf-env";

import {
  analyticsCountSchema as count,
  parseAnalyticsTimestamp,
  queryAnalyticsEngineSql,
  sqlDateTimeLiteral,
  TELEMETRY_DATASET,
  TELEMETRY_EVENT_INDEX,
} from "./analytics-engine";

const lastDay = (event: keyof typeof TELEMETRY_EVENT_INDEX) =>
  `FROM ${TELEMETRY_DATASET} WHERE index1='${TELEMETRY_EVENT_INDEX[event]}' AND timestamp>=NOW()-INTERVAL '1' DAY`;
const pacificHour = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  hourCycle: "h23",
  timeZone: HOUSEHOLD_TIMEZONE,
});

export async function readExecutionMetrics(now = new Date()) {
  const empty = {
    passes: [],
    wakes: [],
    asks: [],
    neonTimeline: [],
    laneContention: [],
  };
  if (!getTelemetryDataset()) return empty;
  const startMs =
    Math.floor(now.getTime() / 3_600_000) * 3_600_000 - 23 * 3_600_000;
  const [passes, wakes, asks, lanes, hours, quietNoProgressHours] =
    await Promise.all([
      queryAnalyticsEngineSql(
        `SELECT blob1 AS name,SUM(_sample_interval) AS pages,
      quantileExactWeighted(0.5)(double1,_sample_interval) AS durationMsP50,
      quantileExactWeighted(0.95)(double1,_sample_interval) AS durationMsP95,
      SUM(IF(blob2='error',_sample_interval,0)) AS errors,
      SUM(IF(blob4='quiet' AND (double2>0 OR blob2='waiting'),_sample_interval,0)) AS quietNoProgressClaims ${lastDay("passPage")} GROUP BY name ORDER BY pages DESC`,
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
          hour: z.string(),
          wakeCount: count,
          maxAcquireMs: count,
          routine: count,
        }),
      ),
      queryAnalyticsEngineSql(
        `SELECT toStartOfInterval(timestamp,INTERVAL '1' HOUR) AS hour,
      SUM(IF(blob4='quiet' AND (double2>0 OR blob2='waiting'),_sample_interval,0)) AS quietNoProgressClaims ${lastDay("passPage")} AND timestamp>=${sqlDateTimeLiteral(new Date(startMs))} GROUP BY hour ORDER BY hour`,
        z.object({
          hour: z.string(),
          quietNoProgressClaims: count,
        }),
      ),
    ]);
  const observed = new Map(
    hours?.map((row) => [parseAnalyticsTimestamp(row.hour).getTime(), row]),
  );
  const quietNoProgress = new Map(
    quietNoProgressHours?.map((row) => [
      parseAnalyticsTimestamp(row.hour).getTime(),
      row.quietNoProgressClaims,
    ]),
  );
  const hasTimeline = Boolean(hours?.length || quietNoProgressHours?.length);
  const neonTimeline = hasTimeline
    ? Array.from({ length: 24 }, (_, offset) => {
        const at = new Date(startMs + offset * 3_600_000);
        const row = observed.get(at.getTime());
        const hour = Number(pacificHour.format(at));
        const isQuiet = hour >= QUIET_HOURS_START || hour < QUIET_HOURS_END;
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
  };
}
