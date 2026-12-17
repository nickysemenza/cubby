import type { DatabaseRuntime } from "./database-runtime";
import type { RequestDbRole } from "./db-pg-tracing";

/**
 * Sockets one Worker request may open, inside the Worker connection ceiling:
 * two strong plus two bounded-stale, four total. Two slots remain for
 * subrequests (providers, Durable Objects, storage and telemetry).
 */
const WORKER_REQUEST_CONNECTIONS = {
  strong: 2,
  "bounded-stale": 2,
} as const satisfies Record<RequestDbRole, number>;

/**
 * One background invocation (a queue permit, the cron tick or a Durable Object
 * request) holds one shared two-socket pool: both roles resolve to it.
 * docs/infrastructure.md#background-connection-budget owns the origin-cap
 * invariant this enters.
 */
const BACKGROUND_CONNECTIONS = 2;

/**
 * Bound background pool connection acquisition so a stalled Hyperdrive origin
 * fails fast (and surfaces a retryable checkout error) instead of hanging.
 */
const BACKGROUND_CONNECTION_TIMEOUT_MS = 10_000;

export interface RequestDbConnections {
  mcp?: boolean;
  strong: string;
  boundedStale: string;
  /** Verified default of the HTTP strong login; never inherited by background pools. */
  strongStatementTimeoutMs?: number;
  boundedStaleStatementTimeoutMs?: number;
  /**
   * Workerd harness only: a shorter pg-pool idle timeout, so a socket test's
   * quiet window need not outlast production's ten-second default.
   */
  poolIdleTimeoutMs?: number;
}

export interface RequestDatabaseRuntimeScope {
  kind: "http" | "background";
  connections: RequestDbConnections;
  runtimes: Partial<Record<RequestDbRole, DatabaseRuntime>>;
  clientOrdinal?: number;
  closed?: boolean;
}

type DatabaseRuntimeFactory = (
  connectionString: string,
  maxConnections: number,
  role: RequestDbRole,
  nextClientOrdinal?: () => number,
  idleTimeoutMs?: number,
  connectionTimeoutMs?: number,
  originStatementTimeoutMs?: number,
) => DatabaseRuntime;

/**
 * Private role resolver used by the public Database handles. It owns the
 * strong/stale binding choice, per-request cache, Worker pool limits, and
 * module-runtime fallback as one testable policy.
 */
export class DatabaseRuntimeResolver {
  readonly #requestScope: () => RequestDatabaseRuntimeScope | undefined;
  readonly #moduleRuntime: () => DatabaseRuntime | undefined;
  readonly #createRuntime: DatabaseRuntimeFactory;

  constructor(input: {
    requestScope: () => RequestDatabaseRuntimeScope | undefined;
    moduleRuntime: () => DatabaseRuntime | undefined;
    createRuntime: DatabaseRuntimeFactory;
  }) {
    this.#requestScope = input.requestScope;
    this.#moduleRuntime = input.moduleRuntime;
    this.#createRuntime = input.createRuntime;
  }

  resolve(role: RequestDbRole): DatabaseRuntime {
    const scope = this.#requestScope();
    if (scope) {
      if (scope.closed)
        throw new Error("Database invocation scope has completed");
      // Background reads are never stale-routed: both roles share one pool.
      if (scope.kind === "background" && role === "bounded-stale")
        return this.resolve("strong");
      const existing = scope.runtimes[role];
      if (existing) return existing;

      const connectionString =
        role === "strong"
          ? scope.connections.strong
          : scope.connections.boundedStale;
      // Hyperdrive owns pooled connection lifecycle. Operation-specific execution
      // budgets use SET LOCAL inside their transaction, never session overrides here.
      const runtime = this.#createRuntime(
        connectionString,
        scope.kind === "background"
          ? BACKGROUND_CONNECTIONS
          : scope.connections.mcp && role === "bounded-stale"
            ? 1
            : WORKER_REQUEST_CONNECTIONS[role],
        role,
        () => (scope.clientOrdinal = (scope.clientOrdinal ?? 0) + 1),
        scope.connections.poolIdleTimeoutMs,
        scope.kind === "background"
          ? BACKGROUND_CONNECTION_TIMEOUT_MS
          : scope.connections.mcp
            ? 5_000 // Three checkouts plus backoff fit the 18s MCP read budget.
            : undefined,
        scope.kind === "background"
          ? undefined
          : role === "bounded-stale"
            ? scope.connections.boundedStaleStatementTimeoutMs
            : scope.connections.strongStatementTimeoutMs,
      );
      scope.runtimes[role] = runtime;
      return runtime;
    }

    const moduleRuntime = this.#moduleRuntime();
    if (moduleRuntime) return moduleRuntime;
    throw new Error(
      "No database instance available. On CF Workers, wrap the handler with withRequestDb().",
    );
  }
}
