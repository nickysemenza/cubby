import {
  type ActorContext,
  type AuditChannel,
  buildActorContext,
} from "@cubby/schemas/context";
import {
  type DeviceId,
  type DeviceInstallId,
  parseEntityId,
  type RunId,
  type UserId,
  userId,
} from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import type { ExpenseLineRoleClassifier } from "~/domains/expense/server/repo/line-role-classifier";
import { callCompanionDoorbell } from "~/domains/image-processing/server/repo/companion-doorbell";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import type { UpcLookupService } from "~/domains/product/server/service/upc-lookup";
import type { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import type { AvailabilityService } from "~/domains/recipe/server/service/availability.service";
import type { parseIngredientLinesHybrid } from "~/domains/recipe/server/service/hybrid-ingredient-parser";
import type { USDAService } from "~/domains/usda-food/server/service/usda.service";
import type { UsdaReleaseRpc } from "~/domains/usda-release/server/operations/rpc";
import { afterResponse } from "~/server/cf-env";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { db } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { createAppError } from "~/server/errors/app-error";
// Static on purpose: importing auth lazily inside a Worker request left the
// purchase agent's MCP tool calls unanswered (#2536).
import { getAuth } from "~/server/http/auth";
import { deferredService } from "~/server/http/deferred-service";
import { memoizeInRequest } from "~/server/http/request-memo";
import type { RequestOrigin } from "~/server/http/workload";
import { createLogger } from "~/server/observability/log";
import type { SpanAttr } from "~/server/observability/span";
import { annotateActiveSpan } from "~/server/observability/tracing";

const requestContextLog = createLogger("request-context");

const deferredRecipeCosting = (
  load: () => Promise<RecipeCostingService>,
  database: Database,
): RecipeCostingService =>
  deferredService(load, (loaded) => ({
    database,
    bindTo: (selected) =>
      deferredRecipeCosting(
        async () => (await loaded()).bindTo(selected),
        selected,
      ),
  }));

const deferredUpcLookup = (
  load: () => Promise<UpcLookupService>,
): UpcLookupService => {
  let boundActor: ActorContext | null = null;
  let loadedInstance: UpcLookupService | null = null;
  const resolve = async () => {
    const service = await load();
    loadedInstance = service;
    if (boundActor) service.bindActorContext(boundActor);
    return service;
  };
  const proxy: UpcLookupService = deferredService(resolve, () => ({
    bindActorContext: (actor: ActorContext) => {
      boundActor = actor;
      loadedInstance?.bindActorContext(actor);
      return proxy;
    },
  }));
  return proxy;
};

const deferredRequestServices = (
  database: Database,
  usdaClient: USDAClient,
) => {
  let pending:
    | Promise<import("./request-services").RequestServices>
    | undefined;
  const loaded = () =>
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- request services load on first use, not on every request.
    (pending ??= import("./request-services").then((module) =>
      module.buildRequestServices(database, usdaClient),
    ));
  return {
    upcLookupClient: deferredUpcLookup(
      async () => (await loaded()).upcLookupClient,
    ),
    usdaService: deferredService<USDAService>(
      async () => (await loaded()).usdaService,
      () => ({}),
    ),
    services: {
      availability: deferredService<AvailabilityService>(
        async () => (await loaded()).services.availability,
        () => ({}),
      ),
      recipeCosting: deferredRecipeCosting(
        async () => (await loaded()).services.recipeCosting,
        database,
      ),
      expenseLineRole: (async (db, actor, evidence) =>
        (await loaded()).services.expenseLineRole(
          db,
          actor,
          evidence,
        )) satisfies ExpenseLineRoleClassifier,
      parseIngredientLinesHybrid: (async (rawLines, options) =>
        (await loaded()).services.parseIngredientLinesHybrid(
          rawLines,
          options,
        )) satisfies typeof parseIngredientLinesHybrid,
    },
  };
};

export const buildCrudServices = (
  database: Database,
  opts?: { usdaRelease?: UsdaReleaseRpc },
) => {
  // Built on first use: the client's SDK would otherwise load into every
  // request, and most requests never call USDA.
  /* oxlint-disable cubby/no-arbitrary-dynamic-import -- the USDA SDK loads only for requests that call USDA. */
  const usdaClient = deferredService<USDAClient>(
    async () =>
      new (await import("~/server/clients/usda")).USDAClient(
        opts?.usdaRelease ??
          (
            await import("~/domains/usda-release/server/service/client")
          ).requestUsdaRelease(),
      ),
    () => ({}),
  );
  /* oxlint-enable cubby/no-arbitrary-dynamic-import */
  return {
    db: database,
    usdaClient,
    ...deferredRequestServices(database, usdaClient),
  };
};

export type RequestActor = {
  writeSource?: ActorContext["writeSource"];
  agentId?: string;
  generation?: string;
  userId: UserId;
  sessionId: string | null;
  channel: AuditChannel;
  /** The MCP OAuth client (JWT `azp`). */
  oauthClientId?: string | null;
  /** The app name an MCP client reported: an untrusted label, never authority. */
  clientName?: string | null;
  /** A run the credential is scoped to, e.g. the agent's delegation token. */
  runId?: RunId | null;
};

type ResolvedRequestDevice = {
  deviceId: DeviceId | null;
  deviceInstallId: DeviceInstallId | null;
};

const DEVICE_LAST_SEEN_THROTTLE_MS = 5 * 60_000;
const MAX_RECENT_DEVICE_BUMPS = 256;
/**
 * In-isolate suppression for concurrent or rapid requests while a device's
 * `lastSeenAt` is stale. The authoritative `SELECT` still runs on every
 * request; only duplicate `afterResponse` UPDATEs within the 5-minute throttle
 * window are suppressed.
 */
const recentDeviceLastSeenBumps = new Map<DeviceInstallId, number>();

function rememberDeviceLastSeenBump(
  deviceInstallId: DeviceInstallId,
  nowMs: number,
): void {
  if (recentDeviceLastSeenBumps.size >= MAX_RECENT_DEVICE_BUMPS) {
    const oldest = recentDeviceLastSeenBumps.keys().next().value;
    if (oldest !== undefined) recentDeviceLastSeenBumps.delete(oldest);
  }
  recentDeviceLastSeenBumps.set(deviceInstallId, nowMs);
}

function shouldScheduleDeviceLastSeenBump(
  deviceInstallId: DeviceInstallId,
  nowMs: number,
): boolean {
  const previous = recentDeviceLastSeenBumps.get(deviceInstallId);
  if (
    previous !== undefined &&
    nowMs >= previous &&
    nowMs - previous < DEVICE_LAST_SEEN_THROTTLE_MS
  ) {
    return false;
  }
  rememberDeviceLastSeenBump(deviceInstallId, nowMs);
  return true;
}

function parseLastSeenMs(
  value: Date | string | null | undefined,
): number | null {
  if (value == null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/u.test(value)
    ? value
    : `${value.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

export function isDeviceLastSeenStale(
  lastSeenAt: Date | string | null | undefined,
  nowMs = Date.now(),
): boolean {
  const seenMs = parseLastSeenMs(lastSeenAt);
  return seenMs === null || nowMs - seenMs >= DEVICE_LAST_SEEN_THROTTLE_MS;
}

/**
 * The Apple Device + DeviceInstall behind `X-Cubby-Device`; nulls for unknown
 * or absent. Only endpoints that can short-circuit in the companion doorbell
 * check its device cache; other requests already query PostgreSQL, and calling
 * a hibernated Durable Object adds ~2 s of cold-wake latency after brief idle
 * gaps.
 *
 * The lookup always runs as an authoritative plain `SELECT`. When
 * `bumpLastSeen` is true and `lastSeenAt` is null or older than 5 minutes,
 * `DeviceInstall.lastSeenAt` is bumped asynchronously via `afterResponse` (with
 * in-isolate duplicate-write suppression inside the 5-minute window) so Apple
 * reads never open a write CTE inline.
 */
export async function resolveRequestDevice(
  database: Database,
  headers: Headers,
  options: {
    preferDoorbellDeviceCache?: boolean;
    bumpLastSeen?: boolean;
    now?: Date;
  } = {},
): Promise<ResolvedRequestDevice> {
  const installationId = headers.get("x-cubby-device")?.trim().toLowerCase();
  if (!installationId) return { deviceId: null, deviceInstallId: null };
  if (options.preferDoorbellDeviceCache) {
    const cached = await callCompanionDoorbell("getCachedDevice", (doorbell) =>
      doorbell.getCachedDevice(installationId),
    );
    if (cached) {
      return {
        deviceId: parseEntityId("device", cached.deviceId),
        deviceInstallId: parseEntityId("deviceInstall", cached.deviceInstallId),
      };
    }
  }
  const result = await getDb(database).execute<{
    deviceId: string;
    deviceInstallId: string;
    lastSeenAt: Date | string | null;
  }>(sql`
    SELECT
      di.id AS "deviceInstallId",
      d.id AS "deviceId",
      di."lastSeenAt" AS "lastSeenAt"
    FROM "DeviceInstall" di
    INNER JOIN "Device" d ON d.id = di."deviceId"
    WHERE di."installationId" = ${installationId}
      AND ${notDeleted("di")}
      AND ${notDeleted("d")}
    LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return { deviceId: null, deviceInstallId: null };

  const deviceId = parseEntityId("device", row.deviceId);
  const deviceInstallId = parseEntityId("deviceInstall", row.deviceInstallId);
  const nowMs = options.now?.getTime() ?? Date.now();

  if (
    options.bumpLastSeen &&
    isDeviceLastSeenStale(row.lastSeenAt, nowMs) &&
    shouldScheduleDeviceLastSeenBump(deviceInstallId, nowMs)
  ) {
    await afterResponse(async () => {
      try {
        await getDb(database).execute(sql`
          UPDATE "DeviceInstall" di
          SET "lastSeenAt" = now()
          WHERE di.id = ${deviceInstallId}
            AND ${notDeleted("di")}
            AND (
              di."lastSeenAt" IS NULL OR di."lastSeenAt" <=
                now() - ${DEVICE_LAST_SEEN_THROTTLE_MS}::double precision * interval '1 millisecond'
            )
        `);
      } catch (error) {
        if (recentDeviceLastSeenBumps.get(deviceInstallId) === nowMs) {
          recentDeviceLastSeenBumps.delete(deviceInstallId);
        }
        requestContextLog.warn("device lastSeenAt touch failed", {
          deviceInstallId,
          error: String(error),
        });
      }
    });
  }

  return { deviceId, deviceInstallId };
}

export type { CurrentParty } from "~/domains/ledger-party/server/repo/current-member-party";

/** Resolve the authenticated member's claimed ledger party at use time. */
export const currentParty = (
  database: Database,
  authenticatedUserId: UserId,
) => {
  const read = () =>
    currentMemberLedgerParty(database, { userId: authenticatedUserId });
  // Transaction-bound handles must see their own uncommitted changes.
  if (database !== db) return read();
  return memoizeInRequest(`currentParty:${authenticatedUserId}`, read);
};

/**
 * Trace attributes naming the actor. The active span when the context is built
 * may be a short authentication span, so operation spans that reuse a context
 * apply these again themselves.
 */
export const actorSpanAttributes = (
  sessionId: string | null,
  actor: ActorContext,
) =>
  ({
    "user.id": actor.userId,
    "session.id": sessionId ?? undefined,
    "cubby.auth.channel": actor.channel,
    "cubby.auth.oauth_client_id": actor.oauthClientId ?? undefined,
    "cubby.run.id": actor.runId ?? undefined,
    "cubby.device.id": actor.deviceId ?? undefined,
    "cubby.device.install_id": actor.deviceInstallId ?? undefined,
  }) satisfies Record<string, SpanAttr>;

export const createRequestContext = async ({
  preferDoorbellDeviceCache,
  ...opts
}: {
  headers: Headers;
  actor?: RequestActor;
  preferDoorbellDeviceCache?: boolean;
}) => {
  const crudServices = buildCrudServices(db);

  if (opts.actor) {
    const { deviceId, deviceInstallId } = await resolveRequestDevice(
      crudServices.db,
      opts.headers,
      {
        preferDoorbellDeviceCache,
        bumpLastSeen: !preferDoorbellDeviceCache,
      },
    );
    const {
      userId,
      sessionId,
      channel,
      oauthClientId,
      clientName,
      runId,
      agentId,
      generation,
    } = opts.actor;
    const requestOrigin: RequestOrigin =
      channel === "mcp" ? "mcp" : channel === "web" ? "ui" : "api";
    const actorContext = buildActorContext(userId, channel, {
      writeSource: opts.actor.writeSource,
      agentId,
      generation,
      oauthClientId,
      clientName,
      deviceId,
      deviceInstallId,
      runId,
    });
    crudServices.upcLookupClient.bindActorContext(actorContext);
    annotateActiveSpan(actorSpanAttributes(sessionId, actorContext));
    return {
      ...crudServices,
      auth: { userId, sessionId },
      currentParty: () => currentParty(crudServices.db, userId),
      actorContext,
      requestOrigin,
      ...opts,
    };
  }

  const betterSession = await getAuth().api.getSession({
    headers: opts.headers,
  });
  const authenticatedUserId = betterSession?.user?.id
    ? userId.parse(betterSession.user.id)
    : null;
  const { deviceId, deviceInstallId } = await resolveRequestDevice(
    crudServices.db,
    opts.headers,
    {
      preferDoorbellDeviceCache,
      bumpLastSeen: authenticatedUserId !== null && !preferDoorbellDeviceCache,
    },
  );

  const requestOrigin: RequestOrigin = "ui";
  const sessionId = betterSession?.session?.id ?? null;
  const actorContext = authenticatedUserId
    ? buildActorContext(authenticatedUserId, "web", {
        deviceId,
        deviceInstallId,
      })
    : null;
  if (actorContext) crudServices.upcLookupClient.bindActorContext(actorContext);
  if (actorContext)
    annotateActiveSpan(actorSpanAttributes(sessionId, actorContext));
  return {
    ...crudServices,
    auth: { userId: authenticatedUserId, sessionId },
    currentParty: authenticatedUserId
      ? () => currentParty(crudServices.db, authenticatedUserId)
      : null,
    actorContext,
    requestOrigin,
    ...opts,
  };
};

type RequestContext = Awaited<ReturnType<typeof createRequestContext>>;

export function requireActor(context: RequestContext) {
  if (!context.auth.userId || !context.actorContext || !context.currentParty) {
    throw createAppError("UNAUTHORIZED", "Actor context required");
  }
  const { userId: actorUserId } = context.auth;
  return {
    ...context,
    auth: { ...context.auth, userId: actorUserId },
    actorContext: context.actorContext,
    currentParty: context.currentParty,
  };
}

/** Bind every database-backed member lookup to the transaction that owns the write. */
export function bindWriteContext(
  context: AuthenticatedRequestContext,
  database: Database,
) {
  if (database === context.db) return context;
  const requestServices = deferredRequestServices(database, context.usdaClient);
  return {
    ...context,
    db: database,
    ...requestServices,
    upcLookupClient: requestServices.upcLookupClient.bindActorContext(
      context.actorContext,
    ),
    currentParty: () => currentParty(database, context.auth.userId),
  };
}

export type AuthenticatedRequestContext = ReturnType<typeof requireActor>;
