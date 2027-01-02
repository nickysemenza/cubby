import { entitySchema, type Entity } from "@cubby/schemas/entity-core";
import { userId } from "@cubby/schemas/identifiers";
import {
  mcpToolCallOutcomeSchema,
  mcpToolCallSurfaceSchema,
  mcpToolErrorKind,
  type McpToolCallOutcome,
  type McpToolCallSurface,
  type McpToolErrorKind,
  type McpUsageActivityOut,
  type McpUsageDashboardOut,
  type McpUsageWindow,
} from "@cubby/schemas/telemetry";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { getCloudflareApiToken } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { oauthClient, user } from "~/server/db/schema";
import { parseInput } from "~/server/errors/parse-input";
import { jsonCursor } from "~/server/lib/json-cursor";
import {
  analyticsCountSchema,
  type AnalyticsEngineSqlOptions,
  analyticsTimestampSchema,
  queryAnalyticsEngineSql,
  sqlDateTimeLiteral,
  sqlStringLiteral,
  TELEMETRY_DATASET,
  TELEMETRY_EVENT_INDEX,
} from "~/server/observability/analytics-engine";

const unknownEntityKind = "unknown";
const DATASET_IDENTIFIER = /^[a-zA-Z0-9_]+$/u;

const datasetName = (options?: AnalyticsEngineSqlOptions): string => {
  const name = options?.dataset ?? TELEMETRY_DATASET;
  if (!DATASET_IDENTIFIER.test(name)) {
    throw new Error(`Invalid Analytics Engine dataset name: ${name}`);
  }
  return name;
};

/**
 * Analytics Engine keeps data points for 90 days, so no window reaches further
 * back: `"lifetime"` and `180` both mean "every retained call" (the last 90 days).
 */
const ANALYTICS_ENGINE_RETENTION_DAYS = 90;
/** A call's own row; `double5 = 1` marks a further entity's attribution row. */
const CALL_ROWS = "double5 = 0";

export function mcpUsageSince(window: McpUsageWindow): Date {
  const days =
    window === "lifetime"
      ? ANALYTICS_ENGINE_RETENTION_DAYS
      : Math.min(window, ANALYTICS_ENGINE_RETENTION_DAYS);
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

const surfaceLabels: Record<McpToolCallSurface, string> = {
  external_mcp: "External MCP",
  member_api: "Member API",
  in_app_agent: "In-app agent",
};

const surfaceLabel = (surface: string): string => {
  const parsed = mcpToolCallSurfaceSchema.safeParse(surface);
  return parsed.success ? surfaceLabels[parsed.data] : surface;
};

const clientLabel = (
  clientId: string | null,
  forwardedClient: string | null,
  clientNamesById: ReadonlyMap<string, string | null>,
): string => {
  const base =
    clientId === "cubby-agent"
      ? "Cubby in-app agent"
      : clientId
        ? (clientNamesById.get(clientId) ?? clientId)
        : "Unknown client";
  return forwardedClient ? `${base} · ${forwardedClient}` : base;
};

const lifetimeToolRowSchema = z.object({
  toolName: z.string(),
  release: z.string(),
  calls: analyticsCountSchema,
  firstUsedAt: analyticsTimestampSchema,
  lastUsedAt: analyticsTimestampSchema,
});

const periodToolRowSchema = z.object({
  toolName: z.string(),
  calls: analyticsCountSchema,
  successes: analyticsCountSchema,
  errors: analyticsCountSchema,
  input: analyticsCountSchema,
  refusal: analyticsCountSchema,
  failure: analyticsCountSchema,
});

const hourlyRowSchema = z.object({
  toolName: z.string(),
  hourBucket: analyticsTimestampSchema,
  success: analyticsCountSchema,
  error: analyticsCountSchema,
  total: analyticsCountSchema,
});

const toolUserRowSchema = z.object({
  toolName: z.string(),
  userId: z.string(),
  calls: analyticsCountSchema,
});

const toolClientRowSchema = z.object({
  toolName: z.string(),
  clientId: z.string(),
  forwardedClient: z.string().optional().default(""),
  calls: analyticsCountSchema,
});

const surfaceEntityRowSchema = z.object({
  surface: z.string(),
  entity: z.string(),
  attributionOnly: analyticsCountSchema,
  calls: analyticsCountSchema,
});

const errorGroupRowSchema = z.object({
  toolName: z.string(),
  action: z.string(),
  surface: z.string(),
  errorKind: z.string(),
  errorReason: z.string(),
  calls: analyticsCountSchema,
});

/** The dashboard lists at most this many error groups, largest first. */
const ERROR_GROUP_LIMIT = 100;

/** Analytics Engine stores an absent optional dimension as `""`. */
const blobOrNull = (value: string): string | null =>
  value.length > 0 ? value : null;

const activityRowSchema = z.object({
  timestamp: analyticsTimestampSchema,
  id: z.string(),
  toolName: z.string(),
  outcome: z.string(),
  action: z.string(),
  errorKind: z.string(),
  errorReason: z.string(),
  surface: z.string(),
  userId: z.string(),
  clientId: z.string(),
  forwardedClient: z.string().optional().default(""),
  entity: z.string(),
  release: z.string(),
  registeredAtCall: z.union([z.number(), z.string()]).transform(Number),
});

interface DirectoryMaps {
  usersById: Map<string, { id: string; name: string | null; email: string }>;
  clientNamesById: Map<string, string | null>;
}

interface McpUsageReadOptions extends AnalyticsEngineSqlOptions {
  loadDirectory?: () => Promise<{
    users: readonly { id: string; name: string | null; email: string }[];
    clients: readonly { clientId: string; name: string | null }[];
  }>;
}

async function loadDirectoryMaps(
  db: Database,
  options?: McpUsageReadOptions,
): Promise<DirectoryMaps> {
  if (options?.loadDirectory) {
    const { users, clients } = await options.loadDirectory();
    return {
      usersById: new Map(users.map((row) => [row.id, row])),
      clientNamesById: new Map(clients.map((row) => [row.clientId, row.name])),
    };
  }
  const drizzle = getDb(db);
  const [users, clients] = await Promise.all([
    drizzle
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user),
    drizzle
      .select({ clientId: oauthClient.clientId, name: oauthClient.name })
      .from(oauthClient),
  ]);
  return {
    usersById: new Map(users.map((row) => [row.id, row])),
    clientNamesById: new Map(clients.map((row) => [row.clientId, row.name])),
  };
}

interface McpUsageAggregateData {
  observationStartedAt: Date | null;
  lifetimeTools: Array<{
    toolName: string;
    calls: number;
    firstUsedAt: Date;
    lastUsedAt: Date;
    lastRelease: string;
  }>;
  periodTools: Array<{
    toolName: string;
    calls: number;
    successes: number;
    errors: number;
    input: number;
    refusal: number;
    failure: number;
  }>;
  daily: Array<{
    toolName: string;
    day: string;
    success: number;
    error: number;
    total: number;
  }>;
  toolUsers: Array<{
    toolName: string;
    id: string;
    name: string | null;
    email: string;
  }>;
  toolClients: Array<{
    toolName: string;
    id: string | null;
    name: string | null;
    forwardedClient: string | null;
  }>;
  userBreakdown: Array<{ key: string; label: string; count: number }>;
  clientBreakdown: Array<{ key: string; label: string; count: number }>;
  surfaceBreakdown: Array<{ key: string; label: string; count: number }>;
  entityBreakdown: Array<{ key: string; label: string; count: number }>;
  errorGroups: McpUsageDashboardOut["errorGroups"];
}

const emptyAggregateData = (): McpUsageAggregateData => ({
  observationStartedAt: null,
  lifetimeTools: [],
  periodTools: [],
  daily: [],
  toolUsers: [],
  toolClients: [],
  userBreakdown: [],
  clientBreakdown: [],
  surfaceBreakdown: [],
  entityBreakdown: [],
  errorGroups: [],
});

const hasAnalyticsToken = (options?: AnalyticsEngineSqlOptions): boolean => {
  const token =
    options?.token === undefined ? getCloudflareApiToken() : options.token;
  return Boolean(token);
};

interface McpUsageAggregateFilter {
  window: McpUsageWindow;
  /** Count only this surface's calls, lifetime rows included. */
  surface?: McpToolCallSurface;
}

function aggregateLifetimeTools(
  lifetimeRows: readonly z.infer<typeof lifetimeToolRowSchema>[],
) {
  let observationStartedAt: Date | null = null;
  const lifetimeByTool = new Map<
    string,
    {
      toolName: string;
      calls: number;
      firstUsedAt: Date;
      lastUsedAt: Date;
      lastRelease: string;
    }
  >();
  for (const row of lifetimeRows) {
    if (!observationStartedAt || row.firstUsedAt < observationStartedAt) {
      observationStartedAt = row.firstUsedAt;
    }
    const existing = lifetimeByTool.get(row.toolName);
    if (!existing) {
      lifetimeByTool.set(row.toolName, {
        toolName: row.toolName,
        calls: row.calls,
        firstUsedAt: row.firstUsedAt,
        lastUsedAt: row.lastUsedAt,
        lastRelease: row.release,
      });
      continue;
    }
    existing.calls += row.calls;
    if (row.firstUsedAt < existing.firstUsedAt) {
      existing.firstUsedAt = row.firstUsedAt;
    }
    if (
      row.lastUsedAt > existing.lastUsedAt ||
      (row.lastUsedAt.getTime() === existing.lastUsedAt.getTime() &&
        row.release > existing.lastRelease)
    ) {
      existing.lastUsedAt = row.lastUsedAt;
      existing.lastRelease = row.release;
    }
  }
  return { observationStartedAt, lifetimeTools: [...lifetimeByTool.values()] };
}

function aggregateDailyUsage(
  hourlyRows: readonly z.infer<typeof hourlyRowSchema>[],
) {
  // Bucket UTC hours into America/Los_Angeles calendar days in TS so DST
  // boundaries match the rest of Cubby's household-day reporting.
  const dailyMap = new Map<
    string,
    {
      toolName: string;
      day: string;
      success: number;
      error: number;
      total: number;
    }
  >();
  for (const row of hourlyRows) {
    const day = householdLocalDate(row.hourBucket);
    const key = `${row.toolName}\0${day}`;
    const existing = dailyMap.get(key);
    if (!existing) {
      dailyMap.set(key, {
        toolName: row.toolName,
        day,
        success: row.success,
        error: row.error,
        total: row.total,
      });
      continue;
    }
    existing.success += row.success;
    existing.error += row.error;
    existing.total += row.total;
  }
  return [...dailyMap.values()].sort(
    (a, b) =>
      a.day.localeCompare(b.day) || a.toolName.localeCompare(b.toolName),
  );
}

function aggregateUserUsage(
  toolUserRows: readonly z.infer<typeof toolUserRowSchema>[],
  directory: Awaited<ReturnType<typeof loadDirectoryMaps>>,
) {
  const userCounts = new Map<string, number>();
  const toolUsers: Array<{
    toolName: string;
    id: string;
    name: string | null;
    email: string;
  }> = [];
  for (const row of toolUserRows) {
    const member = directory.usersById.get(row.userId);
    toolUsers.push({
      toolName: row.toolName,
      id: row.userId,
      name: member?.name ?? null,
      email: member?.email ?? row.userId,
    });
    userCounts.set(row.userId, (userCounts.get(row.userId) ?? 0) + row.calls);
  }
  const userBreakdown = [...userCounts.entries()]
    .map(([id, count]) => {
      const member = directory.usersById.get(id);
      return {
        key: id,
        label: member?.name ?? member?.email ?? id,
        count,
      };
    })
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return { toolUsers, userBreakdown };
}

function aggregateClientUsage(
  toolClientRows: readonly z.infer<typeof toolClientRowSchema>[],
  directory: Awaited<ReturnType<typeof loadDirectoryMaps>>,
) {
  const clientCounts = new Map<
    string,
    { clientId: string | null; forwardedClient: string | null; count: number }
  >();
  const toolClients: Array<{
    toolName: string;
    id: string | null;
    name: string | null;
    forwardedClient: string | null;
  }> = [];
  for (const row of toolClientRows) {
    const clientId = blobOrNull(row.clientId);
    const forwardedClient = blobOrNull(row.forwardedClient);
    toolClients.push({
      toolName: row.toolName,
      id: clientId,
      name: clientId ? (directory.clientNamesById.get(clientId) ?? null) : null,
      forwardedClient,
    });
    const bucketKey = forwardedClient
      ? `${clientId ?? "unknown"}::${forwardedClient}`
      : (clientId ?? "unknown");
    const existing = clientCounts.get(bucketKey);
    if (existing) {
      existing.count += row.calls;
    } else {
      clientCounts.set(bucketKey, {
        clientId,
        forwardedClient,
        count: row.calls,
      });
    }
  }
  const clientBreakdown = [...clientCounts.entries()]
    .map(([key, entry]) => ({
      key,
      label: clientLabel(
        entry.clientId,
        entry.forwardedClient,
        directory.clientNamesById,
      ),
      count: entry.count,
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return { toolClients, clientBreakdown };
}

function aggregateSurfaceAndEntityUsage(
  surfaceEntityRows: readonly z.infer<typeof surfaceEntityRowSchema>[],
) {
  const surfaceCounts = new Map<string, number>();
  const entityCounts = new Map<string, number>();
  for (const row of surfaceEntityRows) {
    if (row.attributionOnly === 0) {
      surfaceCounts.set(
        row.surface,
        (surfaceCounts.get(row.surface) ?? 0) + row.calls,
      );
    }
    const entityKey = row.entity.length > 0 ? row.entity : unknownEntityKind;
    entityCounts.set(entityKey, (entityCounts.get(entityKey) ?? 0) + row.calls);
  }
  const surfaceBreakdown = [...surfaceCounts.entries()]
    .map(([key, count]) => ({
      key,
      label: surfaceLabel(key),
      count,
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const entityBreakdown = [...entityCounts.entries()]
    .map(([key, count]) => ({
      key,
      label: key === unknownEntityKind ? "Unattributed" : key,
      count,
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return { surfaceBreakdown, entityBreakdown };
}

function aggregateErrorGroups(
  errorGroupRows: readonly z.infer<typeof errorGroupRowSchema>[],
) {
  return errorGroupRows
    .flatMap((row) => {
      const surface = mcpToolCallSurfaceSchema.safeParse(row.surface);
      if (!surface.success) return [];
      const errorKind = mcpToolErrorKind.safeParse(row.errorKind);
      return [
        {
          toolName: row.toolName,
          action: blobOrNull(row.action),
          surface: surface.data,
          errorKind: errorKind.success ? errorKind.data : null,
          errorReason: blobOrNull(row.errorReason),
          count: row.calls,
        },
      ];
    })
    .sort(
      (a, b) =>
        b.count - a.count ||
        a.toolName.localeCompare(b.toolName) ||
        (a.action ?? "").localeCompare(b.action ?? ""),
    );
}

export async function getMcpUsageAggregateData(
  db: Database,
  filter: McpUsageAggregateFilter,
  options?: McpUsageReadOptions,
): Promise<McpUsageAggregateData> {
  if (!hasAnalyticsToken(options)) {
    return emptyAggregateData();
  }

  const dataset = datasetName(options);
  const indexFilter = [
    `index1 = ${sqlStringLiteral(TELEMETRY_EVENT_INDEX.mcpToolCall)}`,
    ...(filter.surface ? [`blob5 = ${sqlStringLiteral(filter.surface)}`] : []),
  ].join(" AND ");
  const since = mcpUsageSince(filter.window);
  const periodWhere = `${indexFilter} AND timestamp >= ${sqlDateTimeLiteral(since)}`;
  // A mixed-entity call's further entities count in the entity breakdown only.
  const callsWhere = `${periodWhere} AND ${CALL_ROWS}`;

  const successLiteral = sqlStringLiteral(
    mcpToolCallOutcomeSchema.enum.success,
  );
  const errorLiteral = sqlStringLiteral(mcpToolCallOutcomeSchema.enum.error);
  const inputLiteral = sqlStringLiteral(mcpToolErrorKind.enum.input);
  const refusalLiteral = sqlStringLiteral(mcpToolErrorKind.enum.refusal);
  const failureLiteral = sqlStringLiteral(mcpToolErrorKind.enum.failure);

  const [
    lifetimeRows,
    periodToolRows,
    hourlyRows,
    toolUserRows,
    toolClientRows,
    surfaceEntityRows,
    errorGroupRows,
    directory,
  ] = await Promise.all([
    queryAnalyticsEngineSql(
      `SELECT
        blob2 AS toolName,
        blob10 AS release,
        SUM(_sample_interval) AS calls,
        MIN(timestamp) AS firstUsedAt,
        MAX(timestamp) AS lastUsedAt
      FROM ${dataset}
      WHERE ${indexFilter} AND ${CALL_ROWS}
      GROUP BY toolName, release`,
      lifetimeToolRowSchema,
      options,
    ),
    queryAnalyticsEngineSql(
      `SELECT
        blob2 AS toolName,
        SUM(_sample_interval) AS calls,
        SUM(IF(blob3 = ${successLiteral}, _sample_interval, 0)) AS successes,
        SUM(IF(blob3 = ${errorLiteral}, _sample_interval, 0)) AS errors,
        SUM(IF(blob4 = ${inputLiteral}, _sample_interval, 0)) AS input,
        SUM(IF(blob4 = ${refusalLiteral}, _sample_interval, 0)) AS refusal,
        SUM(IF(blob4 = ${failureLiteral}, _sample_interval, 0)) AS failure
      FROM ${dataset}
      WHERE ${callsWhere}
      GROUP BY toolName`,
      periodToolRowSchema,
      options,
    ),
    queryAnalyticsEngineSql(
      `SELECT
        blob2 AS toolName,
        toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hourBucket,
        SUM(IF(blob3 = ${successLiteral}, _sample_interval, 0)) AS success,
        SUM(IF(blob3 = ${errorLiteral}, _sample_interval, 0)) AS error,
        SUM(_sample_interval) AS total
      FROM ${dataset}
      WHERE ${callsWhere}
      GROUP BY toolName, hourBucket
      ORDER BY hourBucket ASC`,
      hourlyRowSchema,
      options,
    ),
    queryAnalyticsEngineSql(
      `SELECT
        blob2 AS toolName,
        blob6 AS userId,
        SUM(_sample_interval) AS calls
      FROM ${dataset}
      WHERE ${callsWhere}
      GROUP BY toolName, userId`,
      toolUserRowSchema,
      options,
    ),
    queryAnalyticsEngineSql(
      `SELECT
        blob2 AS toolName,
        blob7 AS clientId,
        blob13 AS forwardedClient,
        SUM(_sample_interval) AS calls
      FROM ${dataset}
      WHERE ${callsWhere}
      GROUP BY toolName, clientId, forwardedClient`,
      toolClientRowSchema,
      options,
    ),
    queryAnalyticsEngineSql(
      `SELECT
        blob5 AS surface,
        blob8 AS entity,
        double5 AS attributionOnly,
        SUM(_sample_interval) AS calls
      FROM ${dataset}
      WHERE ${periodWhere}
      GROUP BY surface, entity, attributionOnly`,
      surfaceEntityRowSchema,
      options,
    ),
    queryAnalyticsEngineSql(
      `SELECT
        blob2 AS toolName,
        blob9 AS action,
        blob5 AS surface,
        blob4 AS errorKind,
        blob12 AS errorReason,
        SUM(_sample_interval) AS calls
      FROM ${dataset}
      WHERE ${callsWhere} AND blob3 = ${errorLiteral}
      GROUP BY toolName, action, surface, errorKind, errorReason
      ORDER BY calls DESC
      LIMIT ${ERROR_GROUP_LIMIT}`,
      errorGroupRowSchema,
      options,
    ),
    loadDirectoryMaps(db, options),
  ]);

  if (
    !lifetimeRows ||
    !periodToolRows ||
    !hourlyRows ||
    !toolUserRows ||
    !toolClientRows ||
    !surfaceEntityRows ||
    !errorGroupRows
  ) {
    return emptyAggregateData();
  }

  const { observationStartedAt, lifetimeTools } =
    aggregateLifetimeTools(lifetimeRows);
  const { toolUsers, userBreakdown } = aggregateUserUsage(
    toolUserRows,
    directory,
  );
  const { toolClients, clientBreakdown } = aggregateClientUsage(
    toolClientRows,
    directory,
  );
  const { surfaceBreakdown, entityBreakdown } =
    aggregateSurfaceAndEntityUsage(surfaceEntityRows);

  return {
    observationStartedAt,
    lifetimeTools,
    periodTools: periodToolRows,
    daily: aggregateDailyUsage(hourlyRows),
    toolUsers,
    toolClients,
    userBreakdown,
    clientBreakdown,
    surfaceBreakdown,
    entityBreakdown,
    errorGroups: aggregateErrorGroups(errorGroupRows),
  };
}

const CURSOR_PREFIX = "v1.";

interface McpUsageCursor {
  occurredAt: Date;
  id: string;
}

const mcpUsageCursor = jsonCursor(
  z.object({ occurredAt: z.iso.datetime(), id: z.string() }),
  { prefix: CURSOR_PREFIX, invalid: "Invalid MCP usage cursor" },
);

const encodeCursor = (row: McpUsageCursor) =>
  mcpUsageCursor.encode({
    occurredAt: row.occurredAt.toISOString(),
    id: row.id,
  });

function decodeCursor(cursor: string): McpUsageCursor {
  const parsed = mcpUsageCursor.decode(cursor);
  return { occurredAt: new Date(parsed.occurredAt), id: parsed.id };
}

export async function listMcpUsageActivity(
  db: Database,
  input: {
    window: McpUsageWindow;
    toolName?: string;
    userId?: string;
    clientId?: string | null;
    forwardedClient?: string;
    surface?: McpToolCallSurface;
    outcome?: McpToolCallOutcome;
    action?: string;
    errorKind?: McpToolErrorKind;
    errorReason?: string;
    entity?: Entity;
    cursor?: string;
    limit: number;
  },
  options?: McpUsageReadOptions,
): Promise<McpUsageActivityOut> {
  if (!hasAnalyticsToken(options)) {
    return { entries: [], nextCursor: null };
  }

  const dataset = datasetName(options);
  const conditions: string[] = [
    `index1 = ${sqlStringLiteral(TELEMETRY_EVENT_INDEX.mcpToolCall)}`,
  ];
  conditions.push(
    `timestamp >= ${sqlDateTimeLiteral(mcpUsageSince(input.window))}`,
  );
  if (input.toolName) {
    conditions.push(`blob2 = ${sqlStringLiteral(input.toolName)}`);
  }
  // An entity filter also finds the calls that touched it as a further entity.
  if (input.entity) {
    conditions.push(`blob8 = ${sqlStringLiteral(input.entity)}`);
  } else {
    conditions.push(CALL_ROWS);
  }
  if (input.userId) {
    conditions.push(
      `blob6 = ${sqlStringLiteral(parseInput(userId, input.userId))}`,
    );
  }
  if (input.clientId !== undefined) {
    conditions.push(`blob7 = ${sqlStringLiteral(input.clientId ?? "")}`);
  }
  if (input.forwardedClient !== undefined) {
    conditions.push(`blob13 = ${sqlStringLiteral(input.forwardedClient)}`);
  }
  if (input.surface) {
    conditions.push(`blob5 = ${sqlStringLiteral(input.surface)}`);
  }
  if (input.outcome) {
    conditions.push(`blob3 = ${sqlStringLiteral(input.outcome)}`);
  }
  if (input.action) {
    conditions.push(`blob9 = ${sqlStringLiteral(input.action)}`);
  }
  if (input.errorKind) {
    conditions.push(`blob4 = ${sqlStringLiteral(input.errorKind)}`);
  }
  if (input.errorReason) {
    conditions.push(`blob12 = ${sqlStringLiteral(input.errorReason)}`);
  }
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor);
    const cursorTime = sqlDateTimeLiteral(cursor.occurredAt);
    const cursorId = sqlStringLiteral(cursor.id);
    conditions.push(
      `(timestamp < ${cursorTime} OR (timestamp = ${cursorTime} AND blob1 < ${cursorId}))`,
    );
  }

  const limit = Math.max(1, Math.min(100, Math.floor(input.limit)));
  const [rows, directory] = await Promise.all([
    queryAnalyticsEngineSql(
      `SELECT
        timestamp,
        blob1 AS id,
        blob2 AS toolName,
        blob3 AS outcome,
        blob4 AS errorKind,
        blob5 AS surface,
        blob6 AS userId,
        blob7 AS clientId,
        blob8 AS entity,
        blob9 AS action,
        blob10 AS release,
        blob12 AS errorReason,
        blob13 AS forwardedClient,
        double1 AS registeredAtCall
      FROM ${dataset}
      WHERE ${conditions.join(" AND ")}
      ORDER BY timestamp DESC, id DESC
      LIMIT ${limit + 1}`,
      activityRowSchema,
      options,
    ),
    loadDirectoryMaps(db, options),
  ]);

  if (!rows) {
    return { entries: [], nextCursor: null };
  }

  const page = rows.slice(0, limit);
  const entries: McpUsageActivityOut["entries"] = [];
  for (const row of page) {
    const parsedId = z.uuid().safeParse(row.id);
    const parsedOutcome = mcpToolCallOutcomeSchema.safeParse(row.outcome);
    const parsedSurface = mcpToolCallSurfaceSchema.safeParse(row.surface);
    if (!parsedId.success || !parsedOutcome.success || !parsedSurface.success) {
      continue;
    }
    const parsedEntity =
      row.entity.length > 0 ? entitySchema.safeParse(row.entity) : null;
    const member = directory.usersById.get(row.userId);
    const clientId = blobOrNull(row.clientId);
    entries.push({
      id: parsedId.data,
      toolName: row.toolName,
      outcome: parsedOutcome.data,
      action: blobOrNull(row.action),
      errorKind: mcpToolErrorKind.safeParse(row.errorKind).data ?? null,
      errorReason: blobOrNull(row.errorReason),
      registeredAtCall: row.registeredAtCall >= 0.5,
      surface: parsedSurface.data,
      entity: parsedEntity?.success ? parsedEntity.data : null,
      release: row.release || "unknown",
      occurredAt: row.timestamp,
      ingestedAt: row.timestamp,
      user: {
        id: row.userId,
        name: member?.name ?? null,
        email: member?.email ?? row.userId,
      },
      client: {
        id: clientId,
        name: clientId
          ? (directory.clientNamesById.get(clientId) ?? null)
          : null,
        forwardedClient: blobOrNull(row.forwardedClient),
      },
    });
  }

  // Advance over rows from older or newer deployments even if none of them
  // can be represented in this version's activity response.
  const last = page.at(-1);
  return {
    entries,
    nextCursor:
      rows.length > limit && last
        ? encodeCursor({ occurredAt: last.timestamp, id: last.id })
        : null,
  };
}
