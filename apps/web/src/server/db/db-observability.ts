import { AsyncLocalStorage } from "node:async_hooks";

import type { AppSpan } from "../observability/tracing";
import { tokenizeSql, type SqlToken } from "./owned-columns";

export type DatabasePhase =
  | "control"
  | "fx_snap"
  | "retained_classification"
  | "receipts"
  | "daily_questions"
  | "admit_stored_mail"
  | "pending_emails"
  | "unsettled_emails"
  | "shipments"
  | "shipment_deliveries"
  | "shop_orders"
  | "shipment_emails"
  | "photo_proposals"
  | "photo_duplicates"
  | "finance_duplicates"
  | "p2p_reimbursements"
  | "refunds"
  | "browser_evidence";

export type DatabasePhaseOutcome =
  | "ok"
  | "skipped"
  | "waiting"
  | "deferred"
  | "error";

export type DatabasePhaseCounts = Partial<
  Record<
    "candidates" | "changed" | "unchanged" | "skipped" | "pages" | "retries",
    number
  >
>;

export type DatabasePhaseAggregate = {
  scope: "purchase_discovery";
  phase: Exclude<DatabasePhase, "control">;
  outcome: DatabasePhaseOutcome;
  durationMs: number;
  queryCount: number;
  queryActiveWallMs: number;
  queryMaxDurationMs: number;
  queryMaxConcurrency: number;
  acquireCount: number;
  acquireActiveWallMs: number;
  acquireMaxDurationMs: number;
  clientQueueActiveWallMs: number;
  slowestQueryId?: string;
  counts: DatabasePhaseCounts;
  hasCounts: boolean;
};

export type DatabaseJobOutcomeCounts = {
  fieldFillWritten: number;
  fieldFillReview: number;
  fieldFillKept: number;
  fieldFillSkipped: number;
  qualityAttempted: number;
  qualityChanged: number;
};

const SLOW_QUERY_SHAPE_THRESHOLD_MS = 250;
const SQL_VERBS = new Set(
  "SELECT INSERT UPDATE DELETE MERGE WITH BEGIN START COMMIT END ROLLBACK ABORT SAVEPOINT RELEASE SET SHOW LOCK TRUNCATE ANALYZE VACUUM".split(
    " ",
  ),
);
const ADVISORY_LOCK_FNS = new Set([
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_advisory_xact_lock",
  "pg_advisory_xact_lock_shared",
]);

const kw = (token: SqlToken | undefined): string | null =>
  token?.kind === "word" && !token.quoted ? token.value.toLowerCase() : null;

const classifyShapeCategory = (tokens: readonly SqlToken[]): string => {
  let hasTableClause = false;
  let hasClock = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const w = kw(tokens[i]);
    if (!w) continue;
    if (ADVISORY_LOCK_FNS.has(w)) return "lock:advisory";
    if (
      w === "for" &&
      (kw(tokens[i + 1]) === "update" ||
        kw(tokens[i + 1]) === "share" ||
        (kw(tokens[i + 1]) === "key" && kw(tokens[i + 2]) === "share") ||
        (kw(tokens[i + 1]) === "no" &&
          kw(tokens[i + 2]) === "key" &&
          kw(tokens[i + 3]) === "update"))
    )
      return "lock:row";
    if (w === "clock_timestamp") hasClock = true;
    if (w === "from" || w === "into" || w === "update" || w === "delete")
      hasTableClause = true;
  }
  const lead = kw(tokens[0])?.toUpperCase() ?? "";
  if (lead === "SELECT" && hasClock && !hasTableClause) return "clock";
  return SQL_VERBS.has(lead) ? lead : "OTHER";
};

/** Standard 32-bit FNV-1a over UTF-16 code units as 8 lowercase hex digits. */
const fnv1a32 = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

/**
 * Bounded, privacy-safe identity for a SQL template (`<category>#<8-hex>`).
 * Emits only a fixed static category or verb plus an FNV-1a hash of the
 * literal-, comment-, and bind-free template shape — never raw SQL, unknown
 * identifiers, literals, or value-derived hashes.
 */
export function statementShapeId(sql: string): string {
  const tokens = tokenizeSql(typeof sql === "string" ? sql : "", 4_096, 256);
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "other" || token.kind === "param") {
      if (parts.at(-1) === "?") continue;
      if (parts.at(-1) === "," && parts.at(-2) === "?") {
        parts.pop();
        continue;
      }
      parts.push("?");
    } else if (token.kind === "punct") {
      if (token.value === ")" && parts.slice(-6).join("") === "(?),(?") {
        parts.length -= 3;
        continue;
      }
      parts.push(token.value);
    } else {
      const prev = kw(tokens[i - 1]);
      const isSavepoint =
        prev === "savepoint" ||
        (prev === "release" && kw(token) !== "savepoint") ||
        (prev === "to" &&
          kw(token) !== "savepoint" &&
          (kw(tokens[i - 2]) === "rollback" ||
            kw(tokens[i - 3]) === "rollback"));
      if (isSavepoint) {
        if (parts.at(-1) !== "?") parts.push("?");
      } else {
        parts.push(
          token.quoted ? `"${token.value}"` : token.value.toLowerCase(),
        );
      }
    }
  }
  return `${classifyShapeCategory(tokens)}#${fnv1a32(parts.join(" "))}`;
}

export type DatabaseOperationMetrics = {
  /** All started SQL, pool acquisition and client-queue work has settled. */
  isIdle(): boolean;
  queryCount: number;
  /** Statements by explicitly scoped phase; unscoped work is control. */
  queryCountByPhase: Record<string, number>;
  queryDurationSumMs: number;
  queryActiveWallMs: number;
  queryMaxDurationMs: number;
  queryMaxConcurrency: number;
  /**
   * Query busy intervals: queries that started while no other query was in
   * flight. A lower bound on sequential round trips — a dependent query that
   * starts while an unrelated one still runs joins the open interval.
   */
  queryBusyIntervals: number;
  /** Bound parameters across every statement. */
  queryParameterCount: number;
  /** Most bound parameters in one statement; request-sized lists show here. */
  queryMaxParameterCount: number;
  /** Safe category + opaque shape hash for the slowest query (>= 250ms). */
  slowestQueryId?: string;
  /** Typed phase active when `slowestQueryId` started. */
  slowestQueryPhase?: DatabasePhase;
  /** Typed outcome counts recorded on a telemetry-enabled `db_job` collector. */
  jobOutcomes?: DatabaseJobOutcomeCounts;
  /** Per-phase aggregates flushed once per distinct phase when `db_job` finishes. */
  phaseAggregates?: Map<
    Exclude<DatabasePhase, "control">,
    DatabasePhaseAggregate
  >;
  clientQueueCount: number;
  clientQueueDurationSumMs: number;
  clientQueueActiveWallMs: number;
  clientQueueMaxDurationMs: number;
  clientQueueMaxConcurrency: number;
  acquireCount: number;
  acquireDurationSumMs: number;
  acquireActiveWallMs: number;
  acquireMaxDurationMs: number;
  acquireMaxConcurrency: number;
};

type ActivityState = {
  activeCount: number;
  activeStartedAt?: number;
};

type StoredDatabaseOperationMetrics = DatabaseOperationMetrics & {
  requestId?: string;
  jobTelemetry?: boolean;
  startedAt: number;
  acquireStartedCount: number;
  /** Operations the request ran, for `Server-Timing`; request collector only. */
  operations: string[];
  activity: {
    query: ActivityState;
    acquire: ActivityState;
    clientQueue: ActivityState;
  };
};

const databasePhase = new AsyncLocalStorage<DatabasePhase>();

/** Attribute queries started inside `fn` to a typed static phase label. */
export const withDatabasePhase = <T>(phase: DatabasePhase, fn: () => T): T =>
  databasePhase.run(phase, fn);

const operationMetricsStore = new AsyncLocalStorage<
  StoredDatabaseOperationMetrics[]
>();

const emptyMetrics = (): StoredDatabaseOperationMetrics => {
  const activity = {
    query: { activeCount: 0 },
    acquire: { activeCount: 0 },
    clientQueue: { activeCount: 0 },
  };
  return {
    isIdle: () =>
      Object.values(activity).every((state) => state.activeCount === 0),
    startedAt: performance.now(),
    acquireStartedCount: 0,
    operations: [],
    queryCount: 0,
    queryCountByPhase: {},
    queryDurationSumMs: 0,
    queryActiveWallMs: 0,
    queryMaxDurationMs: 0,
    queryMaxConcurrency: 0,
    queryBusyIntervals: 0,
    queryParameterCount: 0,
    queryMaxParameterCount: 0,
    clientQueueCount: 0,
    clientQueueDurationSumMs: 0,
    clientQueueActiveWallMs: 0,
    clientQueueMaxDurationMs: 0,
    clientQueueMaxConcurrency: 0,
    acquireCount: 0,
    acquireDurationSumMs: 0,
    acquireActiveWallMs: 0,
    acquireMaxDurationMs: 0,
    acquireMaxConcurrency: 0,
    activity,
  };
};

/**
 * Collect a request operation's database work without turning an unbounded
 * list of statement spans into its primary dashboard dimension.
 */
export const withDatabaseOperationMetrics = async <T>(
  fn: (metrics: DatabaseOperationMetrics) => Promise<T>,
  requestId?: string,
  options?: { jobTelemetry?: boolean },
): Promise<T> => {
  const metrics = emptyMetrics();
  metrics.requestId =
    requestId ?? operationMetricsStore.getStore()?.at(-1)?.requestId;
  metrics.jobTelemetry = options?.jobTelemetry;
  const collectors = [...(operationMetricsStore.getStore() ?? []), metrics];
  return operationMetricsStore.run(collectors, () => fn(metrics));
};

const activeJobTelemetryCollector = ():
  | StoredDatabaseOperationMetrics
  | undefined => {
  const collectors = operationMetricsStore.getStore();
  if (!collectors) return undefined;
  for (let i = collectors.length - 1; i >= 0; i -= 1) {
    if (collectors[i]?.jobTelemetry) return collectors[i];
  }
  return undefined;
};

/** True when a telemetry-enabled `db_job` collector is active in this async scope. */
export const hasActiveJobTelemetry = (): boolean =>
  activeJobTelemetryCollector() !== undefined;

const JOB_OUTCOME_KEYS = [
  "fieldFillWritten",
  "fieldFillReview",
  "fieldFillKept",
  "fieldFillSkipped",
  "qualityAttempted",
  "qualityChanged",
] as const satisfies readonly (keyof DatabaseJobOutcomeCounts)[];

/** Add typed numeric outcome counts onto the enclosing `db_job` collector. */
export const recordDatabaseJobOutcomes = (
  counts: Partial<DatabaseJobOutcomeCounts>,
): void => {
  const job = activeJobTelemetryCollector();
  if (!job) return;
  let outcomes = job.jobOutcomes;
  for (const key of JOB_OUTCOME_KEYS) {
    const value = counts[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      continue;
    outcomes ??= {
      fieldFillWritten: 0,
      fieldFillReview: 0,
      fieldFillKept: 0,
      fieldFillSkipped: 0,
      qualityAttempted: 0,
      qualityChanged: 0,
    };
    outcomes[key] += Math.round(value);
  }
  if (outcomes) job.jobOutcomes = outcomes;
};

const PHASE_OUTCOME_RANK: Record<DatabasePhaseOutcome, number> = {
  skipped: 0,
  ok: 1,
  deferred: 2,
  waiting: 3,
  error: 4,
};

const PHASE_COUNT_KEYS = [
  "candidates",
  "changed",
  "unchanged",
  "skipped",
  "pages",
  "retries",
] as const satisfies readonly (keyof DatabasePhaseCounts)[];

/** Fold one phase step into the enclosing `db_job`'s per-phase aggregate map. */
export const mergeDatabasePhaseAggregate = (
  scope: "purchase_discovery",
  phase: Exclude<DatabasePhase, "control">,
  step: {
    outcome: DatabasePhaseOutcome;
    durationMs: number;
    metrics: DatabaseOperationMetrics;
    counts: DatabasePhaseCounts;
    hasCounts: boolean;
  },
): void => {
  const job = activeJobTelemetryCollector();
  if (!job) return;
  const map = (job.phaseAggregates ??= new Map<
    Exclude<DatabasePhase, "control">,
    DatabasePhaseAggregate
  >());
  const existing = map.get(phase);
  if (!existing) {
    map.set(phase, {
      scope,
      phase,
      outcome: step.outcome,
      durationMs: step.durationMs,
      queryCount: step.metrics.queryCount,
      queryActiveWallMs: step.metrics.queryActiveWallMs,
      queryMaxDurationMs: step.metrics.queryMaxDurationMs,
      queryMaxConcurrency: step.metrics.queryMaxConcurrency,
      acquireCount: step.metrics.acquireCount,
      acquireActiveWallMs: step.metrics.acquireActiveWallMs,
      acquireMaxDurationMs: step.metrics.acquireMaxDurationMs,
      clientQueueActiveWallMs: step.metrics.clientQueueActiveWallMs,
      slowestQueryId: step.metrics.slowestQueryId,
      counts: { ...step.counts },
      hasCounts: step.hasCounts,
    });
    return;
  }
  if (PHASE_OUTCOME_RANK[step.outcome] > PHASE_OUTCOME_RANK[existing.outcome])
    existing.outcome = step.outcome;
  existing.durationMs += step.durationMs;
  existing.queryCount += step.metrics.queryCount;
  existing.queryActiveWallMs += step.metrics.queryActiveWallMs;
  if (step.metrics.queryMaxDurationMs > existing.queryMaxDurationMs) {
    existing.queryMaxDurationMs = step.metrics.queryMaxDurationMs;
    existing.slowestQueryId = step.metrics.slowestQueryId;
  }
  existing.queryMaxConcurrency = Math.max(
    existing.queryMaxConcurrency,
    step.metrics.queryMaxConcurrency,
  );
  existing.acquireCount += step.metrics.acquireCount;
  existing.acquireActiveWallMs += step.metrics.acquireActiveWallMs;
  existing.acquireMaxDurationMs = Math.max(
    existing.acquireMaxDurationMs,
    step.metrics.acquireMaxDurationMs,
  );
  existing.clientQueueActiveWallMs += step.metrics.clientQueueActiveWallMs;
  if (step.hasCounts) {
    existing.hasCounts = true;
    for (const key of PHASE_COUNT_KEYS) {
      const value = step.counts[key];
      if (value !== undefined)
        existing.counts[key] = (existing.counts[key] ?? 0) + value;
    }
  }
};

type ActivityKind = "query" | "acquire" | "clientQueue";
type FinishActivity = (endedAt?: number) => void;

const beginDatabaseActivity = (
  kind: ActivityKind,
  startedAt: number,
  onDuration?: (metrics: StoredDatabaseOperationMetrics, ms: number) => void,
): FinishActivity => {
  const collectors = operationMetricsStore.getStore();
  if (!collectors?.length) return () => undefined;

  for (const metrics of collectors) {
    const activity = metrics.activity[kind];
    activity.activeCount += 1;
    if (activity.activeCount === 1) {
      activity.activeStartedAt = startedAt;
      if (kind === "query") metrics.queryBusyIntervals += 1;
    }

    const maxConcurrency = `${kind}MaxConcurrency` as const;
    metrics[maxConcurrency] = Math.max(
      metrics[maxConcurrency],
      activity.activeCount,
    );
  }

  let finished = false;
  return (endedAt = performance.now()) => {
    if (finished) return;
    finished = true;

    const durationMs = Math.max(0, endedAt - startedAt);
    for (const metrics of collectors) {
      onDuration?.(metrics, durationMs);
      const activity = metrics.activity[kind];
      const count = `${kind}Count` as const;
      const durationSum = `${kind}DurationSumMs` as const;
      const maxDuration = `${kind}MaxDurationMs` as const;
      metrics[count] += 1;
      metrics[durationSum] += durationMs;
      metrics[maxDuration] = Math.max(metrics[maxDuration], durationMs);

      activity.activeCount -= 1;
      if (activity.activeCount !== 0) continue;

      const activeStartedAt = activity.activeStartedAt ?? startedAt;
      const activeWallMs = Math.max(0, endedAt - activeStartedAt);
      activity.activeStartedAt = undefined;
      const activeWall = `${kind}ActiveWallMs` as const;
      metrics[activeWall] += activeWallMs;
    }
  };
};

/**
 * Start one query interval. Template shape hashing runs at most once only when
 * a query >= 250ms sets a new slowest duration on an active collector.
 */
export const beginDatabaseQuery = (
  startedAt = performance.now(),
  parameterCount = 0,
  statement?: string,
): FinishActivity => {
  const collectors = operationMetricsStore.getStore();
  if (!collectors?.length) return () => undefined;

  const phase = databasePhase.getStore() ?? "control";
  for (const metrics of collectors) {
    metrics.queryCountByPhase[phase] =
      (metrics.queryCountByPhase[phase] ?? 0) + 1;
    metrics.queryParameterCount += parameterCount;
    metrics.queryMaxParameterCount = Math.max(
      metrics.queryMaxParameterCount,
      parameterCount,
    );
  }

  let pendingSql: string | undefined = statement;
  let shapeId: string | undefined;
  const finish = beginDatabaseActivity("query", startedAt, (metrics, ms) => {
    if (ms <= metrics.queryMaxDurationMs) return;
    if (pendingSql !== undefined && ms >= SLOW_QUERY_SHAPE_THRESHOLD_MS) {
      try {
        shapeId ??= statementShapeId(pendingSql);
        metrics.slowestQueryId = shapeId;
        metrics.slowestQueryPhase = phase;
        return;
      } catch {
        // SILENT: Telemetry shape hashing must never fail database work.
      }
    }
    metrics.slowestQueryId = undefined;
    metrics.slowestQueryPhase = undefined;
  });
  return (endedAt) => {
    try {
      finish(endedAt);
    } finally {
      pendingSql = undefined;
    }
  };
};

/** Start one pool-acquisition interval. The returned callback closes it. */
export const beginDatabaseAcquire = (
  startedAt = performance.now(),
): FinishActivity => beginDatabaseActivity("acquire", startedAt);

/** Client-side serialization is distinct from pool acquire and SQL execution. */
export const beginDatabaseClientQueue = (
  startedAt = performance.now(),
): FinishActivity => beginDatabaseActivity("clientQueue", startedAt);

export const databaseMetricAttributes = (
  metrics: DatabaseOperationMetrics,
) => ({
  "db.query.count": metrics.queryCount,
  "db.query.duration_sum_ms": Math.round(metrics.queryDurationSumMs),
  "db.query.active_wall_ms": Math.round(metrics.queryActiveWallMs),
  "db.query.max_duration_ms": Math.round(metrics.queryMaxDurationMs),
  "db.query.max_concurrency": metrics.queryMaxConcurrency,
  "db.query.busy_intervals": metrics.queryBusyIntervals,
  "db.query.parameter_count_sum": metrics.queryParameterCount,
  "db.query.max_parameter_count": metrics.queryMaxParameterCount,
  "db.client_queue.count": metrics.clientQueueCount,
  "db.client_queue.duration_sum_ms": Math.round(
    metrics.clientQueueDurationSumMs,
  ),
  "db.client_queue.active_wall_ms": Math.round(metrics.clientQueueActiveWallMs),
  "db.client_queue.max_duration_ms": Math.round(
    metrics.clientQueueMaxDurationMs,
  ),
  "db.client_queue.max_concurrency": metrics.clientQueueMaxConcurrency,
  "db.acquire.count": metrics.acquireCount,
  "db.acquire.duration_sum_ms": Math.round(metrics.acquireDurationSumMs),
  "db.acquire.active_wall_ms": Math.round(metrics.acquireActiveWallMs),
  "db.acquire.max_duration_ms": Math.round(metrics.acquireMaxDurationMs),
  "db.acquire.max_concurrency": metrics.acquireMaxConcurrency,
  ...(metrics.slowestQueryId
    ? {
        "db.query.slowest.id": metrics.slowestQueryId,
        "db.query.slowest.phase": metrics.slowestQueryPhase ?? "control",
      }
    : {}),
});

/** Collect actual activity, not nested summaries, across the request boundary. */
export const withDatabaseRequestMetrics = <T>(
  span: Pick<AppSpan, "setAttributes">,
  run: () => Promise<T>,
  onFinish?: (metrics: DatabaseOperationMetrics) => void,
): Promise<T> =>
  withDatabaseOperationMetrics(async (metrics) => {
    try {
      return await run();
    } finally {
      span.setAttributes(databaseMetricAttributes(metrics));
      onFinish?.(metrics);
    }
  });

/** Name an operation this request ran, so `Server-Timing` can say which. */
export const noteRequestOperation = (
  operation: string,
  entity?: string,
): void => {
  operationMetricsStore
    .getStore()?.[0]
    ?.operations.push(entity ? `${operation}:${entity}` : operation);
};

/**
 * The live list of operations this request has run. A streamed batch keeps
 * appending after the handler returns, so read it when the body completes.
 */
export const requestOperations = (): readonly string[] =>
  operationMetricsStore.getStore()?.[0]?.operations ?? [];

/**
 * What this request has spent so far. Code that ran before the first
 * connection counts as connecting, because a Worker's clock stands still
 * until there is I/O; the platform's `cpuTimeMs` says how much that can be.
 */
export const requestTimings = () => {
  const request = operationMetricsStore.getStore()?.[0];
  return (
    request && {
      elapsedMs: Math.round(performance.now() - request.startedAt),
      connectMs: Math.round(request.acquireActiveWallMs),
      queryMs: Math.round(request.queryActiveWallMs),
      queries: request.queryCount,
    }
  );
};

/** Request order stays shared across binding pools and nested collectors. */
export const nextDatabaseAcquireOrdinal = (): number | undefined => {
  const request = operationMetricsStore.getStore()?.[0];
  return request ? ++request.acquireStartedCount : undefined;
};

/**
 * `Server-Timing` value for the request collector, so a browser can read the
 * DB split without trace access. Workers clocks only advance across I/O, so
 * these durations exclude synchronous CPU (render, parse); `handler` is the
 * same clock and must not be read as total server time.
 */
export const serverTimingHeader = (
  handlerMs: number,
  invocationOrdinal: number,
): string => {
  const metrics = operationMetricsStore.getStore()?.[0];
  const entries = [`handler;dur=${Math.round(handlerMs)}`];
  if (metrics) {
    entries.push(
      `db-acquire;dur=${Math.round(metrics.acquireActiveWallMs)};desc="n=${metrics.acquireCount} max=${Math.round(metrics.acquireMaxDurationMs)} conc=${metrics.acquireMaxConcurrency}"`,
      `db-query;dur=${Math.round(metrics.queryActiveWallMs)};desc="n=${metrics.queryCount} max=${Math.round(metrics.queryMaxDurationMs)} conc=${metrics.queryMaxConcurrency}"`,
      `db-queue;dur=${Math.round(metrics.clientQueueActiveWallMs)}`,
    );
  }
  if (metrics?.operations.length)
    entries.push(`op;desc="${metrics.operations.join(" ")}"`);
  entries.push(`invocation;desc="${invocationOrdinal}"`);
  return entries.join(", ");
};
