import {
  mcpToolCallEventSchema,
  type McpToolCallEvent,
} from "@cubby/schemas/telemetry";
import { z } from "zod";

import { CF_ACCOUNT_ID } from "~/server/ai/gateway-metadata";
import { getCloudflareApiToken, getTelemetryDataset } from "~/server/cf-env";
import type { DatabaseOperationMetrics } from "~/server/db/db-observability";
import { createLogger } from "~/server/observability/log";
import { recordWorkerDbOperationMetric } from "~/server/worker/db-operation-metric";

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
 *    - `blob6`:    routine flag (`"routine"` or `""`)
 *    - `blob7`:    slowestQueryId (fixed category with optional shape hash for queries >= 250ms, or `""`)
 *    - `blob8`:    slowestQueryPhase (`"pending_emails"`, `"control"`, ..., or `""`)
 *    - `blob9`:    worker (`"cubby"`, `"cubby-background"`, or `""`)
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
 * 4. `index1 = "expensive_query"` — one statement `flagExpensiveQueries` flagged:
 *    - `blob1`: queryId, `blob2`: role, `blob3`: start of the normalized SQL
 *    - `double1`: calls, `double2`: pagesPerCall, `double3`: totalPages
 *    - `double4`: share (0–1 of all shared pages), `double5`: meanMs
 *
 * 5. `index1 = "db_job"` — one queue job's share of its `db_op` point:
 *    - `blob1`: job (`backgroundJobLabel`, e.g. `"scheduled_job:retention"`)
 *    - `double11`–`double16`: optional job outcome counts (`fieldFillWritten`,
 *      `fieldFillReview`, `fieldFillKept`, `fieldFillSkipped`,
 *      `qualityAttempted`, `qualityChanged`) when reported; omitted otherwise
 *    - every other field as in `db_op`; sum one index or the other, never both
 *
 * 6. `index1 = "db_phase"` — per-job aggregate for one discovery phase (at most one point per distinct phase per `db_job`):
 *    - `blob1`: scope, `blob2`: phase, `blob3`: outcome, `blob4`: slowestQueryId, `blob5`: release
 *    - `double1`–`double9`: same DB/wait metrics as `db_op`; `double10`–`double15`: candidates, changed, unchanged, skipped, pages, retries
 */
export const TELEMETRY_EVENT_INDEX = {
  mcpToolCall: "mcp_tool_call",
  dbOp: "db_op",
  dbJob: "db_job",
  dbPhase: "db_phase",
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
  if (!dataset) return;
  const event = mcpToolCallEventSchema.parse(input);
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
        event.durationMs ?? 0,
        event.resultBytes ?? 0,
        event.sqlStatements ?? 0,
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
  | "derivedDrain"
  | "expensiveQuery";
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

export function recordExpensiveQueryMetric(
  input: {
    queryId: string;
    role: string;
    query: string;
    calls: number;
    pagesPerCall: number;
    totalPages: number;
    share: number;
    meanMs: number;
  },
  dataset: AnalyticsEngineWriter | undefined = getTelemetryDataset(),
) {
  writeExecutionMetric(
    "expensiveQuery",
    [input.queryId, input.role, input.query],
    [
      input.calls,
      input.pagesPerCall,
      input.totalPages,
      input.share,
      input.meanMs,
    ],
    dataset,
  );
}

export interface DbOpMetricInput {
  route: string;
  workload: string;
  status: string;
  statusCode?: number;
  routine?: boolean;
  operations?: string;
  release: string;
  worker?: string;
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
    | "slowestQueryId"
    | "slowestQueryPhase"
    | "jobOutcomes"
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
  if (dataset) recordWorkerDbOperationMetric(input, dataset);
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

export const analyticsTimestampSchema = z.string().transform((value, ctx) => {
  try {
    return parseAnalyticsTimestamp(value);
  } catch {
    ctx.addIssue({
      code: "custom",
      message: "Invalid Analytics Engine timestamp",
    });
    return z.NEVER;
  }
});

export const analyticsIsoTimestampSchema = analyticsTimestampSchema.transform(
  (at) => at.toISOString(),
);

/** Coerce a ClickHouse JSON numeric aggregate (number or stringified UInt64/Float64) to a non-negative integer. */
export const analyticsCountSchema = z
  .union([z.number(), z.string()])
  .transform((value, ctx) => {
    const decimal =
      typeof value === "number" ||
      /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value.trim());
    const n = Number(value);
    if (!decimal || !Number.isFinite(n) || n < 0) {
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
