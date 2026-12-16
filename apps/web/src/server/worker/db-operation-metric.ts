import { getSourceRelease, getTelemetryDataset } from "~/server/cf-env";
import {
  withDatabaseOperationMetrics,
  type DatabaseOperationMetrics,
} from "~/server/db/db-observability";
import type {
  AnalyticsEngineWriter,
  DbOpMetricInput,
} from "~/server/observability/analytics-engine";
import { createLogger } from "~/server/observability/log";

const log = createLogger("analytics-engine");

const finiteNonNegative = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/**
 * Synchronously write one `db_op` Analytics Engine summary point without
 * pulling the full telemetry schema module into the Worker entry closure.
 */
export function recordWorkerDbOperationMetric(
  input: DbOpMetricInput,
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
): void {
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: ["db_op"],
      blobs: [
        input.route.slice(0, 256),
        input.workload.slice(0, 64),
        input.status.slice(0, 32),
        (input.operations ?? "").slice(0, 256),
        input.release.slice(0, 64),
        ...(input.routine ? ["routine"] : []),
      ],
      doubles: [
        finiteNonNegative(Math.round(input.durationMs)),
        finiteNonNegative(input.metrics.queryCount),
        finiteNonNegative(Math.round(input.metrics.queryActiveWallMs)),
        finiteNonNegative(Math.round(input.metrics.queryMaxDurationMs)),
        finiteNonNegative(input.metrics.acquireCount),
        finiteNonNegative(Math.round(input.metrics.acquireActiveWallMs)),
        finiteNonNegative(Math.round(input.metrics.acquireMaxDurationMs)),
        finiteNonNegative(Math.round(input.metrics.clientQueueActiveWallMs)),
        finiteNonNegative(input.metrics.queryMaxConcurrency),
        finiteNonNegative(input.statusCode),
      ],
    });
  } catch (error) {
    log.error("failed to write db_op data point", {
      route: input.route,
      error,
    });
  }
}

/**
 * Run one invocation's database work and write its `db_op` Analytics Engine
 * summary point. Skips the point when the work touched no database and
 * succeeded, so pre-database rejections stay out of the dataset.
 */
export async function withInvocationDbOperationMetric<T>(
  env: Env,
  labels: { route: string; workload: string; routine?: boolean },
  work: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  return withDatabaseOperationMetrics(
    async (metrics: DatabaseOperationMetrics) => {
      let status: "ok" | "error" = "ok";
      try {
        return await work();
      } catch (error) {
        status = "error";
        throw error;
      } finally {
        if (
          metrics.queryCount > 0 ||
          metrics.acquireCount > 0 ||
          status === "error"
        ) {
          recordWorkerDbOperationMetric(
            {
              ...labels,
              status,
              release: getSourceRelease(env).commit,
              durationMs: Math.max(
                0,
                Math.round(performance.now() - startedAt),
              ),
              metrics,
            },
            env.TELEMETRY,
          );
        }
      }
    },
  );
}
