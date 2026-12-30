import { getSourceRelease, getTelemetryDataset } from "~/server/cf-env";
import {
  hasActiveJobTelemetry,
  mergeDatabasePhaseAggregate,
  PHASE_COUNT_KEYS,
  withDatabaseOperationMetrics,
  withDatabasePhase,
  type DatabasePhase,
  type DatabasePhaseAggregate,
  type DatabasePhaseCounts,
  type DatabasePhaseOutcome,
} from "~/server/db/db-observability";
import type {
  AnalyticsEngineWriter,
  DbOpMetricInput,
} from "~/server/observability/analytics-engine";
import { createLogger } from "~/server/observability/log";
import { resolveWorkerName } from "~/server/worker/worker-name";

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

const writePhaseAggregate = (
  aggregate: DatabasePhaseAggregate,
  release: string,
  dataset: AnalyticsEngineWriter,
): void => {
  try {
    dataset.writeDataPoint({
      indexes: ["db_phase"],
      blobs: [
        aggregate.scope,
        aggregate.phase,
        aggregate.outcome,
        (aggregate.slowestQueryId ?? "").slice(0, 64),
        release.slice(0, 64),
      ],
      doubles: [
        ...dbMetricDoubles(aggregate.durationMs, aggregate),
        ...PHASE_COUNT_KEYS.map((key) =>
          finiteNonNegative(aggregate.counts[key]),
        ),
      ],
    });
  } catch {
    // SILENT: Analytics failures must not affect the job or log writer payloads.
    log.error("failed to write db_phase data point", {
      phase: aggregate.phase,
    });
  }
};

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
  if (input.worker) {
    blobs.push(
      input.routine ? "routine" : "",
      input.metrics.slowestQueryId?.slice(0, 64) ?? "",
      input.metrics.slowestQueryId
        ? (input.metrics.slowestQueryPhase ?? "control")
        : "",
      input.worker.slice(0, 64),
    );
  } else if (input.metrics.slowestQueryId) {
    blobs.push(
      input.routine ? "routine" : "",
      input.metrics.slowestQueryId.slice(0, 64),
      input.metrics.slowestQueryPhase ?? "control",
    );
  } else if (input.routine) {
    blobs.push("routine");
  }
  const outcomes = index === "db_job" ? input.metrics.jobOutcomes : undefined;
  const doubles = [
    ...dbMetricDoubles(input.durationMs, input.metrics),
    finiteNonNegative(input.statusCode),
    ...(outcomes
      ? [
          finiteNonNegative(outcomes.fieldFillWritten),
          finiteNonNegative(outcomes.fieldFillReview),
          finiteNonNegative(outcomes.fieldFillKept),
          finiteNonNegative(outcomes.fieldFillSkipped),
          finiteNonNegative(outcomes.qualityAttempted),
          finiteNonNegative(outcomes.qualityChanged),
        ]
      : []),
  ];
  try {
    dataset.writeDataPoint({
      indexes: [index],
      blobs,
      doubles,
    });
  } catch {
    // SILENT: Analytics failures must not affect the job or log writer payloads.
    log.error(`failed to write ${index} data point`, { route: input.route });
  }
}

/**
 * Run one invocation's or queue job's database work and write its Analytics
 * Engine summary point. For `db_job`, also flushes at most one aggregated
 * `db_phase` point per distinct phase visited during the job.
 */
export async function withInvocationDbOperationMetric<T>(
  env: Env,
  labels: { route: string; workload: string; routine?: boolean },
  work: () => Promise<T>,
  index: DbMetricIndex = "db_op",
): Promise<T> {
  const dataset = env.TELEMETRY;
  if (!dataset) return work();

  const startedAt = performance.now();
  return withDatabaseOperationMetrics(
    async (metrics) => {
      let status: "ok" | "error" = "ok";
      try {
        return await work();
      } catch (error) {
        status = "error";
        throw error;
      } finally {
        if (
          metrics.queryCount ||
          metrics.acquireCount ||
          metrics.jobOutcomes ||
          metrics.phaseAggregates ||
          status === "error"
        ) {
          const release = getSourceRelease(env).commit;
          recordWorkerDbOperationMetric(
            {
              ...labels,
              status,
              release,
              worker: resolveWorkerName(env),
              durationMs: performance.now() - startedAt,
              metrics,
            },
            dataset,
            index,
          );
          for (const aggregate of metrics.phaseAggregates?.values() ?? [])
            writePhaseAggregate(aggregate, release, dataset);
        }
      }
    },
    undefined,
    { jobTelemetry: index === "db_job" },
  );
}

type DatabasePhaseReport = {
  outcome?: DatabasePhaseOutcome;
  counts?: DatabasePhaseCounts;
};

const noopReport = () => undefined;

/**
 * Measure one typed discovery phase inside the enclosing `db_job` collector.
 * Aggregates steps per distinct phase on the job collector so multi-page sweeps
 * emit at most one `db_phase` point per phase when the job completes. Skips
 * extra work when no telemetry dataset is active.
 */
export async function observeDatabasePhase<T>(
  scope: "purchase_discovery",
  phase: Exclude<DatabasePhase, "control">,
  work: (report: (update: DatabasePhaseReport) => void) => Promise<T>,
): Promise<T> {
  if (!hasActiveJobTelemetry()) return work(noopReport);
  const startedAt = performance.now();
  return withDatabasePhase(phase, () =>
    withDatabaseOperationMetrics(async (metrics) => {
      let outcome: DatabasePhaseOutcome = "ok";
      let counts: DatabasePhaseCounts | undefined;
      const report = (update: DatabasePhaseReport): void => {
        if (update.outcome) outcome = update.outcome;
        if (!update.counts) return;
        for (const key of PHASE_COUNT_KEYS) {
          const value = update.counts[key];
          if (
            typeof value === "number" &&
            Number.isFinite(value) &&
            value >= 0
          ) {
            counts ??= {};
            counts[key] = (counts[key] ?? 0) + Math.round(value);
          }
        }
      };

      try {
        return await work(report);
      } catch (error) {
        outcome = "error";
        throw error;
      } finally {
        if (
          metrics.queryCount > 0 ||
          metrics.acquireCount > 0 ||
          metrics.clientQueueCount > 0 ||
          outcome !== "ok" ||
          counts
        ) {
          mergeDatabasePhaseAggregate(scope, phase, {
            outcome,
            durationMs: Math.max(0, performance.now() - startedAt),
            metrics,
            counts: counts ?? {},
          });
        }
      }
    }),
  );
}
