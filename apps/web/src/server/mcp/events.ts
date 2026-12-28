import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { runPurpose } from "@cubby/schemas/purchase-import";
import {
  EventsError,
  EventsExtension,
  type CheckContext,
  type EventResult,
} from "@modelcontextprotocol/server/ext/events";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { getDb } from "~/server/db/helpers/core";
import {
  ledgerParty,
  needsYouQuestion,
  purchase,
  qualitySnapshot,
  run as runTable,
  shipment,
  shipmentReadSnapshot,
} from "~/server/db/schema";
import { needsYouQuestionUrgency } from "~/server/db/tables/needs-you";
import { loadQuestionHooks } from "~/server/entity-kernel/plugins";
import type { Principal } from "~/server/http/authenticate";
import { createLogger } from "~/server/observability/log";

import { readDirectMemberPrincipal } from "./principal-context";

const log = createLogger("MCP events");

const DEFAULT_POLL_LIMIT = 100;
const MAX_POLL_LIMIT = 200;
const POLL_SUBSCRIPTION_TTL_MS = 60_000;
const DEFAULT_NEXT_POLL_MS = 30_000;

const FINISHED_RUN_STATUSES = [
  "completed",
  "cancelled",
  "failed",
  "dispatch_failed",
] as const;

const BLOCKED_RUN_STATUSES = [
  "failed",
  "dispatch_failed",
  "paused_auth",
] as const;

const eventCursorSchema = z.strictObject({
  v: z.literal(1),
  /** Event stream name; refuses cross-stream cursor replay. */
  s: z.string().min(1),
  /** ISO-8601 timestamp watermark. */
  ts: z.iso.datetime(),
  /** Public tie-breaker key (shortcode or dedupeKey — never a raw UUID). */
  k: z.string(),
});

function encodeBase64Url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function decodeBase64Url(token: string): string {
  return Buffer.from(token, "base64url").toString("utf8");
}

/** Encode a stateless, shortcode-keyed event cursor (never embeds raw UUIDs). */
export function encodeEventCursor(
  stream: string,
  timestamp: Date,
  key: string,
): string {
  return encodeBase64Url(
    JSON.stringify({
      v: 1,
      s: stream,
      ts: timestamp.toISOString(),
      k: key,
    }),
  );
}

/** Decode and validate an event cursor for `expectedStream`. */
export function decodeEventCursor(
  raw: string,
  expectedStream: string,
): { timestamp: Date; key: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decodeBase64Url(raw));
  } catch {
    throw new EventsError("invalidParams", "Malformed event cursor.");
  }
  const parsed = eventCursorSchema.safeParse(parsedJson);
  if (!parsed.success || parsed.data.s !== expectedStream) {
    throw new EventsError("invalidParams", "Invalid event cursor for stream.");
  }
  const timestamp = new Date(parsed.data.ts);
  if (Number.isNaN(timestamp.getTime())) {
    throw new EventsError("invalidParams", "Invalid event cursor timestamp.");
  }
  return { timestamp, key: parsed.data.k };
}

function requireEventsPrincipal(): Principal {
  const principal = readDirectMemberPrincipal();
  if (!principal) {
    throw new EventsError(
      "forbidden",
      "Household events require an authenticated member session.",
    );
  }
  return principal;
}

function effectiveLimit(ctx: CheckContext): number {
  const requested = ctx.maxEvents ?? DEFAULT_POLL_LIMIT;
  return Math.max(1, Math.min(requested, MAX_POLL_LIMIT));
}

function maxAgeFloor(ctx: CheckContext): Date | undefined {
  if (ctx.maxAgeMs === undefined || !Number.isFinite(ctx.maxAgeMs)) {
    return undefined;
  }
  return new Date(Date.now() - Math.max(0, ctx.maxAgeMs));
}

function runVisibleToMember(viewerId: ActorContext["userId"]) {
  return or(
    inArray(runTable.actorUserId, [systemActor().userId, viewerId]),
    eq(ledgerParty.userId, viewerId),
  );
}

function checkPage<T extends { ts: Date; key: string }, P>(
  stream: string,
  rows: readonly T[],
  limit: number,
  previousCursor: string,
  toEvent: (row: T) => EventResult<P>["events"][number],
  options: { truncated?: boolean; floor?: Date } = {},
): EventResult<P> {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  const nextCursor = last
    ? encodeEventCursor(stream, last.ts, last.key)
    : options.truncated && options.floor
      ? encodeEventCursor(stream, options.floor, "")
      : previousCursor;
  return {
    events: page.map(toEvent),
    cursor: nextCursor,
    hasMore,
    ...(options.truncated ? { truncated: true } : {}),
    nextPollMs: DEFAULT_NEXT_POLL_MS,
  };
}

const needsYouInputSchema = z.object({
  urgency: needsYouQuestionUrgency.optional(),
  kind: z
    .enum([
      "unmapped_account",
      "duplicate_or_conflict",
      "ambiguous_purchaser",
      "triage_decision",
      "world_anomaly",
    ])
    .optional(),
});

const needsYouPayloadSchema = z.object({
  dedupeKey: z.string(),
  kind: z.string(),
  urgency: z.string(),
  prompt: z.string(),
  primaryEntity: z.string(),
  primaryShortcode: z.string(),
  secondaryEntity: z.string().nullable(),
  secondaryShortcode: z.string().nullable(),
  createdAt: z.string(),
});

const runFinishedInputSchema = z.object({
  purpose: runPurpose.optional(),
  status: z.enum(FINISHED_RUN_STATUSES).optional(),
});

const runFinishedPayloadSchema = z.object({
  runId: z.string(),
  purpose: z.string(),
  status: z.enum(FINISHED_RUN_STATUSES),
  trigger: z.string(),
  startedAt: z.string(),
  endedAt: z.string(),
  failureCode: z.string().nullable(),
  ordersSeen: z.number().int(),
  imported: z.number().int(),
  updated: z.number().int(),
  skipped: z.number().int(),
});

const runBlockedInputSchema = z.object({
  purpose: runPurpose.optional(),
  status: z.enum(BLOCKED_RUN_STATUSES).optional(),
});

const runBlockedPayloadSchema = z.object({
  runId: z.string(),
  purpose: z.string(),
  status: z.enum(BLOCKED_RUN_STATUSES),
  failureCode: z.string().nullable(),
  updatedAt: z.string(),
});

const purchaseGapInputSchema = z.object({
  gap: z.string().min(1).max(64).optional(),
});

const purchaseGapPayloadSchema = z.object({
  purchaseId: z.string(),
  gaps: z.array(z.string()),
  computedAt: z.string(),
});

const shipmentUpdatedInputSchema = z.object({
  unlinkedOnly: z.boolean().optional(),
});

const shipmentUpdatedPayloadSchema = z.object({
  shipmentId: z.string(),
  name: z.string(),
  purpose: z.string(),
  trackingNumber: z.string().nullable(),
  purchaseId: z.string().nullable(),
  purchaseAssociationReviewed: z.boolean(),
  eventCount: z.number().int().nonnegative(),
  lastEventDate: z.string().nullable(),
  updatedAt: z.string(),
});

/**
 * Create Cubby's SEP-3415 `io.modelcontextprotocol/events` extension.
 *
 * Strictly poll-only (`delivery: { push: false }`, no webhook sender) so it
 * remains compatible with Cloudflare Workers' stateless `responseMode: "json"`
 * transport and never triggers background timers or cross-request DB I/O.
 */
export function createCubbyEventsExtension(): EventsExtension {
  const events = new EventsExtension({
    pollSubscriptionTtlMs: POLL_SUBSCRIPTION_TTL_MS,
    defaultNextPollMs: DEFAULT_NEXT_POLL_MS,
    maxSubscriptions: 1024,
    // Fail closed before PollSource touches LeaseTable so unauthenticated or
    // delegated callers never allocate poll leases or timers.
    getPrincipal: (ctx) => {
      const principal = readDirectMemberPrincipal(ctx);
      if (!principal) {
        throw new EventsError(
          "forbidden",
          "Household events require an authenticated member session.",
        );
      }
      return principal.context.actorContext.userId;
    },
    onerror: (error) => {
      log.warn("Events extension error", { error });
    },
  });

  // 1. cubby.needs_you.opened — backed by NeedsYouQuestion_open_created_idx
  events.registerEvent("cubby.needs_you.opened", {
    description:
      "Open household member questions awaiting a decision in the Needs You queue.",
    inputSchema: needsYouInputSchema,
    payloadSchema: needsYouPayloadSchema,
    delivery: { push: false },
    check: async (ctx, args, cursor) => {
      const principal = requireEventsPrincipal();
      const db = getDb(principal.context.db);
      const { needsYouQuestionNow, openNeedsYouInScope, repairQuestionView } =
        await loadQuestionHooks();
      const basePredicates = [
        openNeedsYouInScope({
          memberPartyId: (await principal.context.currentParty())?.id,
        }),
        ...(args.urgency ? [eq(needsYouQuestion.urgency, args.urgency)] : []),
        ...(args.kind ? [eq(needsYouQuestion.kind, args.kind)] : []),
      ];

      if (cursor === null) {
        const [latest] = await db
          .select({
            createdAt: needsYouQuestion.createdAt,
            dedupeKey: needsYouQuestion.dedupeKey,
          })
          .from(needsYouQuestion)
          .where(and(...basePredicates))
          .orderBy(
            desc(needsYouQuestion.createdAt),
            desc(needsYouQuestion.dedupeKey),
          )
          .limit(1);
        return {
          events: [],
          cursor: encodeEventCursor(
            "cubby.needs_you.opened",
            latest?.createdAt ?? new Date(),
            latest?.dedupeKey ?? "",
          ),
          nextPollMs: DEFAULT_NEXT_POLL_MS,
        };
      }

      const decoded = decodeEventCursor(cursor, "cubby.needs_you.opened");
      const limit = effectiveLimit(ctx);
      const floor = maxAgeFloor(ctx);
      // A cursor keeps no microseconds, so neither does what it is compared to.
      const openedAt = sql`date_trunc('milliseconds', ${needsYouQuestion.createdAt})`;
      const since = sql.param(decoded.timestamp, needsYouQuestion.createdAt);
      const cursorPredicate = or(
        gt(openedAt, since),
        and(eq(openedAt, since), gt(needsYouQuestion.dedupeKey, decoded.key)),
      );
      const [rows, skipped] = await Promise.all([
        db
          .select({
            dedupeKey: needsYouQuestion.dedupeKey,
            kind: needsYouQuestion.kind,
            urgency: needsYouQuestion.urgency,
            prompt: needsYouQuestion.prompt,
            metadata: needsYouQuestionNow().metadata,
            primaryEntity: needsYouQuestion.primaryEntity,
            primaryShortcode: needsYouQuestion.primaryShortcode,
            secondaryEntity: needsYouQuestion.secondaryEntity,
            secondaryShortcode: needsYouQuestion.secondaryShortcode,
            createdAt: needsYouQuestion.createdAt,
          })
          .from(needsYouQuestion)
          .where(
            and(
              ...basePredicates,
              cursorPredicate,
              ...(floor ? [gte(needsYouQuestion.createdAt, floor)] : []),
            ),
          )
          .orderBy(asc(openedAt), asc(needsYouQuestion.dedupeKey))
          .limit(limit + 1),
        floor && floor.getTime() > decoded.timestamp.getTime()
          ? db
              .select({ dedupeKey: needsYouQuestion.dedupeKey })
              .from(needsYouQuestion)
              .where(
                and(
                  ...basePredicates,
                  cursorPredicate,
                  lt(needsYouQuestion.createdAt, floor),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
      ]);

      return checkPage(
        "cubby.needs_you.opened",
        rows.map((row) => ({ ...row, ts: row.createdAt, key: row.dedupeKey })),
        limit,
        cursor,
        (row) => ({
          eventId: `needs_you:${row.dedupeKey}`,
          timestamp: row.createdAt.toISOString(),
          data: {
            dedupeKey: row.dedupeKey,
            kind: row.kind,
            urgency: row.urgency,
            prompt: repairQuestionView(row.metadata)?.prompt ?? row.prompt,
            primaryEntity: row.primaryEntity,
            primaryShortcode: row.primaryShortcode,
            secondaryEntity: row.secondaryEntity,
            secondaryShortcode: row.secondaryShortcode,
            createdAt: row.createdAt.toISOString(),
          },
        }),
        { truncated: skipped.length > 0, floor },
      );
    },
  });

  // 2. cubby.run.finished — backed by Run_live_status_endedAt_idx / Run_ended_summary_idx
  events.registerEvent("cubby.run.finished", {
    description:
      "Import, research, or maintenance Runs that reached a terminal state (completed, cancelled, failed, or dispatch_failed).",
    inputSchema: runFinishedInputSchema,
    payloadSchema: runFinishedPayloadSchema,
    delivery: { push: false },
    check: async (ctx, args, cursor) => {
      const principal = requireEventsPrincipal();
      const db = getDb(principal.context.db);
      const statuses = args.status ? [args.status] : [...FINISHED_RUN_STATUSES];
      const basePredicates = [
        isNull(runTable.deletedAt),
        isNotNull(runTable.endedAt),
        inArray(runTable.status, statuses),
        runVisibleToMember(principal.context.actorContext.userId),
        ...(args.purpose ? [eq(runTable.purpose, args.purpose)] : []),
      ];

      if (cursor === null) {
        const [latest] = await db
          .select({
            endedAt: runTable.endedAt,
            shortcode: runTable.shortcode,
          })
          .from(runTable)
          .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
          .where(and(...basePredicates))
          .orderBy(desc(runTable.endedAt), desc(runTable.shortcode))
          .limit(1);
        return {
          events: [],
          cursor: encodeEventCursor(
            "cubby.run.finished",
            latest?.endedAt ?? new Date(),
            latest?.shortcode ?? "",
          ),
          nextPollMs: DEFAULT_NEXT_POLL_MS,
        };
      }

      const decoded = decodeEventCursor(cursor, "cubby.run.finished");
      const limit = effectiveLimit(ctx);
      const floor = maxAgeFloor(ctx);
      const cursorPredicate = or(
        gt(runTable.endedAt, decoded.timestamp),
        and(
          eq(runTable.endedAt, decoded.timestamp),
          gt(runTable.shortcode, decoded.key),
        ),
      );
      const [rows, skipped] = await Promise.all([
        db
          .select({
            shortcode: runTable.shortcode,
            purpose: runTable.purpose,
            status: runTable.status,
            trigger: runTable.trigger,
            startedAt: runTable.startedAt,
            endedAt: runTable.endedAt,
            failureCode: runTable.failureCode,
            ordersSeen: runTable.ordersSeen,
            imported: runTable.imported,
            updated: runTable.updated,
            skipped: runTable.skipped,
          })
          .from(runTable)
          .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
          .where(
            and(
              ...basePredicates,
              cursorPredicate,
              ...(floor ? [gte(runTable.endedAt, floor)] : []),
            ),
          )
          .orderBy(asc(runTable.endedAt), asc(runTable.shortcode))
          .limit(limit + 1),
        floor && floor.getTime() > decoded.timestamp.getTime()
          ? db
              .select({ shortcode: runTable.shortcode })
              .from(runTable)
              .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
              .where(
                and(
                  ...basePredicates,
                  cursorPredicate,
                  lt(runTable.endedAt, floor),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
      ]);

      const validRows = rows.flatMap((row) => {
        if (!row.endedAt) return [];
        const parsedStatus = z
          .enum(FINISHED_RUN_STATUSES)
          .safeParse(row.status);
        if (!parsedStatus.success) return [];
        return [
          {
            ...row,
            status: parsedStatus.data,
            endedAt: row.endedAt,
            ts: row.endedAt,
            key: row.shortcode,
          },
        ];
      });

      return checkPage(
        "cubby.run.finished",
        validRows,
        limit,
        cursor,
        (row) => ({
          eventId: `run_finished:${row.shortcode}:${row.endedAt.toISOString()}`,
          timestamp: row.endedAt.toISOString(),
          data: {
            runId: row.shortcode,
            purpose: row.purpose,
            status: row.status,
            trigger: row.trigger,
            startedAt: row.startedAt.toISOString(),
            endedAt: row.endedAt.toISOString(),
            failureCode: row.failureCode,
            ordersSeen: row.ordersSeen,
            imported: row.imported,
            updated: row.updated,
            skipped: row.skipped,
          },
        }),
        { truncated: skipped.length > 0, floor },
      );
    },
  });

  // 3. cubby.run.blocked — backed by Run_live_stuck_updatedAt_idx
  events.registerEvent("cubby.run.blocked", {
    description:
      "Active unretired Runs that entered a blocked state (paused_auth, failed, or dispatch_failed).",
    inputSchema: runBlockedInputSchema,
    payloadSchema: runBlockedPayloadSchema,
    delivery: { push: false },
    check: async (ctx, args, cursor) => {
      const principal = requireEventsPrincipal();
      const db = getDb(principal.context.db);
      const statuses = args.status ? [args.status] : [...BLOCKED_RUN_STATUSES];
      const basePredicates = [
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
        inArray(runTable.status, statuses),
        runVisibleToMember(principal.context.actorContext.userId),
        ...(args.purpose ? [eq(runTable.purpose, args.purpose)] : []),
      ];

      if (cursor === null) {
        const [latest] = await db
          .select({
            updatedAt: runTable.updatedAt,
            shortcode: runTable.shortcode,
          })
          .from(runTable)
          .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
          .where(and(...basePredicates))
          .orderBy(desc(runTable.updatedAt), desc(runTable.shortcode))
          .limit(1);
        return {
          events: [],
          cursor: encodeEventCursor(
            "cubby.run.blocked",
            latest?.updatedAt ?? new Date(),
            latest?.shortcode ?? "",
          ),
          nextPollMs: DEFAULT_NEXT_POLL_MS,
        };
      }

      const decoded = decodeEventCursor(cursor, "cubby.run.blocked");
      const limit = effectiveLimit(ctx);
      const floor = maxAgeFloor(ctx);
      const cursorPredicate = or(
        gt(runTable.updatedAt, decoded.timestamp),
        and(
          eq(runTable.updatedAt, decoded.timestamp),
          gt(runTable.shortcode, decoded.key),
        ),
      );
      const [rows, skipped] = await Promise.all([
        db
          .select({
            shortcode: runTable.shortcode,
            purpose: runTable.purpose,
            status: runTable.status,
            failureCode: runTable.failureCode,
            updatedAt: runTable.updatedAt,
          })
          .from(runTable)
          .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
          .where(
            and(
              ...basePredicates,
              cursorPredicate,
              ...(floor ? [gte(runTable.updatedAt, floor)] : []),
            ),
          )
          .orderBy(asc(runTable.updatedAt), asc(runTable.shortcode))
          .limit(limit + 1),
        floor && floor.getTime() > decoded.timestamp.getTime()
          ? db
              .select({ shortcode: runTable.shortcode })
              .from(runTable)
              .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
              .where(
                and(
                  ...basePredicates,
                  cursorPredicate,
                  lt(runTable.updatedAt, floor),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
      ]);

      const validRows = rows.flatMap((row) => {
        const parsedStatus = z.enum(BLOCKED_RUN_STATUSES).safeParse(row.status);
        if (!parsedStatus.success) return [];
        return [
          {
            ...row,
            status: parsedStatus.data,
            ts: row.updatedAt,
            key: row.shortcode,
          },
        ];
      });

      return checkPage(
        "cubby.run.blocked",
        validRows,
        limit,
        cursor,
        (row) => ({
          eventId: `run_blocked:${row.shortcode}:${row.updatedAt.toISOString()}`,
          timestamp: row.updatedAt.toISOString(),
          data: {
            runId: row.shortcode,
            purpose: row.purpose,
            status: row.status,
            failureCode: row.failureCode,
            updatedAt: row.updatedAt.toISOString(),
          },
        }),
        { truncated: skipped.length > 0, floor },
      );
    },
  });

  // 4. cubby.purchase.gap_detected — backed by QualitySnapshot_research_gap_idx
  events.registerEvent("cubby.purchase.gap_detected", {
    description:
      "Purchases whose computed data-quality snapshot reports one or more open data gaps.",
    inputSchema: purchaseGapInputSchema,
    payloadSchema: purchaseGapPayloadSchema,
    delivery: { push: false },
    check: async (ctx, args, cursor) => {
      const principal = requireEventsPrincipal();
      const db = getDb(principal.context.db);
      const hasGapPredicate = sql`jsonb_path_exists(${qualitySnapshot.checks}, '$.* ? (@ == "gap")')`;
      const basePredicates = [
        eq(qualitySnapshot.kind, "purchase"),
        hasGapPredicate,
        isNull(purchase.deletedAt),
        ...(args.gap
          ? [
              sql`${qualitySnapshot.checks} ->> ${args.gap} = ${entityQualityCheckState.enum.gap}`,
            ]
          : []),
      ];

      if (cursor === null) {
        const [latest] = await db
          .select({
            computedAt: qualitySnapshot.computedAt,
            shortcode: purchase.shortcode,
          })
          .from(qualitySnapshot)
          .innerJoin(purchase, eq(purchase.id, qualitySnapshot.entityId))
          .where(and(...basePredicates))
          .orderBy(desc(qualitySnapshot.computedAt), desc(purchase.shortcode))
          .limit(1);
        return {
          events: [],
          cursor: encodeEventCursor(
            "cubby.purchase.gap_detected",
            latest?.computedAt ?? new Date(),
            latest?.shortcode ?? "",
          ),
          nextPollMs: DEFAULT_NEXT_POLL_MS,
        };
      }

      const decoded = decodeEventCursor(cursor, "cubby.purchase.gap_detected");
      const limit = effectiveLimit(ctx);
      const floor = maxAgeFloor(ctx);
      const cursorPredicate = or(
        gt(qualitySnapshot.computedAt, decoded.timestamp),
        and(
          eq(qualitySnapshot.computedAt, decoded.timestamp),
          gt(purchase.shortcode, decoded.key),
        ),
      );
      const [rows, skipped] = await Promise.all([
        db
          .select({
            shortcode: purchase.shortcode,
            checks: qualitySnapshot.checks,
            computedAt: qualitySnapshot.computedAt,
          })
          .from(qualitySnapshot)
          .innerJoin(purchase, eq(purchase.id, qualitySnapshot.entityId))
          .where(
            and(
              ...basePredicates,
              cursorPredicate,
              ...(floor ? [gte(qualitySnapshot.computedAt, floor)] : []),
            ),
          )
          .orderBy(asc(qualitySnapshot.computedAt), asc(purchase.shortcode))
          .limit(limit + 1),
        floor && floor.getTime() > decoded.timestamp.getTime()
          ? db
              .select({ shortcode: purchase.shortcode })
              .from(qualitySnapshot)
              .innerJoin(purchase, eq(purchase.id, qualitySnapshot.entityId))
              .where(
                and(
                  ...basePredicates,
                  cursorPredicate,
                  lt(qualitySnapshot.computedAt, floor),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
      ]);

      return checkPage(
        "cubby.purchase.gap_detected",
        rows.map((row) => ({
          ...row,
          ts: row.computedAt,
          key: row.shortcode,
        })),
        limit,
        cursor,
        (row) => {
          const gaps = Object.entries(row.checks)
            .filter(([, state]) => state === "gap")
            .map(([name]) => name)
            .toSorted();
          return {
            eventId: `purchase_gap:${row.shortcode}:${row.computedAt.toISOString()}`,
            timestamp: row.computedAt.toISOString(),
            data: {
              purchaseId: row.shortcode,
              gaps,
              computedAt: row.computedAt.toISOString(),
            },
          };
        },
        { truncated: skipped.length > 0, floor },
      );
    },
  });

  // 5. cubby.shipment.updated — joins ShipmentReadSnapshot + Purchase shortcode
  events.registerEvent("cubby.shipment.updated", {
    description:
      "Shipments created or updated with tracking and delivery-event progress.",
    inputSchema: shipmentUpdatedInputSchema,
    payloadSchema: shipmentUpdatedPayloadSchema,
    delivery: { push: false },
    check: async (ctx, args, cursor) => {
      const principal = requireEventsPrincipal();
      const db = getDb(principal.context.db);
      const basePredicates = [
        isNull(shipment.deletedAt),
        ...(args.unlinkedOnly
          ? [
              isNull(shipment.purchaseId),
              eq(shipment.purchaseAssociationReviewed, false),
            ]
          : []),
      ];

      if (cursor === null) {
        const [latest] = await db
          .select({
            updatedAt: shipment.updatedAt,
            shortcode: shipment.shortcode,
          })
          .from(shipment)
          .where(and(...basePredicates))
          .orderBy(desc(shipment.updatedAt), desc(shipment.shortcode))
          .limit(1);
        return {
          events: [],
          cursor: encodeEventCursor(
            "cubby.shipment.updated",
            latest?.updatedAt ?? new Date(),
            latest?.shortcode ?? "",
          ),
          nextPollMs: DEFAULT_NEXT_POLL_MS,
        };
      }

      const decoded = decodeEventCursor(cursor, "cubby.shipment.updated");
      const limit = effectiveLimit(ctx);
      const floor = maxAgeFloor(ctx);
      const cursorPredicate = or(
        gt(shipment.updatedAt, decoded.timestamp),
        and(
          eq(shipment.updatedAt, decoded.timestamp),
          gt(shipment.shortcode, decoded.key),
        ),
      );
      const [rows, skipped] = await Promise.all([
        db
          .select({
            shortcode: shipment.shortcode,
            name: shipment.name,
            purpose: shipment.purpose,
            trackingNumber: shipment.trackingNumber,
            purchaseShortcode: purchase.shortcode,
            purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
            eventSummary: shipmentReadSnapshot.eventSummary,
            updatedAt: shipment.updatedAt,
          })
          .from(shipment)
          .leftJoin(purchase, eq(purchase.id, shipment.purchaseId))
          .leftJoin(
            shipmentReadSnapshot,
            eq(shipmentReadSnapshot.entityId, shipment.id),
          )
          .where(
            and(
              ...basePredicates,
              cursorPredicate,
              ...(floor ? [gte(shipment.updatedAt, floor)] : []),
            ),
          )
          .orderBy(asc(shipment.updatedAt), asc(shipment.shortcode))
          .limit(limit + 1),
        floor && floor.getTime() > decoded.timestamp.getTime()
          ? db
              .select({ shortcode: shipment.shortcode })
              .from(shipment)
              .where(
                and(
                  ...basePredicates,
                  cursorPredicate,
                  lt(shipment.updatedAt, floor),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
      ]);

      return checkPage(
        "cubby.shipment.updated",
        rows.map((row) => ({
          ...row,
          ts: row.updatedAt,
          key: row.shortcode,
        })),
        limit,
        cursor,
        (row) => ({
          eventId: `shipment:${row.shortcode}:${row.updatedAt.toISOString()}`,
          timestamp: row.updatedAt.toISOString(),
          data: {
            shipmentId: row.shortcode,
            name: row.name,
            purpose: row.purpose,
            trackingNumber: row.trackingNumber,
            purchaseId: row.purchaseShortcode ?? null,
            purchaseAssociationReviewed: row.purchaseAssociationReviewed,
            eventCount: row.eventSummary?.eventCount ?? 0,
            lastEventDate: row.eventSummary?.lastEventDate ?? null,
            updatedAt: row.updatedAt.toISOString(),
          },
        }),
        { truncated: skipped.length > 0, floor },
      );
    },
  });

  return events;
}
