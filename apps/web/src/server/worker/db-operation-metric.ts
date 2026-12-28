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

/** `db_op` covers a whole invocation; `db_job` covers one queue job inside it. */
type DbMetricIndex = "db_op" | "db_job";

/**
 * Synchronously write one Analytics Engine summary point without pulling the
 * full telemetry schema module into the Worker entry closure.
 */
export function recordWorkerDbOperationMetric(
  input: DbOpMetricInput,
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
  index: DbMetricIndex = "db_op",
): void {
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: [index],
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
    log.error(`failed to write ${index} data point`, {
      route: input.route,
      error,
    });
  }
}

/**
 * Run one invocation's or queue job's database work and write its Analytics
 * Engine summary point. Skips the point when the work touched no database and
 * succeeded, so pre-database rejections stay out of the dataset.
 */
export async function withInvocationDbOperationMetric<T>(
  env: Env,
  labels: { route: string; workload: string; routine?: boolean },
  work: () => Promise<T>,
  index: DbMetricIndex = "db_op",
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
            index,
          );
        }
      }
    },
  );
}
