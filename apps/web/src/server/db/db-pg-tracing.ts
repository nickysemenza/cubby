import pg from "pg";

import { getBackgroundQueue } from "~/server/cf-env";
import { databaseStatementForTrace } from "~/server/db/db-query-telemetry";
import { interactiveStatementTimeoutMs } from "~/server/db/interactive-read-budget";
import { createAppError } from "~/server/errors/app-error";
import {
  findPgError,
  isStatementTimeout,
  isTransactionTimeout,
  isTransientConnectionError,
  observeDatabaseWriteStatement,
} from "~/server/errors/db-errors";
import { generatedDerivedCaptureTables } from "~/server/generated/derived-capture-tables.gen";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import {
  databaseTraceCaller,
  TraceNames,
  withTrace,
} from "../observability/tracing";
import {
  beginDatabaseAcquire,
  beginDatabaseQuery,
  beginDatabaseClientQueue,
  nextDatabaseAcquireOrdinal,
} from "./db-observability";
import { databaseClientOrdinal } from "./db-pg-client";

type OwnedWriteGuard = (
  sql: string,
  params: readonly unknown[],
) => Promise<void>;

let ownedWriteGuard: OwnedWriteGuard | null = null;

/**
 * Install the SQL owned-column write guard (ADR 0029). Kept out of production
 * query execution and enabled in test setup so write-boundary violations still
 * fail integration tests without paying per-statement SQL lexing in Workers.
 */
export function setOwnedWriteGuard(guard: OwnedWriteGuard | null): void {
  ownedWriteGuard = guard;
}

const log = createLogger("db-acquire");

export type RequestDbRole = "strong" | "background";

const DB_SYSTEM = "postgresql";
const DB_NAMESPACE = "cubby";
const RESULT_SIZE_SAMPLE_RATE = 0.01;

const EVICT_PG_CODES = new Set(["57P02", "57P03", "57P04", "58000"]);
const EVICT_SOCKET_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTCONN",
  "ERR_SOCKET_CLOSED",
]);
const EVICT_CONNECTION_MESSAGE =
  /Connection terminated|Connection ended|Connection closed|Client has encountered a connection error|Client was closed|Socket is closed|socket closed|socket hang up|stream closed|stream destroyed|origin database was lost/iu;

function hasBrokenTransportCause(error: unknown, depth = 0): boolean {
  if (depth >= 8 || !error || typeof error !== "object") return false;
  try {
    if (
      "code" in error &&
      typeof error.code === "string" &&
      EVICT_SOCKET_CODES.has(error.code)
    ) {
      return true;
    }
    if (
      "message" in error &&
      typeof error.message === "string" &&
      EVICT_CONNECTION_MESSAGE.test(error.message)
    ) {
      return true;
    }
    return (
      "cause" in error &&
      error.cause !== undefined &&
      hasBrokenTransportCause(error.cause, depth + 1)
    );
  } catch {
    // Driver error properties can be accessors; eviction checks must not throw.
    return false;
  }
}

/**
 * True when a query failure leaves a checked-out pg client or its Hyperdrive
 * socket poisoned, aborted, or unsafe to return to the idle pool.
 */
export function shouldEvictClient(error: unknown): boolean {
  if (
    isTransientConnectionError(error) ||
    isTransactionTimeout(error) ||
    isStatementTimeout(error)
  ) {
    return true;
  }
  const pgCode = findPgError(error)?.code;
  if (pgCode && EVICT_PG_CODES.has(pgCode)) return true;
  return hasBrokenTransportCause(error);
}

const poolErrorListeners = new WeakSet<pg.Pool>();
const evictedReleaseFns = new WeakSet<pg.PoolClient["release"]>();

const poolErrorFields = (
  error: Error,
  role: RequestDbRole,
  client?: pg.PoolClient,
) => ({
  role,
  clientOrdinal: client ? databaseClientOrdinal(client) : undefined,
  errorName: error.name,
  errorMessage: error.message,
  errorCode:
    findPgError(error)?.code ??
    ("code" in error && typeof error.code === "string"
      ? error.code
      : undefined),
});

const isExpectedIdleSocketClose = (error: Error): boolean =>
  error.name === "TypeError" &&
  error.message === "This socket has been closed.";

/**
 * Attach an idempotent `pool.on("error")` listener so unexpected idle-client
 * socket disconnects log a warning instead of crashing the isolate. Expected
 * workerd/Hyperdrive idle socket teardown (`TypeError: This socket has been
 * closed.`) is swallowed silently to keep logs focused on real faults.
 */
export const attachPoolErrorListener = (
  pool: pg.Pool,
  role: RequestDbRole,
): void => {
  if (typeof pool.on !== "function" || poolErrorListeners.has(pool)) return;
  poolErrorListeners.add(pool);
  pool.on("error", (error: Error, client?: pg.PoolClient) => {
    if (isExpectedIdleSocketClose(error)) return;
    log.warn(
      "Idle database client error",
      poolErrorFields(error, role, client),
    );
  });
};

const evictClientOnRelease = (client: pg.PoolClient): void => {
  const release = client.release;
  if (typeof release !== "function" || evictedReleaseFns.has(release)) return;
  const evictRelease: pg.PoolClient["release"] = () =>
    release.call(client, true);
  evictedReleaseFns.add(evictRelease);
  client.release = evictRelease;
};

/** Estimate bytes for decoded rows without cloning the full result into one string. */
function sampledJsonBytes(rows: readonly unknown[]): number | undefined {
  try {
    let bytes = 2 + Math.max(0, rows.length - 1);
    for (const row of rows)
      bytes += Buffer.byteLength(JSON.stringify(row), "utf8");
    return bytes;
  } catch {
    // Custom pg decoders can produce values without a JSON representation.
    return undefined;
  }
}

const extractOperation = (sql: string): string | undefined => {
  let i = 0;
  const len = sql.length;
  while (i < len && sql.charCodeAt(i) <= 32) i += 1;
  const start = i;
  while (i < len) {
    const code = sql.charCodeAt(i);
    const isWord =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 95;
    if (!isWord) break;
    i += 1;
  }
  if (i === start) return undefined;
  const word = sql.slice(start, i);
  switch (word) {
    case "SELECT":
    case "select":
      return "SELECT";
    case "INSERT":
    case "insert":
      return "INSERT";
    case "UPDATE":
    case "update":
      return "UPDATE";
    case "DELETE":
    case "delete":
      return "DELETE";
    case "WITH":
    case "with":
      return "WITH";
    case "BEGIN":
    case "begin":
      return "BEGIN";
    case "COMMIT":
    case "commit":
      return "COMMIT";
    case "ROLLBACK":
    case "rollback":
      return "ROLLBACK";
    default:
      return word.toUpperCase();
  }
};

type QueryHead = string | pg.QueryConfig | pg.QueryArrayConfig | pg.Submittable;
type QueryCallback = (
  error: Error,
  result: pg.QueryResult | pg.QueryArrayResult,
) => void;
type QueryValues = NonNullable<pg.QueryConfig["values"]>;
type PromiseQueryArguments =
  | [query: string | pg.QueryConfig | pg.QueryArrayConfig]
  | [query: string | pg.QueryConfig | pg.QueryArrayConfig, values: QueryValues];
type CallbackQueryArguments =
  | [
      query: string | pg.QueryConfig | pg.QueryArrayConfig,
      callback: QueryCallback,
    ]
  | [query: string, values: QueryValues, callback: QueryCallback];
type StreamQueryArguments = [query: pg.Submittable];
type QueryArguments =
  | PromiseQueryArguments
  | CallbackQueryArguments
  | StreamQueryArguments;
type QueryResponse = pg.QueryResult | pg.QueryArrayResult;
export type PgQueryImplementation = (
  ...args: QueryArguments
) => Promise<QueryResponse> | pg.Submittable | void;
type QueryBridge = pg.Pool["query"] & {
  (...args: PromiseQueryArguments): Promise<QueryResponse>;
  (...args: CallbackQueryArguments): void;
  (...args: StreamQueryArguments): pg.Submittable;
};

type PoolConnectCallback = (
  error: Error | undefined,
  client: pg.PoolClient | undefined,
  release: (releaseError?: Error | boolean) => void,
) => void;
type PoolConnectArguments = [] | [callback: PoolConnectCallback];
export type PgPoolConnectImplementation = (
  ...args: PoolConnectArguments
) => Promise<pg.PoolClient> | void;
type PoolConnectBridge = pg.Pool["connect"] & PgPoolConnectImplementation;

/**
 * `pg` publishes query/connect as overload sets, but JavaScript adapters
 * implement each set with one rest-argument function. TypeScript cannot prove
 * that equivalence from a union of the complete runtime tuples.
 */
const preservePgOverloads = <PublicSignature, RuntimeSignature>(
  implementation: RuntimeSignature,
): PublicSignature & RuntimeSignature => {
  // SAFETY: RuntimeSignature enumerates every pg promise, callback, and stream
  // tuple accepted by PublicSignature, and each adapter preserves the matching
  // return mode before this single overload restoration boundary.
  return implementation as PublicSignature & RuntimeSignature;
};

const queryBridge = (
  implementation: PgQueryImplementation | pg.Pool["query"],
): QueryBridge =>
  preservePgOverloads<QueryBridge, typeof implementation>(implementation);

const connectBridge = (
  implementation: PgPoolConnectImplementation | pg.Pool["connect"],
): PoolConnectBridge =>
  preservePgOverloads<PoolConnectBridge, typeof implementation>(implementation);

const queryImplementationFor =
  (run: QueryBridge): PgQueryImplementation =>
  (...args) => {
    if (isCallbackQuery(args)) return run(...args);
    if (isStreamQuery(args)) return run(...args);
    return run(...args);
  };

const isQueryCallback = (
  value: QueryHead | QueryValues | QueryCallback | undefined,
): value is QueryCallback => typeof value === "function";

const isSubmittable = (value: QueryHead): value is pg.Submittable =>
  typeof value !== "string" && "submit" in value;

const isCallbackQuery = (
  args: QueryArguments,
): args is CallbackQueryArguments => isQueryCallback(args.at(-1));

const isStreamQuery = (args: QueryArguments): args is StreamQueryArguments =>
  args.length === 1 && isSubmittable(args[0]);

// In-process observers inspect the complete template; tracing truncates its
// own copy. Neither path reads bind values.
const observableStatement = (head: QueryHead): string | undefined =>
  isSubmittable(head) ? undefined : typeof head === "string" ? head : head.text;

const observedQuery = (
  run: QueryBridge,
  observe: (statement: string) => void,
): QueryBridge => {
  const implementation: PgQueryImplementation = (...args) => {
    const statement = observableStatement(args[0]);
    if (statement !== undefined) observe(statement);
    if (isCallbackQuery(args)) return run(...args);
    if (isStreamQuery(args)) return run(...args);
    return run(...args);
  };
  return queryBridge(implementation);
};

/** Testable observation contract before pg overload restoration. */
export const createObservedQuery = (
  run: PgQueryImplementation,
  observe: (statement: string) => void,
): PgQueryImplementation =>
  queryImplementationFor(observedQuery(queryBridge(run), observe));

/**
 * Identify the synchronous `pool.connect(callback)` that pg performs inside
 * `pool.query()`. The callback may run much later under another async owner,
 * but the checkout itself always happens before `pool.query()` returns.
 */
const createPoolQueryOwnershipBoundary = () => {
  let poolQueryDepth = 0;
  return {
    runPoolQuery<T>(run: () => T): T {
      poolQueryDepth += 1;
      try {
        return run();
      } finally {
        poolQueryDepth -= 1;
      }
    },
    shouldMapConnectedClient: () => poolQueryDepth === 0,
  };
};

const observePgClientLease = <T extends pg.PoolClient>(
  client: T,
  release: (releaseError?: Error | boolean) => void,
  observe: (statement: string) => void,
) => {
  const rawQuery = client.query;
  let active = true;
  const observedRelease = (releaseError?: Error | boolean) => {
    if (active) {
      client.query = rawQuery;
      client.release = release;
      active = false;
    }
    release(releaseError);
  };
  client.query = observedQuery(queryBridge(rawQuery.bind(client)), observe);
  client.release = observedRelease;
  return { client, release: observedRelease };
};

/**
 * Observe direct pool calls once at their caller-owned boundary and observe
 * every query on explicitly checked-out clients. pg's internal pool checkout
 * stays unwrapped, so its callback dispatch cannot double-count the pool call
 * or inherit a stale AsyncLocalStorage owner from a previous query.
 */
export const observePgPoolAndClientQueries = <T extends pg.Pool>(
  pool: T,
  observe: (statement: string) => void,
): T => {
  const rawQuery = queryBridge(pool.query.bind(pool));
  const rawConnect = connectBridge(pool.connect.bind(pool));
  const ownership = createPoolQueryOwnershipBoundary();

  const queryImplementation: PgQueryImplementation = (...args) =>
    ownership.runPoolQuery(() => {
      if (isCallbackQuery(args)) return rawQuery(...args);
      if (isStreamQuery(args)) return rawQuery(...args);
      return rawQuery(...args);
    });
  pool.query = observedQuery(queryBridge(queryImplementation), observe);

  const connectImplementation: PgPoolConnectImplementation = (...args) => {
    const mapClient = ownership.shouldMapConnectedClient();
    const callback = args[0];
    if (callback) {
      return rawConnect((error, client, release) => {
        if (!client || !mapClient) return callback(error, client, release);
        const observed = observePgClientLease(client, release, observe);
        return callback(error, observed.client, observed.release);
      });
    }
    return rawConnect().then((client) => {
      if (!mapClient) return client;
      return observePgClientLease(client, client.release, observe).client;
    });
  };
  pool.connect = connectBridge(connectImplementation);
  return pool;
};

const traceQuery = (
  client: pg.PoolClient,
  run: QueryBridge,
  getTransaction: () => boolean,
  role: RequestDbRole,
): QueryBridge => {
  const implementation: PgQueryImplementation = (...args) => {
    if (isCallbackQuery(args)) return run(...args);
    if (isStreamQuery(args)) return run(...args);

    const rawText = typeof args[0] === "string" ? args[0] : args[0].text;
    const operation = extractOperation(rawText);
    const parameterCount =
      (args[1] ?? (typeof args[0] === "string" ? undefined : args[0].values))
        ?.length ?? 0;
    const execute = () =>
      withTrace(TraceNames.db(operation ?? "query"), async (span) => {
        if (span.isRecording) {
          span.setAttributes({
            "db.system.name": DB_SYSTEM,
            "db.namespace": DB_NAMESPACE,
            "db.operation.name": operation,
            "db.query.text": databaseStatementForTrace(args[0]),
            "db.query.parameter_count": parameterCount,
            "db.query.transaction": getTransaction(),
            "cubby.db.binding_role": role,
            "cubby.db.caller": databaseTraceCaller(),
          });
        }
        const finishQuery = beginDatabaseQuery(
          undefined,
          parameterCount,
          rawText,
        );
        try {
          const response = await run(...args);
          if (span.isRecording) {
            // pg returns one result per command for a simple-query message containing SET LOCAL and a read.
            const results: QueryResponse[] = Array.isArray(response)
              ? response
              : [response];
            span.setAttribute(
              "db.response.returned_rows",
              results.reduce(
                (sum, result) => sum + (result.rowCount ?? result.rows.length),
                0,
              ),
            );
            if (Math.random() < RESULT_SIZE_SAMPLE_RATE) {
              // Measure the decoded rows before ORM mapping. Export only their size.
              span.setAttribute(
                "cubby.db.response.sampled_json_bytes",
                sampledJsonBytes(
                  results.length === 1
                    ? (results[0]?.rows ?? [])
                    : results.flatMap((result) => result.rows),
                ),
              );
            }
          }
          return response;
        } catch (error) {
          if (shouldEvictClient(error)) {
            evictClientOnRelease(client);
            if (span.isRecording) span.setAttribute("db.pool.evicted", true);
          }
          throw error;
        } finally {
          if (span.isRecording && evictedReleaseFns.has(client.release)) {
            span.setAttribute("db.pool.evicted", true);
          }
          finishQuery();
        }
      });
    const guard = ownedWriteGuard;
    if (!guard) return execute();
    // Test-only owned-column boundary check (ADR 0029).
    const params =
      args[1] ?? (typeof args[0] === "string" ? undefined : args[0].values);
    return guard(rawText, params ?? []).then(execute);
  };
  return queryBridge(implementation);
};

/**
 * One connection runs one statement at a time. Repository code fans reads out
 * with `Promise.all` over whatever handle it gets, which is a single client
 * inside a transaction or a Queue/Workflow scope. pg 8 queued the overflow
 * itself behind a deprecation warning; pg 9 rejects it. Chain promise queries
 * per client so pg never sees a second one in flight. Callback and stream
 * queries are not chained; nothing in the app issues them concurrently.
 */
/** Maps a client-side raced timeout promise to the underlying pg query settlement. */
const underlyingQuerySettlement = new WeakMap<
  Promise<unknown>,
  Promise<unknown>
>();

const serializeQueries = (
  run: QueryBridge,
  role: RequestDbRole,
): QueryBridge => {
  let inFlight = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const settle = () => {
    inFlight -= 1;
  };
  const implementation: PgQueryImplementation = (...args) => {
    observeDatabaseWriteStatement(observableStatement(args[0]));
    if (isCallbackQuery(args)) return run(...args);
    if (isStreamQuery(args)) return run(...args);
    if (inFlight === 0) {
      inFlight = 1;
      let response: Promise<QueryResponse>;
      try {
        response = run(...args);
      } catch (error) {
        inFlight = 0;
        throw error;
      }
      tail = (underlyingQuerySettlement.get(response) ?? response).then(
        settle,
        settle,
      );
      return response;
    }
    inFlight += 1;
    const predecessor = tail;
    const ready = withTrace("db.client_queue", async (span) => {
      if (span.isRecording) span.setAttribute("cubby.db.binding_role", role);
      const startedAt = performance.now();
      const finishQueue = beginDatabaseClientQueue(startedAt);
      try {
        await predecessor;
      } finally {
        finishQueue();
        if (span.isRecording) {
          span.setAttribute(
            "db.client_queue.duration_ms",
            Math.round(performance.now() - startedAt),
          );
        }
      }
    });
    let underlying: Promise<unknown> | undefined;
    const response = ready.then(() => {
      const queryPromise = run(...args);
      underlying = underlyingQuerySettlement.get(queryPromise);
      return queryPromise;
    });
    tail = response
      .then(
        () => underlying,
        () => underlying,
      )
      .then(settle, settle);
    return response;
  };
  return queryBridge(implementation);
};

const currentStatementTimeout = `(extract(epoch FROM current_setting('statement_timeout')::interval) * 1000)::int`;

const setLocalStatementTimeout = (ms: number) =>
  `SELECT set_config('statement_timeout', least(
    nullif(${currentStatementTimeout}, 0),
    ${ms}
  )::text, true)`;

// Small MCP deadline changes fit within the time reserved for the diagnostic.
const STATEMENT_TIMEOUT_REFRESH_MS = 250;

const statementTimeoutError = () =>
  Object.assign(new Error("canceling statement due to statement timeout"), {
    code: "57014",
  });

const budgetClientQuery = (
  client: pg.PoolClient,
  query: QueryBridge,
  originStatementTimeoutMs: number,
) => {
  let appliedMs: number | undefined;
  const implementation: PgQueryImplementation = (...args) => {
    if (isCallbackQuery(args)) return query(...args);
    if (isStreamQuery(args)) return query(...args);
    const statement = observableStatement(args[0]) ?? "";
    const interactive = interactiveStatementTimeoutMs();
    const bounded = interactive !== undefined;
    if (/^\s*(?:begin|start transaction)\b/iu.test(statement)) {
      appliedMs = bounded ? Infinity : undefined;
      return query(...args);
    }
    if (
      /^\s*(?:commit|rollback|savepoint|release|end|set transaction)\b/iu.test(
        statement,
      )
    ) {
      // Rolling back a savepoint can also roll back the setting.
      if (appliedMs !== undefined) appliedMs = Infinity;
      return query(...args);
    }
    if (!bounded) return query(...args);
    const status = client.getTransactionStatus();
    if (status === "E") return query(...args);
    const timeoutMs = interactive;
    if (status === "T") {
      const refreshBelowMs = interactive + STATEMENT_TIMEOUT_REFRESH_MS;
      if (appliedMs === undefined || appliedMs <= refreshBelowMs)
        return query(...args);
      return query(setLocalStatementTimeout(timeoutMs)).then(() => {
        appliedMs = timeoutMs;
        return query(...args);
      });
    }
    appliedMs = undefined;
    // Keep standalone reads on autocommit when the origin login already caps the read.
    if (originStatementTimeoutMs > 0 && originStatementTimeoutMs <= timeoutMs)
      return query(...args);
    // When the origin login enforces a server-side timeout (Hyperdrive), run
    // shorter standalone reads as one autocommit query instead of wrapping them
    // in BEGIN/set_config/COMMIT (which triples round trips). Enforce the
    // shorter deadline client-side and evict the connection with release(true)
    // if it overruns; the origin timeout still caps the Postgres backend
    // server-side.
    if (originStatementTimeoutMs > 0) {
      const pending = query(...args);
      const raced = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            evictClientOnRelease(client);
            reject(statementTimeoutError());
          }, timeoutMs);
        });
        try {
          return await Promise.race([pending, timeout]);
        } finally {
          clearTimeout(timer);
          if (timedOut) {
            // SILENT: the abandoned query settles after the connection is evicted.
            void pending.catch(() => undefined);
          }
        }
      })();
      underlyingQuerySettlement.set(raced, pending);
      return raced;
    }
    // Without an origin login timeout (local/CI Postgres), wrap standalone
    // reads so PostgreSQL enforces statement_timeout server-side and cancels
    // overrunning queries cleanly without leaving active backend sessions.
    return (async () => {
      try {
        await query(`BEGIN; ${setLocalStatementTimeout(timeoutMs)}`);
        const response = await query(...args);
        await query("COMMIT");
        return response;
      } catch (error) {
        try {
          await query("ROLLBACK");
        } catch {
          // SILENT: discard the unusable lease and return the original error.
          evictClientOnRelease(client);
        }
        throw error;
      }
    })();
  };
  return queryBridge(implementation);
};

const createPoolConnectAdapter =
  (
    rawConnect: PgPoolConnectImplementation,
    acquire: (inTransaction: boolean) => Promise<pg.PoolClient>,
  ): PgPoolConnectImplementation =>
  (...args) => {
    const callback = args[0];
    if (callback) return rawConnect(callback);
    return acquire(true);
  };

const transactionState = new WeakMap<pg.ClientBase, boolean>();

/** The notice `derived_capture` raises when it records a statement. */
const DERIVED_WRITE_NOTICE = "cubby.derived_write";
const READ_STATEMENT_START = /^\s*(?:select|with)\b/iu;
const READ_FAST_PATH_DISQUALIFIER =
  /[;]|\b(?:insert|update|delete|merge|commit|rollback|set_config)\b/iu;
const WRITE_TARGET =
  /\b(?:insert\s+into|update|delete\s+from|merge\s+into)\s+(?:only\s+)?(?:"?public"?\.)?"([A-Za-z_][\w$]*)"/giu;
const CAPTURE_OFF = /set_config\('cubby\.derived_capture', 'off'/u;
const CAPTURE_ON = /set_config\('cubby\.derived_capture', 'on'/u;
const SESSION_END = /^\s*(?:commit|end|rollback|abort)\b/iu;
const COMMIT = /^\s*(?:commit|end)\b/iu;
const ROLLBACK_TO = /^\s*rollback(?:\s+(?:work|transaction))?\s+to\b/iu;

const captureTables: ReadonlySet<string> = new Set([
  ...generatedDerivedCaptureTables,
  "Entity",
]);

/** Whether `statement` writes a table the derived capture trigger watches. */
const writesCapturedTable = (statement: string) => {
  for (const match of statement.matchAll(WRITE_TARGET))
    if (captureTables.has(match[1]!)) return true;
  return false;
};

const DERIVED_WAKE_DELAY_SECONDS = 2;
const drainWakes = new WeakMap<
  NonNullable<ReturnType<typeof getBackgroundQueue>>,
  { until: number }
>();

/**
 * Clear any pending wake-coalescing window for the active queue once a drain
 * begins, so commits that arrive after a drain starts always schedule a fresh
 * follow-up wake.
 */
export function clearDerivedDrainWake(): void {
  const queue = getBackgroundQueue();
  if (queue) drainWakes.delete(queue);
}

async function enqueueDerivedDrainWake() {
  const queue = getBackgroundQueue();
  if (!queue) return;
  const now = Date.now();
  const pending = drainWakes.get(queue);
  if (pending && now < pending.until) return;

  // Store only a plain deadline (never an in-flight Promise) so concurrent
  // Cloudflare Worker requests never await each other's I/O contexts.
  const wake = { until: now + DERIVED_WAKE_DELAY_SECONDS * 1_000 };
  drainWakes.set(queue, wake);
  try {
    await enqueueBackgroundJob(
      { version: BACKGROUND_JOB_MESSAGE_VERSION, kind: "derived_drain" },
      { delaySeconds: DERIVED_WAKE_DELAY_SECONDS },
    );
  } catch (error: unknown) {
    if (drainWakes.get(queue) === wake) drainWakes.delete(queue);
    log.warn("Derived drain wake failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Wake the derived drain once a connection commits a write the capture
 * trigger recorded: the trigger's notice marks the client, and a write naming
 * a captured table marks it too in case a proxy drops notices. The wake goes
 * out when the client is back outside a transaction (a COMMIT or an
 * autocommit statement), never for a rollback, and before the caller sees
 * the commit, so a Worker cannot finish first. A failed wake is logged; the
 * captured row stays pending (and reads stale) until the next drain.
 */
const wakeDerivedDrainAfterCommit = (
  client: pg.PoolClient,
  query: QueryBridge,
): QueryBridge => {
  const state = { owed: false, suppressed: false };
  // Test doubles may not track transaction status; treat them as autocommit.
  const status = () =>
    typeof client.getTransactionStatus === "function"
      ? client.getTransactionStatus()
      : "I";
  if (typeof client.on === "function")
    client.on("notice", (notice: { message?: string }) => {
      if (notice.message === DERIVED_WRITE_NOTICE) state.owed = true;
    });
  const implementation: PgQueryImplementation = (...args) => {
    if (isCallbackQuery(args)) return query(...args);
    if (isStreamQuery(args)) return query(...args);
    const statement = observableStatement(args[0]) ?? "";
    // Fast-path pure single-statement reads so 95%+ of queries avoid splitting
    // SQL strings and scanning for write/transaction keywords.
    if (
      READ_STATEMENT_START.test(statement) &&
      !READ_FAST_PATH_DISQUALIFIER.test(statement)
    ) {
      if (!state.owed && !state.suppressed) return query(...args);
      return query(...args).then(async (result) => {
        if (status() === "I") state.suppressed = false;
        if (state.owed && status() === "I") {
          state.owed = false;
          await enqueueDerivedDrainWake();
        }
        return result;
      });
    }
    // A batch's last command decides how it leaves the transaction.
    const last =
      statement
        .split(";")
        .map((command) => command.trim())
        .filter(Boolean)
        .at(-1) ?? "";
    const ends = SESSION_END.test(last) && !ROLLBACK_TO.test(last);
    // A COMMIT of a failed transaction rolls back.
    const discards = ends && (!COMMIT.test(last) || status() === "E");
    // Rolling back to a savepoint can restore capture a publish turned off.
    if (ROLLBACK_TO.test(last)) state.suppressed = false;
    if (CAPTURE_OFF.test(statement)) state.suppressed = true;
    if (CAPTURE_ON.test(statement)) state.suppressed = false;
    if (!state.suppressed && writesCapturedTable(statement)) state.owed = true;
    return query(...args).then(async (result) => {
      if (discards) state.owed = false;
      if (status() === "I") state.suppressed = false;
      if (state.owed && status() === "I") {
        state.owed = false;
        await enqueueDerivedDrainWake();
      }
      return result;
    });
  };
  return queryBridge(implementation);
};
const tracedClients = new WeakSet<pg.ClientBase>();
const poolAcquirers = new WeakMap<
  pg.Pool,
  (inTransaction: boolean) => Promise<pg.PoolClient>
>();

const traceClient = <T extends pg.PoolClient>(
  client: T,
  role: RequestDbRole,
  originStatementTimeoutMs: number,
): T => {
  if (tracedClients.has(client)) return client;
  if (typeof client.on === "function") {
    client.on("error", (error: Error) => {
      evictClientOnRelease(client);
      if (
        typeof client.listenerCount !== "function" ||
        client.listenerCount("error") <= 1
      ) {
        log.warn(
          "Checked-out database client error",
          poolErrorFields(error, role, client),
        );
      }
    });
  }
  const rawQuery = queryBridge(client.query.bind(client));
  // Serialize outside the span so it times execution, not the wait.
  client.query = wakeDerivedDrainAfterCommit(
    client,
    serializeQueries(
      budgetClientQuery(
        client,
        traceQuery(
          client,
          rawQuery,
          () => transactionState.get(client) ?? false,
          role,
        ),
        originStatementTimeoutMs,
      ),
      role,
    ),
  );
  tracedClients.add(client);
  return client;
};

export const tracePool = (
  pool: pg.Pool,
  role: RequestDbRole,
  originStatementTimeoutMs = 0,
): pg.Pool => {
  attachPoolErrorListener(pool, role);
  const rawQuery = queryBridge(pool.query.bind(pool));
  const rawConnect = connectBridge(pool.connect.bind(pool));

  let acquireOrdinal = 0;
  const acquire = (inTransaction: boolean): Promise<pg.PoolClient> =>
    withTrace(TraceNames.db("acquire"), async (span) => {
      span.setAttributes({
        "db.acquire.transaction": inTransaction,
        "cubby.db.binding_role": role,
        "db.acquire.ordinal":
          nextDatabaseAcquireOrdinal() ?? acquireOrdinal + 1,
        "db.acquire.pool_ordinal": ++acquireOrdinal,
        "db.pool.total_count": pool.totalCount,
        "db.pool.idle_count": pool.idleCount,
        "db.pool.waiting_count": pool.waitingCount,
      });
      const startedAt = performance.now();
      const finishAcquire = beginDatabaseAcquire(startedAt);
      try {
        const client = await rawConnect().catch((error: unknown) => {
          if (
            error instanceof Error &&
            [
              "timeout exceeded when trying to connect",
              "Connection terminated due to connection timeout",
            ].includes(error.message)
          ) {
            throw createAppError(
              "DATABASE_CONNECTION_TIMEOUT",
              "Timed out acquiring a database connection. Nothing was written by this checkout. Retry using the same operation ID.",
              error,
            );
          }
          throw error;
        });
        span.setAttribute("db.client.ordinal", databaseClientOrdinal(client));
        span.setAttribute(
          "db.acquire.client_reused",
          tracedClients.has(client),
        );
        span.setAttributes({
          "db.pool.after.total_count": pool.totalCount,
          "db.pool.after.idle_count": pool.idleCount,
          "db.pool.after.waiting_count": pool.waitingCount,
        });
        const durationMs = Math.round(performance.now() - startedAt);
        if (durationMs > 500) {
          log.warn("slow database connection acquire", {
            role,
            inTransaction,
            durationMs,
            poolTotal: pool.totalCount,
            poolIdle: pool.idleCount,
            poolWaiting: pool.waitingCount,
          });
        }
        transactionState.set(client, inTransaction);
        return traceClient(client, role, originStatementTimeoutMs);
      } finally {
        span.setAttribute(
          "db.acquire.duration_ms",
          Math.round(performance.now() - startedAt),
        );
        finishAcquire();
      }
    });

  const queryImplementation: PgQueryImplementation = (...args) => {
    if (isCallbackQuery(args)) {
      observeDatabaseWriteStatement(observableStatement(args[0]));
      return rawQuery(...args);
    }
    if (isStreamQuery(args)) {
      observeDatabaseWriteStatement(observableStatement(args[0]));
      return rawQuery(...args);
    }
    return acquire(false).then(async (client) => {
      let failed: unknown;
      try {
        return await queryBridge(client.query.bind(client))(...args);
      } catch (error) {
        failed = error;
        throw error;
      } finally {
        if (failed !== undefined && shouldEvictClient(failed)) {
          client.release(true);
        } else {
          client.release();
        }
      }
    });
  };
  pool.query = queryBridge(queryImplementation);

  const connectImplementation = createPoolConnectAdapter(rawConnect, acquire);
  pool.connect = connectBridge(connectImplementation);
  poolAcquirers.set(pool, acquire);
  return pool;
};

export const acquireTracedConnection = (
  pool: pg.Pool,
  inTransaction: boolean,
): Promise<pg.PoolClient> => {
  const acquire = poolAcquirers.get(pool);
  return acquire ? acquire(inTransaction) : pool.connect();
};
