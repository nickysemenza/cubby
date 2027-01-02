import type { DatabaseRuntime } from "./database-runtime";
import type { RequestDbRole } from "./db-pg-tracing";

/**
 * Sockets one interactive Worker request may open, inside the 6-connection
 * Worker ceiling: four for Postgres via HYPERDRIVE, leaving two slots for
 * subrequests (providers, Durable Objects, storage and telemetry).
 */
export const INTERACTIVE_CONNECTIONS = 4;

/**
 * One background invocation (a queue permit, the cron tick or a Durable Object
 * request) holds one dedicated two-socket bulkhead pool on HYPERDRIVE_BACKGROUND.
 * docs/infrastructure.md#background-connection-budget owns the origin-cap
 * invariant this enters.
 */
const BACKGROUND_CONNECTIONS = 2;

/**
 * Bound background pool connection acquisition so a stalled Hyperdrive origin
 * fails fast (and surfaces a retryable checkout error) instead of hanging.
 */
const BACKGROUND_CONNECTION_TIMEOUT_MS = 10_000;

/**
 * Bound interactive HTTP pool connection acquisition so a stalled Hyperdrive
 * origin fails fast instead of hanging until Cloudflare cancels the Worker.
 */
const INTERACTIVE_CONNECTION_TIMEOUT_MS = 10_000;

/** Three checkouts plus backoff fit the 18s MCP read budget. */
const MCP_CONNECTION_TIMEOUT_MS = 5_000;

export interface RequestDbConnections {
  mcp?: boolean;
  connectionString: string;
  /** Verified default of the HTTP strong login; never inherited by background pools. */
  statementTimeoutMs?: number;
  /**
   * Workerd harness only: a shorter pg-pool idle timeout, so a socket test's
   * quiet window need not outlast production's ten-second default.
   */
  poolIdleTimeoutMs?: number;
}

export interface DbSession {
  kind: "http" | "background";
  connections: RequestDbConnections;
  runtime?: DatabaseRuntime;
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
 * Unified `DbSession` resolver behind the public `db` handle. It owns the
 * lazy per-request interactive pool (`max: 4` on HYPERDRIVE), the dedicated
 * background bulkhead (`max: 2` on HYPERDRIVE_BACKGROUND), and the Node
 * module-runtime fallback as one testable policy.
 */
export class DatabaseRuntimeResolver {
  readonly #requestScope: () => DbSession | undefined;
  readonly #moduleRuntime: () => DatabaseRuntime | undefined;
  readonly #createRuntime: DatabaseRuntimeFactory;

  constructor(input: {
    requestScope: () => DbSession | undefined;
    moduleRuntime: () => DatabaseRuntime | undefined;
    createRuntime: DatabaseRuntimeFactory;
  }) {
    this.#requestScope = input.requestScope;
    this.#moduleRuntime = input.moduleRuntime;
    this.#createRuntime = input.createRuntime;
  }

  resolve(): DatabaseRuntime {
    const scope = this.#requestScope();
    if (scope) {
      if (scope.closed)
        throw new Error("Database invocation scope has completed");
      if (scope.runtime) return scope.runtime;

      const background = scope.kind === "background";
      const role: RequestDbRole = background ? "background" : "strong";
      // Hyperdrive owns pooled connection lifecycle. Operation-specific execution
      // budgets use SET LOCAL inside their transaction, never session overrides here.
      const runtime = this.#createRuntime(
        scope.connections.connectionString,
        background ? BACKGROUND_CONNECTIONS : INTERACTIVE_CONNECTIONS,
        role,
        () => (scope.clientOrdinal = (scope.clientOrdinal ?? 0) + 1),
        scope.connections.poolIdleTimeoutMs,
        background
          ? BACKGROUND_CONNECTION_TIMEOUT_MS
          : scope.connections.mcp
            ? MCP_CONNECTION_TIMEOUT_MS
            : INTERACTIVE_CONNECTION_TIMEOUT_MS,
        background ? undefined : scope.connections.statementTimeoutMs,
      );
      scope.runtime = runtime;
      return runtime;
    }

    const moduleRuntime = this.#moduleRuntime();
    if (moduleRuntime) return moduleRuntime;
    throw new Error(
      "No database instance available. On CF Workers, wrap the handler with withRequestDb().",
    );
  }
}
