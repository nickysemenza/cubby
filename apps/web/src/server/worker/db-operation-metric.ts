import { getSourceRelease, getTelemetryDataset } from "~/server/cf-env";
import {
  withDatabaseOperationMetrics,
  withDatabasePhase,
  type DatabaseOperationMetrics,
  type DatabasePhase,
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

const dbMetricDoubles = (
  durationMs: number,
  metrics: DbOpMetricInput["metrics"],
) => [
  finiteNonNegative(Math.round(durationMs)),
  finiteNonNegative(metrics.queryCount),
  finiteNonNegative(Math.round(metrics.queryActiveWallMs)),
  finiteNonNegative(Math.round(metrics.queryMaxDurationMs)),
  finiteNonNegative(metrics.acquireCount),
  finiteNonNegative(Math.round(metrics.acquireActiveWallMs)),
  finiteNonNegative(Math.round(metrics.acquireMaxDurationMs)),
  finiteNonNegative(Math.round(metrics.clientQueueActiveWallMs)),
  finiteNonNegative(metrics.queryMaxConcurrency),
];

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
  const blobs = [
    input.route.slice(0, 256),
    input.workload.slice(0, 64),
    input.status.slice(0, 32),
    (input.operations ?? "").slice(0, 256),
    input.release.slice(0, 64),
  ];
  if (input.metrics.slowestQueryId) {
    blobs.push(
      input.routine ? "routine" : "",
      input.metrics.slowestQueryId.slice(0, 64),
      input.metrics.slowestQueryPhase ?? "control",
    );
  } else if (input.routine) {
    blobs.push("routine");
  }
  try {
    dataset.writeDataPoint({
      indexes: [index],
      blobs,
      doubles: [
        ...dbMetricDoubles(input.durationMs, input.metrics),
        finiteNonNegative(input.statusCode),
      ],
    });
  } catch (error) {
    log.error(`failed to write ${index} data point`, {
      route: input.route,
      errorName: error instanceof Error ? error.name : "UnknownError",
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

type DatabasePhaseOutcome = "ok" | "skipped" | "waiting" | "deferred" | "error";
type DatabasePhaseCounts = Partial<
  Record<
    "candidates" | "changed" | "unchanged" | "skipped" | "pages" | "retries",
    number
  >
>;
type DatabasePhaseReport = {
  outcome?: DatabasePhaseOutcome;
  counts?: DatabasePhaseCounts;
};
const COUNT_KEYS = [
  "candidates",
  "changed",
  "unchanged",
  "skipped",
  "pages",
  "retries",
] as const;

/**
 * Measure one typed discovery phase inside the existing database metrics stack.
 * Writes an isolated `db_phase` point while rolling queries, waits, and slowest
 * SQL shape up to enclosing `db_job` and `db_op` points.
 */
export async function observeDatabasePhase<T>(
  scope: "purchase_discovery",
  phase: Exclude<DatabasePhase, "control">,
  work: (report: (update: DatabasePhaseReport) => void) => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  return withDatabasePhase(phase, () =>
    withDatabaseOperationMetrics(async (metrics) => {
      let outcome: DatabasePhaseOutcome = "ok";
      let hasCounts = false;
      const counts: DatabasePhaseCounts = {};
      const report = (update: DatabasePhaseReport): void => {
        if (update.outcome) outcome = update.outcome;
        if (!update.counts) return;
        for (const key of COUNT_KEYS) {
          const value = update.counts[key];
          if (
            typeof value === "number" &&
            Number.isFinite(value) &&
            value >= 0
          ) {
            counts[key] = (counts[key] ?? 0) + Math.round(value);
            hasCounts = true;
          }
        }
      };

      try {
        return await work(report);
      } catch (error) {
        outcome = "error";
        throw error;
      } finally {
        const dataset = getTelemetryDataset();
        if (
          dataset &&
          (metrics.queryCount > 0 ||
            metrics.acquireCount > 0 ||
            outcome !== "ok" ||
            hasCounts)
        ) {
          try {
            dataset.writeDataPoint({
              indexes: ["db_phase"],
              blobs: [
                scope,
                phase,
                outcome,
                (metrics.slowestQueryId ?? "").slice(0, 64),
                getSourceRelease().commit.slice(0, 64),
              ],
              doubles: [
                ...dbMetricDoubles(performance.now() - startedAt, metrics),
                ...COUNT_KEYS.map((key) => finiteNonNegative(counts[key])),
              ],
            });
          } catch (error) {
            log.error("failed to write db_phase data point", {
              scope,
              phase,
              errorName: error instanceof Error ? error.name : "UnknownError",
            });
          }
        }
      }
    }),
  );
}
