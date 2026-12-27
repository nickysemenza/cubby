import {
  mcpToolCallEventSchema,
  type McpToolCallEvent,
} from "@cubby/schemas/telemetry";
import { z } from "zod";

import { CF_ACCOUNT_ID } from "~/server/ai/gateway-metadata";
import { getCloudflareApiToken, getTelemetryDataset } from "~/server/cf-env";
import type { DatabaseOperationMetrics } from "~/server/db/db-observability";
import { createLogger } from "~/server/observability/log";

const log = createLogger("analytics-engine");

/** Production Workers Analytics Engine dataset name (`apps/web/cloudflare.config.ts`). */
export const TELEMETRY_DATASET = "cubby_telemetry";

/**
 * Event-type index values (`index1`) for `cubby_telemetry`.
 *
 * Workers Analytics Engine supports one sampling index per data point (<=96 B),
 * up to 20 string blobs, and up to 20 numeric doubles. Empty strings represent
 * absent optional dimensions because Analytics Engine coerces null blobs to "".
 *
 * 1. `index1 = "mcp_tool_call"` — payload-free MCP / CLI agent tool calls:
 *    - `blob1`:   eventId (UUID)
 *    - `blob2`:   toolName
 *    - `blob3`:   outcome (`"success"` | `"error"`)
 *    - `blob4`:   errorKind (`"input"` | `"refusal"` | `"failure"` | `""`)
 *    - `blob5`:   surface (`"external_mcp"` | `"member_api"` | `"in_app_agent"`)
 *    - `blob6`:   userId
 *    - `blob7`:   clientId (OAuth client id, agent id, or `""` when null)
 *    - `blob8`:   entity (entity discriminant or `""`)
 *    - `blob9`:   action (MCP action name or `""`)
 *    - `blob10`:  release (short commit sha or `"unknown"`)
 *    - `blob11`:  runId (UUID or `""`)
 *    - `blob12`:  errorReason (public AppError reason code or `""`)
 *    - `blob13`:  forwardedClient (`X-Forwarded-User-Agent` from MCP portal or `""`)
 *    - `double1`: registeredAtCall (`1` | `0`)
 *    - `double2`: durationMs
 *    - `double3`: resultBytes
 *    - `double4`: sqlStatements
 *    - `double5`: attributionOnly (`1` for a further entity of a mixed-entity
 *      call, which call counts exclude; `0` for the call's own row)
 *
 * 2. `index1 = "db_op"` — per-invocation operational / Hyperdrive summary:
 *    - `blob1`:    route (`"POST /api/mcp"`, `"GET /products/:id"`, `"queue:cubby-background"`)
 *    - `blob2`:    workload (`"web"`, `"mcp"`, `"api"`, `"queue"`, `"scheduled"`, ...)
 *    - `blob3`:    status (HTTP status string or `"ok"` / `"error"`)
 *    - `blob4`:    operations (space-joined operation labels, max 256 chars)
 *    - `blob5`:    release (short commit sha or `"unknown"`)
 *    - `double1`:  durationMs (request/invocation wall time ms)
 *    - `double2`:  queryCount (SQL statements executed)
 *    - `double3`:  queryActiveWallMs
 *    - `double4`:  queryMaxDurationMs
 *    - `double5`:  acquireCount (Hyperdrive pool checkouts)
 *    - `double6`:  acquireActiveWallMs
 *    - `double7`:  acquireMaxDurationMs
 *    - `double8`:  clientQueueActiveWallMs
 *    - `double9`:  queryMaxConcurrency
 *    - `double10`: statusCode (numeric HTTP status, `0` for non-HTTP)
 *
 * 3. `index1 = "derived_drain"` — one derived drain batch:
 *    - `blob1`:   outcome (`"ok"` | `"error"`)
 *    - `double1`: lagMs (the batch's oldest captured write → its refresh published)
 *    - `double2`: rows (captured statements in the batch)
 *    - `double3`: refreshed (record values recomputed)
 *
 * 4. `index1 = "expensive_query"` — one flagged `pg_stat_statements` shape:
 *    - `blob1`:   queryId (stringified Postgres bigint)
 *    - `blob2`:   role (Postgres role name)
 *    - `blob3`:   queryPrefix (short normalized DML prefix, max 200 chars)
 *    - `blob4`:   release (short commit sha or `"unknown"`)
 *    - `blob5`:   statsSince (ISO UTC timestamp or `""`)
 *    - `blob6`:   statsResetAt (ISO UTC timestamp or `""`)
 *    - `double1`: calls
 *    - `double2`: pagesPerCall (rounded shared pages per call: hits + reads)
 *    - `double3`: totalPages (shared_blks_hit + shared_blks_read)
 *    - `double4`: share (0–1 fraction of all shared pages in the DB window)
 *    - `double5`: meanExecTimeMs (mean execution time in ms)
 *    - `double6`: sharedBlksRead (shared_blks_read component of totalPages)
 *    - `double7`: windowTotalPages (total shared pages in the DB window)
 *    - `double8`: dealloc (`pg_stat_statements_info.dealloc` count since reset)
 */
export const TELEMETRY_EVENT_INDEX = {
  mcpToolCall: "mcp_tool_call",
  dbOp: "db_op",
  passPage: "pass_page",
  askCall: "ask_call",
  wake: "wake",
  gateContention: "gate_contention",
  derivedDrain: "derived_drain",
  expensiveQuery: "expensive_query",
} as const;

export interface AnalyticsEngineWriter {
  writeDataPoint(event?: {
    indexes?: ((ArrayBuffer | string) | null)[];
    doubles?: number[];
    blobs?: ((ArrayBuffer | string) | null)[];
  }): void;
}

const finiteNonNegative = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/**
 * Synchronously write one payload-free MCP / CLI agent tool call to Workers
 * Analytics Engine. Zero awaits, zero Neon wake, zero Hyperdrive slot.
 * No-ops cleanly outside Workers (Node dev / Vitest) when `TELEMETRY` is absent.
 */
export function recordMcpToolCall(
  input: McpToolCallEvent,
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
): void {
  const event = mcpToolCallEventSchema.parse(input);
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: [TELEMETRY_EVENT_INDEX.mcpToolCall],
      blobs: [
        event.eventId,
        event.toolName,
        event.outcome,
        event.errorKind ?? "",
        event.surface,
        event.userId,
        event.clientId ?? "",
        event.entity ?? "",
        event.action ?? "",
        event.release,
        event.runId ?? "",
        event.errorReason ?? "",
        event.forwardedClient ?? "",
      ],
      doubles: [
        event.registeredAtCall ? 1 : 0,
        finiteNonNegative(event.durationMs),
        finiteNonNegative(event.resultBytes),
        finiteNonNegative(event.sqlStatements),
        event.attributionOnly ? 1 : 0,
      ],
    });
  } catch (error) {
    log.error("failed to write mcp_tool_call data point", {
      toolName: event.toolName,
      eventId: event.eventId,
      error,
    });
  }
}

type ExecutionEvent =
  | "passPage"
  | "askCall"
  | "wake"
  | "gateContention"
  | "derivedDrain";
function writeExecutionMetric(
  kind: ExecutionEvent,
  blobs: string[],
  doubles: number[],
  dataset: AnalyticsEngineWriter | undefined,
) {
  try {
    dataset?.writeDataPoint({
      indexes: [TELEMETRY_EVENT_INDEX[kind]],
      blobs: blobs.map((value) => value.slice(0, 120)),
      doubles: doubles.map(finiteNonNegative),
    });
  } catch (error) {
    log.error("failed to write execution metric", { kind, error });
  }
}

export function recordPassPageMetric(
  input: {
    name: string;
    outcome: "ok" | "error" | "waiting";
    durationMs: number;
    waitCause?: string | null;
    quietHours?: boolean;
    noProgress?: boolean;
  },
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
) {
  writeExecutionMetric(
    "passPage",
    [
      input.name,
      input.outcome,
      input.waitCause ?? "",
      input.quietHours ? "quiet" : "day",
    ],
    [input.durationMs, Number(Boolean(input.noProgress))],
    dataset,
  );
}
export function recordAskCallMetric(
  input: { feature: string; tier: string; rung: string; rateLimited: boolean },
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
) {
  writeExecutionMetric(
    "askCall",
    [input.feature, input.tier, input.rung],
    [Number(input.rateLimited)],
    dataset,
  );
}
export function recordWakeMetric(
  input: { source: "queue" | "continuation" | "cron"; cronFallback: boolean },
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
) {
  writeExecutionMetric(
    "wake",
    [input.source],
    [Number(input.cronFallback)],
    dataset,
  );
}
export function recordDerivedDrainMetric(
  input: {
    outcome: "ok" | "error";
    lagMs: number;
    rows: number;
    refreshed: number;
  },
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
) {
  writeExecutionMetric(
    "derivedDrain",
    [input.outcome],
    [input.lagMs, input.rows, input.refreshed],
    dataset,
  );
}
export function recordGateContentionMetric(
  lane: "money" | "mail" | "catalog" | "media",
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
) {
  writeExecutionMetric("gateContention", [lane], [], dataset);
}

export interface ExpensiveQueryMetricInput {
  queryId: string;
  role: string;
  queryPrefix: string;
  release: string;
  statsSince: string | null;
  statsResetAt: string | null;
  calls: number;
  pagesPerCall: number;
  totalPages: number;
  share: number;
  meanExecTimeMs: number;
  sharedBlksRead: number;
  windowTotalPages: number;
  dealloc: number;
}

/**
 * Synchronously write one flagged `pg_stat_statements` query shape to Workers
 * Analytics Engine (`cubby_telemetry`). No-ops cleanly when unbound.
 */
export function recordExpensiveQueryMetric(
  input: ExpensiveQueryMetricInput,
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
): void {
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: [TELEMETRY_EVENT_INDEX.expensiveQuery],
      blobs: [
        input.queryId.slice(0, 64),
        input.role.slice(0, 64),
        input.queryPrefix.slice(0, 200),
        input.release.slice(0, 64),
        (input.statsSince ?? "").slice(0, 64),
        (input.statsResetAt ?? "").slice(0, 64),
      ],
      doubles: [
        finiteNonNegative(Math.round(input.calls)),
        finiteNonNegative(Math.round(input.pagesPerCall)),
        finiteNonNegative(Math.round(input.totalPages)),
        finiteNonNegative(
          Math.min(1, Math.round(input.share * 1_000_000) / 1_000_000),
        ),
        finiteNonNegative(Math.round(input.meanExecTimeMs * 1_000) / 1_000),
        finiteNonNegative(Math.round(input.sharedBlksRead)),
        finiteNonNegative(Math.round(input.windowTotalPages)),
        finiteNonNegative(Math.round(input.dealloc)),
      ],
    });
  } catch (error) {
    log.error("failed to write expensive_query data point", {
      queryId: input.queryId,
      error,
    });
  }
}

export interface DbOpMetricInput {
  route: string;
  workload: string;
  status: string;
  statusCode?: number;
  routine?: boolean;
  operations?: string;
  release: string;
  durationMs: number;
  metrics: Pick<
    DatabaseOperationMetrics,
    | "queryCount"
    | "queryActiveWallMs"
    | "queryMaxDurationMs"
    | "acquireCount"
    | "acquireActiveWallMs"
    | "acquireMaxDurationMs"
    | "clientQueueActiveWallMs"
    | "queryMaxConcurrency"
  >;
}

/**
 * Synchronously write one per-invocation operational / Hyperdrive summary point.
 * No-ops cleanly when the `TELEMETRY` Analytics Engine binding is absent.
 */
export function recordDbOperationMetric(
  input: DbOpMetricInput,
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
): void {
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: [TELEMETRY_EVENT_INDEX.dbOp],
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

export interface AnalyticsEngineSqlOptions {
  /** Override Cloudflare API token (defaults to `AI_GATEWAY_API_KEY`). */
  token?: string | null;
  /** Override Cloudflare account id (defaults to `CF_ACCOUNT_ID`). */
  accountId?: string;
  /** Override dataset name (defaults to `cubby_telemetry`). */
  dataset?: string;
  /** Override `fetch` for tests. */
  fetch?: typeof fetch;
}

const analyticsEngineResponseSchema = z.object({
  data: z.array(z.unknown()),
});

/**
 * Analytics Engine answers a query over a dataset (or column) that has never
 * received a data point with 400/404 "unknown table" or 422 "unable to find
 * type of column": both mean "no rows yet", not a failed query.
 */
const EMPTY_DATASET_STATUSES = new Set([400, 404, 422]);
const EMPTY_DATASET_PATTERN =
  /unknown table|doesn't exist|does not exist|table .* not found|no such table|unable to find type of column/iu;

/** Escape a string value for Cloudflare Analytics Engine SQL (ClickHouse dialect). */
export function sqlStringLiteral(value: string): string {
  if (value.includes("\0")) {
    throw new Error("Analytics Engine SQL literal cannot contain NUL bytes");
  }
  const escaped = value.replace(/\\/gu, "\\\\").replace(/'/gu, "\\'");
  return `'${escaped}'`;
}

/** Render a Date as a UTC Analytics Engine `toDateTime(<epochSeconds>)` expression. */
export function sqlDateTimeLiteral(date: Date): string {
  const epochSeconds = Math.floor(date.getTime() / 1000);
  if (!Number.isFinite(epochSeconds)) {
    throw new Error("Invalid date for Analytics Engine SQL query");
  }
  return `toDateTime(${epochSeconds})`;
}

/** Parse a UTC timestamp returned by Analytics Engine SQL (`YYYY-MM-DD HH:MM:SS` or ISO). */
export function parseAnalyticsTimestamp(value: string): Date {
  const trimmed = value.trim();
  const iso = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/u.test(iso) ? iso : `${iso}Z`;
  const parsed = new Date(withZone);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid Analytics Engine timestamp: ${value}`);
  }
  return parsed;
}

/** Coerce a ClickHouse JSON numeric aggregate (number or stringified UInt64/Float64) to a non-negative integer. */
export const analyticsCountSchema = z
  .union([z.number(), z.string()])
  .transform((value, ctx) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      ctx.addIssue({
        code: "custom",
        message: `Expected non-negative numeric aggregate, received ${String(value)}`,
      });
      return z.NEVER;
    }
    return Math.round(n);
  });

/**
 * Execute one SQL query against Cloudflare's Analytics Engine SQL API.
 *
 * Returns `null` when no Cloudflare API token is configured (e.g. local dev
 * without `AI_GATEWAY_API_KEY`) so callers can degrade to an empty response,
 * and `[]` when the dataset or a queried column has not yet received its first
 * data point. Rows that fail `rowSchema` are dropped with a warning.
 */
export async function queryAnalyticsEngineSql<T extends z.ZodType>(
  query: string,
  rowSchema: T,
  options: AnalyticsEngineSqlOptions = {},
): Promise<z.output<T>[] | null> {
  const token =
    options.token === undefined ? getCloudflareApiToken() : options.token;
  if (!token) return null;

  const accountId = options.accountId ?? CF_ACCOUNT_ID;
  const fetchFn = options.fetch ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`;

  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "text/plain",
    },
    body: query,
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    if (
      EMPTY_DATASET_STATUSES.has(response.status) &&
      EMPTY_DATASET_PATTERN.test(body)
    ) {
      return [];
    }
    throw new Error(
      `Analytics Engine SQL query failed (${response.status}): ${body.slice(0, 500)}`,
    );
  }

  const parsed = analyticsEngineResponseSchema.parse(await response.json());
  // Telemetry is append-only: rows written by an older or newer release can
  // carry a dimension this reader does not know yet. Drop those rows instead
  // of failing the whole read.
  const rows: z.output<T>[] = [];
  let rejected: z.ZodError | undefined;
  let rejectedCount = 0;
  for (const row of parsed.data) {
    const result = rowSchema.safeParse(row);
    if (result.success) rows.push(result.data);
    else {
      rejected ??= result.error;
      rejectedCount += 1;
    }
  }
  if (rejected)
    log.warn("dropped Analytics Engine rows that do not match the reader", {
      rejectedCount,
      issues: z.prettifyError(rejected).slice(0, 500),
    });
  return rows;
}
