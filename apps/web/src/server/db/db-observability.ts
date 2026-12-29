import { AsyncLocalStorage } from "node:async_hooks";

import type { AppSpan } from "../observability/tracing";
import { tokenizeSql } from "./owned-columns";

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
const DML_VERBS = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "WITH",
]);
const SQL_VERBS = new Set([
  ...DML_VERBS,
  ..."BEGIN START COMMIT END ROLLBACK ABORT SAVEPOINT RELEASE SET SHOW LOCK TRUNCATE ANALYZE VACUUM".split(
    " ",
  ),
]);
const SHAPE_KEYWORDS = new Set(
  (
    "select insert update delete merge with recursive into values from where and or not is in as " +
    "on conflict do set returning join inner left right full outer cross using group by having " +
    "order asc desc limit offset union all distinct exists between case when then else end " +
    "for no key share of nowait skip locked default"
  ).split(" "),
);
const ADVISORY_LOCK_FNS = new Set([
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_advisory_xact_lock",
  "pg_advisory_xact_lock_shared",
]);

type SqlToken = ReturnType<typeof tokenizeSql>["tokens"][number];

const keyword = (token: SqlToken | undefined) =>
  token?.kind === "word" && !token.quoted ? token.value.toLowerCase() : "";

const atPunct = (token: SqlToken | undefined, value: string) =>
  token?.kind === "punct" && token.value === value;

/** Recognize the lock/clock probes this app issues by their SELECT expression. */
function shapeCategory(tokens: readonly SqlToken[], verb: string): string {
  for (let i = 0; i < tokens.length; i++) {
    const word = keyword(tokens[i]);
    if (word === "select") {
      let call = i + 1;
      while (atPunct(tokens[call], "(")) call++;
      if (
        keyword(tokens[call]) === "pg_catalog" &&
        atPunct(tokens[call + 1], ".")
      )
        call += 2;
      if (atPunct(tokens[call + 1], "(")) {
        const name = keyword(tokens[call]);
        if (ADVISORY_LOCK_FNS.has(name)) return "lock:advisory";
        if (
          i === 0 &&
          name === "clock_timestamp" &&
          !tokens.some((token) => keyword(token) === "from")
        )
          return "clock";
      }
    }
    if (word === "for") {
      const next = keyword(tokens[i + 1]);
      if (
        next === "update" ||
        next === "share" ||
        (next === "key" && keyword(tokens[i + 2]) === "share") ||
        (next === "no" &&
          keyword(tokens[i + 2]) === "key" &&
          keyword(tokens[i + 3]) === "update")
      )
        return "lock:row";
    }
  }
  return verb;
}

/** FNV-1a, used only to group coarse statement shapes. */
const fnv1a32 = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

/** Group complete DML shapes without retaining identifier or literal spelling. */
export function statementShapeId(sql: string): string {
  const input = sql.slice(0, 4_096);
  const { tokens, complete } = tokenizeSql(input, 256);
  const lead = keyword(tokens[0]).toUpperCase();
  const verb = SQL_VERBS.has(lead) ? lead : "OTHER";
  if (!complete || input.length < sql.length || !DML_VERBS.has(verb))
    return verb;
  if (atPunct(tokens.at(-1), ";")) tokens.pop();
  if (tokens.some((token) => atPunct(token, ";"))) return verb;

  const shape = tokens
    .map((token) => {
      if (token.kind === "other") return "?";
      if (token.kind === "punct") return token.value;
      const word = keyword(token);
      if (word === "true" || word === "false" || word === "null") return "?";
      return SHAPE_KEYWORDS.has(word) ? word : "id";
    })
    .join(" ")
    .replace(/[+-] \?/gu, "?")
    .replace(/\( \?(?: , \?)* \)/gu, "( ? )")
    .replace(/\( \? \)(?: , \( \? \))+/gu, "( ? )");
  return `${shapeCategory(tokens, verb)}#${fnv1a32(shape)}`;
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
  const parents = operationMetricsStore.getStore();
  metrics.requestId = requestId ?? parents?.at(-1)?.requestId;
  metrics.jobTelemetry = options?.jobTelemetry;
  const collectors = parents ? [...parents, metrics] : [metrics];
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

export const PHASE_COUNT_KEYS = [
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
  },
): void => {
  const job = activeJobTelemetryCollector();
  if (!job) return;
  const map = (job.phaseAggregates ??= new Map<
    DatabasePhaseAggregate["phase"],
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
      counts: step.counts,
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
  for (const key of PHASE_COUNT_KEYS) {
    const value = step.counts[key];
    if (value !== undefined)
      existing.counts[key] = (existing.counts[key] ?? 0) + value;
  }
};

type ActivityKind = "query" | "acquire" | "clientQueue";
type FinishActivity = (endedAt?: number) => void;
const finishNoActivity: FinishActivity = () => undefined;

const beginDatabaseActivity = (
  kind: ActivityKind,
  startedAt: number,
  collectors = operationMetricsStore.getStore(),
  onNewSlowest?: (metrics: StoredDatabaseOperationMetrics) => void,
): FinishActivity => {
  if (!collectors) return finishNoActivity;
  const count = `${kind}Count` as const;
  const durationSum = `${kind}DurationSumMs` as const;
  const maxDuration = `${kind}MaxDurationMs` as const;
  const maxConcurrency = `${kind}MaxConcurrency` as const;
  const activeWall = `${kind}ActiveWallMs` as const;

  for (const metrics of collectors) {
    const activity = metrics.activity[kind];
    activity.activeCount += 1;
    if (activity.activeCount === 1) {
      activity.activeStartedAt = startedAt;
      if (kind === "query") metrics.queryBusyIntervals += 1;
    }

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
      const activity = metrics.activity[kind];
      metrics[count] += 1;
      metrics[durationSum] += durationMs;
      if (durationMs > metrics[maxDuration]) {
        metrics[maxDuration] = durationMs;
        if (durationMs >= SLOW_QUERY_SHAPE_THRESHOLD_MS)
          onNewSlowest?.(metrics);
      }

      activity.activeCount -= 1;
      if (activity.activeCount !== 0) continue;

      const activeStartedAt = activity.activeStartedAt ?? startedAt;
      const activeWallMs = Math.max(0, endedAt - activeStartedAt);
      activity.activeStartedAt = undefined;
      metrics[activeWall] += activeWallMs;
    }
  };
};

/**
 * Start one query interval. Template shape hashing runs at most once only when
 * a query >= 250ms sets a new slowest duration on an active collector.
 */
export const beginDatabaseQuery = (
  startedAt?: number,
  parameterCount = 0,
  statement?: string,
): FinishActivity => {
  const collectors = operationMetricsStore.getStore();
  if (!collectors) return finishNoActivity;

  startedAt ??= performance.now();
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

  let shapeId: string | null | undefined;
  return beginDatabaseActivity("query", startedAt, collectors, (metrics) => {
    if (shapeId === undefined) {
      try {
        shapeId = statement === undefined ? null : statementShapeId(statement);
      } catch {
        // SILENT: Shape attribution cannot fail a query.
        shapeId = null;
      }
      statement = undefined;
    }
    metrics.slowestQueryId = shapeId ?? undefined;
    metrics.slowestQueryPhase = shapeId ? phase : undefined;
  });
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
