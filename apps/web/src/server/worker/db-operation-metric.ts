import { getSourceRelease } from "~/server/cf-env";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { recordDbOperationMetric } from "~/server/observability/analytics-engine";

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
  return withDatabaseOperationMetrics(async (metrics) => {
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
        recordDbOperationMetric(
          {
            ...labels,
            status,
            release: getSourceRelease(env).commit,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            metrics,
          },
          env.TELEMETRY,
        );
      }
    }
  });
}
