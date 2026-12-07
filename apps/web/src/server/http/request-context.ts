import {
  type ActorContext,
  type AuditChannel,
  buildActorContext,
} from "@cubby/schemas/context";
import {
  type DeviceId,
  parseEntityId,
  type RunId,
  type UserId,
  userId,
} from "@cubby/schemas/identifiers";
import type { SpanAttr } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";

import { STRONG_READ_HEADER } from "~/lib/read-consistency";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { boundedStaleDb, db } from "~/server/db";
import { readMemberMarker } from "~/server/db/freshness/member-marker";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decideReadConsistency,
  type ReadConsistencyDecision,
} from "~/server/db/read-consistency";
import type { ExpenseLineRoleClassifier } from "~/server/domains/expense/repo/line-role-classifier";
import { callCompanionDoorbell } from "~/server/domains/image-processing/repo/companion-doorbell";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import type { UpcLookupService } from "~/server/domains/product/service/upc-lookup";
import type { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import type { AvailabilityService } from "~/server/domains/recipe/service/availability.service";
import type { USDAService } from "~/server/domains/usda-food/service/usda.service";
import type { UsdaReleaseRpc } from "~/server/domains/usda-release/operations/rpc";
import { createAppError } from "~/server/errors/app-error";
// Static on purpose: importing auth lazily inside a Worker request left the
// purchase agent's MCP tool calls unanswered (#2536).
import { getAuth } from "~/server/http/auth";
import { deferredService } from "~/server/http/deferred-service";
import { memoizeInRequest } from "~/server/http/request-memo";
import type { RequestOrigin } from "~/server/http/workload";
import { annotateActiveSpan } from "~/server/observability/tracing";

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
    },
  };
};

export const buildCrudServices = (
  database: Database,
  opts?: { usdaRelease?: UsdaReleaseRpc },
) => {
  // Built on first use: the client's SDK would otherwise load into every
  // request, and most requests never call USDA.
  const usdaClient = deferredService<USDAClient>(
    async () =>
      new (await import("~/server/clients/usda")).USDAClient(
        opts?.usdaRelease ??
          (
            await import("~/server/domains/usda-release/service/client")
          ).requestUsdaRelease(),
      ),
    () => ({}),
  );
  return {
    db: database,
    usdaClient,
    ...deferredRequestServices(database, usdaClient),
  };
};

export type RequestActor = {
  agentId?: string;
  generation?: string;
  userId: UserId;
  sessionId: string | null;
  channel: AuditChannel;
  /** The MCP OAuth client (JWT `azp`). */
  oauthClientId?: string | null;
  /** A run the credential is scoped to, e.g. the agent's delegation token. */
  runId?: RunId | null;
};

/**
 * The Apple install behind `X-Cubby-Device`; null for unknown or absent. Only
 * endpoints that can short-circuit in the companion doorbell check its device
 * cache; other requests already query PostgreSQL, and calling a hibernated
 * Durable Object adds ~2 s of cold-wake latency after brief idle gaps.
 */
async function resolveRequestDevice(
  database: Database,
  headers: Headers,
  preferDoorbellDeviceCache = false,
): Promise<DeviceId | null> {
  const installationId = headers.get("x-cubby-device")?.trim().toLowerCase();
  if (!installationId) return null;
  if (preferDoorbellDeviceCache) {
    const cached = await callCompanionDoorbell(
      "getCachedDeviceId",
      (doorbell) => doorbell.getCachedDeviceId(installationId),
    );
    if (cached) return parseEntityId("device", cached);
  }
  const result = await getDb(database).execute<{ id: string }>(sql`
    SELECT d.id
    FROM "Device" d
    WHERE d."installationId" = ${installationId}
      AND ${notDeleted("d")}
    LIMIT 1
  `);
  const id = result.rows[0]?.id;
  return id ? parseEntityId("device", id) : null;
}

export type { CurrentParty } from "~/server/domains/ledger-party/repo/current-member-party";

/** Resolve the authenticated member's claimed ledger party at use time. */
export const currentParty = (
  database: Database,
  authenticatedUserId: UserId,
) => {
  const read = () =>
    currentMemberLedgerParty(database, { userId: authenticatedUserId });
  // Transaction-bound handles must see their own uncommitted changes.
  if (database !== db && database !== boundedStaleDb) return read();
  const role = database === db ? "strong" : "bounded-stale";
  return memoizeInRequest(`currentParty:${role}:${authenticatedUserId}`, read);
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
  const readConsistency: ReadConsistencyDecision = {
    consistency: "strong",
    reason: "authoritative-operation",
  };

  const deviceId = await resolveRequestDevice(
    crudServices.db,
    opts.headers,
    preferDoorbellDeviceCache,
  );
  if (opts.actor) {
    const {
      userId,
      sessionId,
      channel,
      oauthClientId,
      runId,
      agentId,
      generation,
    } = opts.actor;
    const requestOrigin: RequestOrigin =
      channel === "mcp" ? "mcp" : channel === "web" ? "ui" : "api";
    const actorContext = buildActorContext(userId, channel, {
      agentId,
      generation,
      oauthClientId,
      deviceId,
      runId,
    });
    crudServices.upcLookupClient.bindActorContext(actorContext);
    annotateActiveSpan(actorSpanAttributes(sessionId, actorContext));
    return {
      ...crudServices,
      readConsistency,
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

  const requestOrigin: RequestOrigin = "ui";
  const sessionId = betterSession?.session?.id ?? null;
  const actorContext = authenticatedUserId
    ? buildActorContext(authenticatedUserId, "web", { deviceId })
    : null;
  if (actorContext) crudServices.upcLookupClient.bindActorContext(actorContext);
  if (actorContext)
    annotateActiveSpan(actorSpanAttributes(sessionId, actorContext));
  return {
    ...crudServices,
    readConsistency,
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

export interface DatabaseReadRouting {
  cachedDb: Database;
  readMarker: typeof readMemberMarker;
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

/** Resolve per logical operation without a household freshness RPC. */
export async function selectOperationContext<
  Context extends ReturnType<typeof requireActor>,
>(
  context: Context,
  policy: "context" | "strong" | "shell-badge",
  routing: DatabaseReadRouting = {
    // Only the root request handle has a cached peer. A scoped transaction
    // or injected database must never escape to another database's pool.
    cachedDb: context.db === db ? boundedStaleDb : context.db,
    readMarker: readMemberMarker,
  },
): Promise<Context> {
  const readConsistency: ReadConsistencyDecision =
    policy === "strong"
      ? { consistency: "strong", reason: "authoritative-operation" }
      : decideReadConsistency({
          boundedStaleAvailable: routing.cachedDb !== context.db,
          browser:
            context.requestOrigin === "ui" &&
            context.actorContext.channel === "web",
          marker: await routing.readMarker(context.headers, context.auth),
          shellBadge: policy === "shell-badge",
          forceStrong: context.headers.get(STRONG_READ_HEADER) === "strong",
        });
  const selected =
    readConsistency.consistency === "bounded-stale"
      ? routing.cachedDb
      : context.db;
  return {
    ...context,
    db: selected,
    currentParty:
      selected === context.db
        ? context.currentParty
        : () => currentParty(selected, context.auth.userId),
    readConsistency,
    services: {
      ...context.services,
      ...deferredRequestServices(selected, context.usdaClient).services,
    },
  };
}

export type AuthenticatedRequestContext = ReturnType<typeof requireActor>;
