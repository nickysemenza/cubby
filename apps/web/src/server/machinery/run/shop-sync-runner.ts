import {
  auditChannelSchema,
  buildActorContext,
  type ActorContext,
} from "@cubby/schemas/context";
import {
  entityIdSchema,
  runEntityId,
  userId,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import { isMemberStartedRun } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  admissionClockOffset,
  householdDateTime,
  quietHoursEnd,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { run, shopOrder, shopSyncWindowReceipt } from "~/server/db/schema";
import { checkpointRunWorkProgress } from "~/server/domains/run/repo/work-progress";
import {
  mapShopOrder,
  type MappedShopOrder,
} from "~/server/domains/shop/policy/order";
import type {
  ShopOrders,
  ShopOrderSearch,
  ShopRead,
  ShopRecord,
} from "~/server/domains/shop/policy/read";
import { shopSearchCacheKey } from "~/server/domains/shop/repo/account-store";
import { recordChange } from "~/server/generic/changes/repo/change";
import { emitWrites } from "~/server/kernel/api";
import {
  enterHouseholdGate,
  HOUSEHOLD_GATE_RETRY_MS,
  HouseholdWriteBusyError,
} from "~/server/kernel/gate";
import { retryDoCall } from "~/server/lib/do-retry";
import { notifyHouseholdMachineryDirty } from "~/server/machinery/client";
import { WorkflowInterruptedError } from "~/server/workflows/runs/execution";

import { advanceRunCommitSeq, withHostedRunExecution } from "./fence";
import type { PendingCommitRecord, RunActorHost, RunTurnOutcome } from "./host";

const log = createLogger("machinery.run.shop_sync");

const STEP_KEY = "main";
const FETCH_BUFFER_SEQ = 1;
const MS_PER_DAY = 86_400_000;
const BACKFILL_RATE_LIMIT_YIELD_MS = 5_000;
const BACKFILL_PAGE_PACE_MS = 60_000;
const REJECTED_INCREMENTAL_RETRY_MS = 10_000;
/**
 * Safety-net delay past ShopAccountDO's scheduled prefetch time so ShopAccountDO
 * wakes RunDO via `wake("shop_prefetch")` first without a same-ms alarm race.
 */
const SHOP_PREFETCH_BACKSTOP_MS = 15_000;

export interface ShopSyncDomainPorts {
  intakeShopOrder: (
    db: Database,
    actor: ActorContext,
    ledgerPartyId: LedgerPartyId,
    runId: RunId,
    mapped: MappedShopOrder,
  ) => Promise<{ purchaseId: PurchaseId | null }>;
  attachShopOrderLineThumbnails: (
    db: Database,
    input: {
      purchaseId: PurchaseId;
      lines: readonly ExtractedPurchaseLine[];
    },
  ) => Promise<void>;
}

let registeredDomainPorts: ShopSyncDomainPorts | null = null;

/**
 * Registers the Shop domain operations invoked by `executeShopSyncTurn`.
 * Keeps `machinery/run` decoupled from upward `domains/shop/operations` imports.
 */
export function registerShopSyncDomainPorts(ports: ShopSyncDomainPorts): void {
  registeredDomainPorts = ports;
}

async function resolveShopSyncDomainPorts(): Promise<ShopSyncDomainPorts> {
  if (!registeredDomainPorts) {
    // Bootstraps domain port registration via the sanctioned workflows entry point.
    await import("~/server/workflows/kernel-passes");
  }
  if (!registeredDomainPorts) {
    throw new Error("Shop sync domain ports are not registered.");
  }
  return registeredDomainPorts;
}

const shopSyncRunInputSchema = z.object({
  kind: z.literal("shop_sync"),
  mode: z.enum(["incremental", "backfill"]),
  from: z.iso.date(),
  to: z.iso.date(),
  ledgerPartyId: entityIdSchema("ledgerParty"),
  actorUserId: userId,
  channel: auditChannelSchema.default("web"),
});

type ShopSyncRunInput = z.infer<typeof shopSyncRunInputSchema>;

const shopWindowCountsSchema = z.object({
  nativeOrders: z.int().default(0),
  emailOrders: z.int().default(0),
  standaloneShipments: z.int().default(0),
  pagesFetched: z.int().default(0),
  upstream429Count: z.int().default(0),
  localDeferralCount: z.int().default(0),
});

type ShopWindowCounts = z.infer<typeof shopWindowCountsSchema>;

const skippedShopDaySchema = z.object({
  day: z.iso.date(),
  detail: z.string().nullable(),
});

type SkippedShopDay = z.infer<typeof skippedShopDaySchema>;

const shopSyncCursorSchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  recent: z.boolean().optional(),
  rejectedOnce: z.boolean().optional(),
  cursor: z.string().optional(),
  counts: shopWindowCountsSchema.optional(),
  windowOrderIds: z.array(z.string()).optional(),
  skippedDays: z.array(skippedShopDaySchema).optional(),
  lastCoveredTo: z.iso.date().optional(),
  lastRateLimit: z
    .object({
      at: z.string(),
      source: z.string(),
      retryAfterMs: z.number(),
      detail: z.string().optional(),
    })
    .optional(),
  done: z.boolean().optional(),
});

type ShopSyncCursor = z.infer<typeof shopSyncCursorSchema>;

const shopPaginationSchema = z.object({
  has_next_page: z.boolean(),
  cursor: z.string().nullish(),
  end_cursor: z.string().nullish(),
  next_cursor: z.string().nullish(),
});

const shopOrderSearchSchema = z.object({
  query: z.string().optional(),
  filters: z
    .object({
      status: z.enum(["all", "in_progress"]).optional(),
      date: z
        .object({
          from: z.string().optional(),
          to: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  pagination: z
    .object({
      cursor: z.string().optional(),
      limit: z.number().optional(),
    })
    .optional(),
});

const shopPageFollowUpSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("continue") }),
  z.object({
    kind: z.literal("pace_backfill"),
    nextRequest: shopOrderSearchSchema,
    delayMs: z.number(),
  }),
  z.object({ kind: z.literal("completed") }),
]);

type ShopPageFollowUp = z.infer<typeof shopPageFollowUpSchema>;

const shopRecordSchema = z.record(z.string(), z.json());

const shopPageCommitPayloadSchema = z.object({
  orders: z.array(shopRecordSchema),
  shipments: z.array(shopRecordSchema),
  windowFrom: z.string(),
  windowTo: z.string(),
  bounded: z.boolean(),
  writeReceipt: z.boolean(),
  windowOrderIds: z.array(z.string()),
  counts: shopWindowCountsSchema,
  completeRun: z.boolean(),
  skippedDays: z.array(skippedShopDaySchema).default([]),
  provenCoveredThrough: z.iso.date().nullable().optional(),
  nextFollowUp: shopPageFollowUpSchema,
});

type ShopPageCommitPayload = z.infer<typeof shopPageCommitPayloadSchema>;

type ShopAccountStub = ReturnType<Env["SHOP_ACCOUNT"]["get"]>;

type ThumbnailTask = {
  purchaseId: PurchaseId;
  lines: readonly ExtractedPurchaseLine[];
};

function quietHoursEndAt(ms: number): number | null {
  const offset = admissionClockOffset();
  const end = quietHoursEnd(new Date(ms + offset));
  return end ? end.getTime() - offset : null;
}

function windowEndDate(
  mode: "incremental" | "backfill",
  from: string,
  to: string,
): string {
  return mode === "incremental"
    ? to
    : [shiftPlainDate(from, 13), to].sort()[0]!;
}

function midpointPlainDate(from: string, to: string): string {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const days = Math.floor((end - start) / MS_PER_DAY);
  return shiftPlainDate(from, Math.floor(days / 2));
}

function buildShopSearchRequest(
  mode: "incremental" | "backfill",
  page: Pick<ShopSyncCursor, "from" | "to" | "recent" | "cursor">,
): ShopOrderSearch {
  const bounded = mode === "backfill" || page.recent;
  return {
    filters: {
      status: mode === "incremental" && !page.recent ? "in_progress" : "all",
      ...(bounded && { date: { from: page.from, to: page.to } }),
    },
    pagination: { limit: 10, ...(page.cursor && { cursor: page.cursor }) },
  };
}

function getShopAccountStub(env: Env, partyId: string): ShopAccountStub | null {
  const ns = env.SHOP_ACCOUNT;
  if (!ns) return null;
  return typeof ns.getByName === "function"
    ? ns.getByName(partyId)
    : ns.get(ns.idFromName(partyId));
}

async function cancelShopPendingFetchBestEffort(
  account: ShopAccountStub | null,
  runId: string,
  generation?: number,
): Promise<void> {
  if (!account) return;
  try {
    await retryDoCall(
      async () => {
        await account.cancelPendingFetch(runId, generation);
      },
      {
        maxAttempts: 2,
      },
    );
  } catch {
    // SILENT: Best-effort ShopAccountDO pending fetch cleanup on stop/completion.
  }
}

async function scheduleShopWait(input: {
  account: ShopAccountStub | null;
  runId: string;
  generation: number;
  mode: "incremental" | "backfill";
  request: ShopOrderSearch;
  rawReadyAtMs: number;
  gateKey: string;
  cause: "rate_limited" | "quiet_hours" | "provider_capacity";
  detail?: string | null;
}): Promise<RunTurnOutcome> {
  const quietEnd = quietHoursEndAt(input.rawReadyAtMs);
  const readyAt =
    quietEnd !== null
      ? Math.max(input.rawReadyAtMs, quietEnd)
      : input.rawReadyAtMs;
  if (input.account) {
    const accountStub = input.account;
    await retryDoCall(
      async () => {
        await accountStub.schedulePendingFetch({
          runId: input.runId,
          generation: input.generation,
          mode: input.mode,
          request: input.request,
          readyAt,
        });
      },
      { maxAttempts: 2 },
    );
  }
  const effectiveCause =
    input.cause === "rate_limited"
      ? "rate_limited"
      : quietEnd !== null
        ? "quiet_hours"
        : input.cause;
  return {
    kind: "wait",
    cause: effectiveCause,
    retryAtMs: readyAt + SHOP_PREFETCH_BACKSTOP_MS,
    gateKey: input.gateKey,
    ...(input.detail ? { detail: input.detail } : {}),
  };
}

async function scheduleBackfillOrContinue(input: {
  account: ShopAccountStub | null;
  runId: string;
  generation: number;
  mode: "incremental" | "backfill";
  nextCursor: ShopSyncCursor;
  gateKey: string;
  delayMs?: number;
  detail?: string | null;
}): Promise<RunTurnOutcome> {
  const waitMs =
    input.mode === "backfill"
      ? (input.delayMs ?? BACKFILL_PAGE_PACE_MS)
      : input.delayMs;
  if (waitMs !== undefined) {
    return scheduleShopWait({
      account: input.account,
      runId: input.runId,
      generation: input.generation,
      mode: input.mode,
      request: buildShopSearchRequest(input.mode, input.nextCursor),
      rawReadyAtMs: Date.now() + waitMs,
      gateKey: input.gateKey,
      cause: "provider_capacity",
      detail: input.detail,
    });
  }
  return {
    kind: "continue",
    ...(input.detail ? { detail: input.detail } : {}),
  };
}

const shopCompletePayloadSchema = z.object({
  skippedDays: z.array(skippedShopDaySchema).default([]),
  provenCoveredThrough: z.iso.date().nullable().optional(),
});

function parsePendingPayload(
  record: PendingCommitRecord,
): ShopPageCommitPayload {
  if (record.kind === "shop_complete") {
    const meta = shopCompletePayloadSchema.safeParse(record.payload).data;
    return {
      orders: [],
      shipments: [],
      windowFrom: "",
      windowTo: "",
      bounded: false,
      writeReceipt: false,
      windowOrderIds: [],
      counts: shopWindowCountsSchema.parse({}),
      completeRun: true,
      skippedDays: meta?.skippedDays ?? [],
      provenCoveredThrough: meta?.provenCoveredThrough ?? null,
      nextFollowUp: { kind: "completed" },
    };
  }
  return shopPageCommitPayloadSchema.parse(record.payload);
}

async function runFencedShopPageTransaction(
  db: Database,
  ports: ShopSyncDomainPorts,
  params: {
    host: RunActorHost;
    input: ShopSyncRunInput;
    runId: RunId;
    expectedSeq: number;
    nextSeq: number;
    generation: number;
    payload: ShopPageCommitPayload;
    records: MappedShopOrder[];
  },
): Promise<
  | { kind: "advanced"; thumbnailTasks: ThumbnailTask[] }
  | { kind: "already_landed" }
  | { kind: "stopped"; status: string | null }
  | { kind: "superseded" }
> {
  const { host, input, runId, expectedSeq, nextSeq, generation, payload } =
    params;
  const actor = buildActorContext(input.actorUserId, input.channel, { runId });

  return withHostedRunExecution(
    {
      runId,
      generation,
      memberRequested: host.meta.memberRequested,
      attempts: host.meta.attempts,
      isCancelled: () => host.isCancelled(),
    },
    () =>
      withTransactionDatabase(db, async (tx) => {
        // S2: The money-lane household gate MUST be the transaction's first lock.
        await enterHouseholdGate(
          tx,
          host.meta.memberRequested ? "member" : "queued",
          "atomic",
          "money",
        );

        // S2: Advance Run.commitSeq fence before any domain writes.
        const fence = await advanceRunCommitSeq(tx, {
          runId,
          expectedSeq,
          nextSeq,
          generation,
          allowedStatuses: ["running"],
        });

        if (fence.outcome === "already_landed") {
          return { kind: "already_landed" as const };
        }
        if (fence.outcome === "stopped") {
          return { kind: "stopped" as const, status: fence.status };
        }
        if (fence.outcome === "superseded") {
          return { kind: "superseded" as const };
        }

        if (host.isCancelled()) {
          throw new WorkflowInterruptedError("cancelled");
        }

        // S2: Run all page orders inside this single fenced transaction; any
        // error propagates and aborts the whole batch so a failed RunOperation
        // never commits past an error.
        const thumbnailTasks: ThumbnailTask[] = [];
        for (const mapped of params.records) {
          const outcome = await ports.intakeShopOrder(
            tx,
            actor,
            input.ledgerPartyId,
            runId,
            mapped,
          );
          if (
            outcome.purchaseId &&
            mapped.candidate?.lines.some((line) => line.imageUrl)
          ) {
            thumbnailTasks.push({
              purchaseId: outcome.purchaseId,
              lines: mapped.candidate.lines,
            });
          }
        }

        const q = getDb(tx);

        // S1: Compute distinct linkedPurchases from Neon inside the receipt
        // transaction so fence-miss skips of earlier pages never lose counts.
        if (payload.writeReceipt) {
          let linkedPurchases = 0;
          if (payload.windowOrderIds.length > 0) {
            const [linkedRow] = await q
              .select({
                count: sql<number>`count(DISTINCT ${shopOrder.linkedPurchaseId})::int`,
              })
              .from(shopOrder)
              .where(
                and(
                  eq(shopOrder.ledgerPartyId, input.ledgerPartyId),
                  sql`${shopOrder.shopOrderId} = ANY(${textArrayParam(payload.windowOrderIds)})`,
                  notDeleted(shopOrder),
                ),
              );
            linkedPurchases = Number(linkedRow?.count ?? 0);
          }
          await q
            .insert(shopSyncWindowReceipt)
            .values({
              ...payload.counts,
              linkedPurchases,
              runId,
              ledgerPartyId: input.ledgerPartyId,
              mode: input.mode,
              windowFrom: householdDateTime(payload.windowFrom),
              windowTo: householdDateTime(shiftPlainDate(payload.windowTo, 1)),
            })
            .onConflictDoNothing();
        }

        // S7: Mirror host.meta.generation to progress.attempt and write
        // terminal completion (including durable skipped-day coverage receipts)
        // when finishing the final window.
        if (payload.completeRun) {
          const progressPatch = {
            attempt: generation,
            partialCoverage: payload.skippedDays.length > 0,
            ...(payload.skippedDays.length > 0
              ? { skippedDays: payload.skippedDays }
              : {}),
            ...(payload.provenCoveredThrough !== undefined
              ? { provenCoveredThrough: payload.provenCoveredThrough }
              : {}),
          };
          const [completed] = await q
            .update(run)
            .set({
              status: "completed",
              endedAt: new Date(),
              progress: sql`coalesce(${run.progress}, '{}'::jsonb) || ${JSON.stringify(progressPatch)}::jsonb`,
            })
            .where(and(eq(run.id, runId), eq(run.status, "running")))
            .returning({
              id: run.id,
              shortcode: run.shortcode,
              purpose: run.purpose,
              trigger: run.trigger,
            });
          if (completed) {
            await emitWrites(tx, {
              table: run,
              entity: "run",
              ids: [runId],
              columns: ["status", "endedAt", "progress"],
            });
            await checkpointRunWorkProgress(tx, completed.shortcode);
            await recordChange(tx, {
              kind: "source",
              categories: ["run"],
              ringFromBackground: isMemberStartedRun(completed),
            });
          }
        } else {
          await q
            .update(run)
            .set({
              progress: sql`coalesce(${run.progress}, '{}'::jsonb) || jsonb_build_object('attempt', ${generation}::int)`,
            })
            .where(eq(run.id, runId));
        }

        return { kind: "advanced" as const, thumbnailTasks };
      }),
  );
}

async function drainPendingCommit(
  host: RunActorHost,
  input: ShopSyncRunInput,
  runId: RunId,
  account: ShopAccountStub | null,
  gateKey: string,
  record: PendingCommitRecord,
  options: {
    hasMorePending: boolean;
    preMappedRecords?: MappedShopOrder[];
  },
): Promise<RunTurnOutcome> {
  const payload = parsePendingPayload(record);
  const records =
    options.preMappedRecords ??
    (await Promise.all([
      ...payload.orders.map((raw) => mapShopOrder(raw)),
      ...payload.shipments.map((raw) => mapShopOrder(raw, true)),
    ]));
  const ports = await resolveShopSyncDomainPorts();

  const expectedSeq = record.seq - 1;
  const nextSeq = record.seq;
  const generation = host.meta.generation;

  let commitOutcome: Awaited<ReturnType<typeof runFencedShopPageTransaction>>;
  try {
    commitOutcome = await host.withDatabase(async (db) => {
      const txResult = await runFencedShopPageTransaction(db, ports, {
        host,
        input,
        runId,
        expectedSeq,
        nextSeq,
        generation,
        payload,
        records,
      });

      if (txResult.kind === "stopped" || txResult.kind === "superseded") {
        host.markCommitFencedOut(record.seq);
        return txResult;
      }

      // Mark landed in RunDO SQLite immediately after Neon commits, before any
      // best-effort post-commit follow-ups (S5 thumbnails, machinery dirty ping).
      host.markCommitLanded(record.seq, {
        outcome: txResult.kind,
        ordersProcessed: records.length,
        writeReceipt: payload.writeReceipt,
        completeRun: payload.completeRun,
      });

      if (txResult.kind === "advanced") {
        // S5: Best-effort thumbnails outside the fenced transaction.
        for (const task of txResult.thumbnailTasks) {
          try {
            await ports.attachShopOrderLineThumbnails(db, task);
          } catch (error) {
            log.warn("shop_sync_thumbnail_failed", {
              runId,
              purchaseId: task.purchaseId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await notifyHouseholdMachineryDirty();
      }

      return txResult;
    });
  } catch (error) {
    if (error instanceof WorkflowInterruptedError) {
      host.markCommitFencedOut(record.seq);
      await cancelShopPendingFetchBestEffort(account, runId, generation);
      return {
        kind: "terminal",
        status: "cancelled",
        detail: error.message,
        neonTerminalConfirmed: true,
      };
    }
    if (error instanceof HouseholdWriteBusyError) {
      host.bumpPendingCommitAttempts(record.seq);
      const rawRetryAt = Date.now() + HOUSEHOLD_GATE_RETRY_MS;
      const quietEnd = quietHoursEndAt(rawRetryAt);
      const retryAtMs =
        quietEnd !== null ? Math.max(rawRetryAt, quietEnd) : rawRetryAt;
      return {
        kind: "wait",
        cause: "gate_contention",
        retryAtMs,
        gateKey,
        detail: error.message,
      };
    }
    host.bumpPendingCommitAttempts(record.seq);
    throw error;
  }

  if (commitOutcome.kind === "stopped" || commitOutcome.kind === "superseded") {
    await cancelShopPendingFetchBestEffort(account, runId, generation);
    return {
      kind: "terminal",
      status: "cancelled",
      detail:
        commitOutcome.kind === "stopped"
          ? `run_stopped:${commitOutcome.status ?? "missing"}`
          : "run_superseded",
      neonTerminalConfirmed: true,
    };
  }

  if (options.hasMorePending) {
    return { kind: "continue", detail: "drain_next_pending_commit" };
  }

  if (payload.completeRun || payload.nextFollowUp.kind === "completed") {
    await cancelShopPendingFetchBestEffort(account, runId, generation);
    return {
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    };
  }

  if (payload.nextFollowUp.kind === "pace_backfill") {
    return scheduleShopWait({
      account,
      runId,
      generation,
      mode: input.mode,
      request: payload.nextFollowUp.nextRequest,
      rawReadyAtMs: Date.now() + payload.nextFollowUp.delayMs,
      gateKey,
      cause: "provider_capacity",
      detail: "Pacing backfill (1 page/min)",
    });
  }

  return { kind: "continue" };
}

async function fetchOrLoadBufferedPage(params: {
  host: RunActorHost;
  account: ShopAccountStub | null;
  runId: RunId;
  input: ShopSyncRunInput;
  page: ShopSyncCursor;
  request: ShopOrderSearch;
  gateKey: string;
}): Promise<
  | { kind: "response"; response: ShopRead<ShopOrders> }
  | { kind: "outcome"; outcome: RunTurnOutcome }
> {
  const { host, account, runId, input, page, request, gateKey } = params;
  const requestKey = shopSearchCacheKey(request);

  const buffered = host.readFetchBuffer<ShopRead<ShopOrders>>(FETCH_BUFFER_SEQ);
  if (buffered && buffered.requestKey === requestKey) {
    return { kind: "response", response: buffered.page };
  }
  if (buffered) {
    host.clearFetchBuffer(FETCH_BUFFER_SEQ);
  }
  if (!account) {
    throw new Error("Shop account storage is unavailable.");
  }
  // Routine runs defer to 07:00 PT during quiet hours without waking Neon.
  if (!host.meta.memberRequested) {
    const quietEnd = quietHoursEndAt(Date.now());
    if (quietEnd !== null) {
      host.writeCursor(STEP_KEY, page);
      return {
        kind: "outcome",
        outcome: await scheduleShopWait({
          account,
          runId,
          generation: host.meta.generation,
          mode: input.mode,
          request,
          rawReadyAtMs: quietEnd,
          gateKey,
          cause: "quiet_hours",
          detail: "quiet_hours_deferral",
        }),
      };
    }
  }
  const generation = host.meta.generation;
  const prefetched = await retryDoCall<ShopRead<ShopOrders> | null>(
    async () =>
      (await account.consumePrefetchedOrders(runId, request, generation)) ??
      null,
    { maxAttempts: 2 },
  );
  if (prefetched) {
    // S6: consumePrefetchedOrders deletes on read in ShopAccountDO; persist
    // into RunDO's SQLite fetch_buffer in the same turn so a crash cannot lose it.
    host.writeFetchBuffer(FETCH_BUFFER_SEQ, requestKey, prefetched);
    return { kind: "response", response: prefetched };
  }
  const fetched = await retryDoCall<ShopRead<ShopOrders>>(
    async () =>
      input.mode === "backfill"
        ? await account.searchOrders(request, { paced: true })
        : await account.searchOrders(request),
    { maxAttempts: 2 },
  );
  if (fetched.ok) {
    host.writeFetchBuffer(FETCH_BUFFER_SEQ, requestKey, fetched);
  }
  return { kind: "response", response: fetched };
}

function carryCoverageFields(
  page: Pick<ShopSyncCursor, "recent" | "skippedDays" | "lastCoveredTo">,
): Pick<ShopSyncCursor, "recent" | "skippedDays" | "lastCoveredTo"> {
  return {
    ...(page.recent ? { recent: true } : {}),
    ...(page.skippedDays?.length ? { skippedDays: page.skippedDays } : {}),
    ...(page.lastCoveredTo ? { lastCoveredTo: page.lastCoveredTo } : {}),
  };
}

async function handleRejectedPage(params: {
  host: RunActorHost;
  account: ShopAccountStub | null;
  runId: RunId;
  input: ShopSyncRunInput;
  page: ShopSyncCursor;
  bounded: boolean;
  gateKey: string;
  detail?: string;
}): Promise<RunTurnOutcome> {
  const { host, account, runId, input, page, bounded, gateKey, detail } =
    params;

  if (!bounded) {
    const nextCursor: ShopSyncCursor = {
      from: page.from,
      to: page.to,
      recent: true,
      ...(page.skippedDays?.length ? { skippedDays: page.skippedDays } : {}),
      ...(page.lastCoveredTo ? { lastCoveredTo: page.lastCoveredTo } : {}),
    };
    host.writeCursor(STEP_KEY, nextCursor);
    host.clearFetchBuffer(FETCH_BUFFER_SEQ);
    return { kind: "continue", detail: "fallback_to_recent_window" };
  }
  if (page.from < page.to) {
    const mid = midpointPlainDate(page.from, page.to);
    const nextCursor: ShopSyncCursor = {
      from: page.from,
      to: mid,
      ...carryCoverageFields(page),
    };
    host.writeCursor(STEP_KEY, nextCursor);
    host.clearFetchBuffer(FETCH_BUFFER_SEQ);
    return scheduleBackfillOrContinue({
      account,
      runId,
      generation: host.meta.generation,
      mode: input.mode,
      nextCursor,
      gateKey,
      detail: "bisect_rejected_window",
    });
  }
  if (!page.rejectedOnce) {
    const nextCursor: ShopSyncCursor = {
      from: page.from,
      to: page.to,
      rejectedOnce: true,
      ...carryCoverageFields(page),
    };
    host.writeCursor(STEP_KEY, nextCursor);
    host.clearFetchBuffer(FETCH_BUFFER_SEQ);
    return scheduleShopWait({
      account,
      runId,
      generation: host.meta.generation,
      mode: input.mode,
      request: buildShopSearchRequest(input.mode, nextCursor),
      rawReadyAtMs:
        Date.now() +
        (input.mode === "backfill"
          ? BACKFILL_PAGE_PACE_MS
          : REJECTED_INCREMENTAL_RETRY_MS),
      gateKey,
      cause: "provider_capacity",
      detail: "retry_rejected_day",
    });
  }

  log.warn("skipping_day_after_upstream_response_rejected", {
    runId,
    day: page.from,
    detail: detail ?? null,
  });
  const skippedDays: SkippedShopDay[] = [
    ...(page.skippedDays ?? []),
    { day: page.from, detail: detail ?? null },
  ];
  if (page.to < input.to) {
    const nextFrom = shiftPlainDate(page.to, 1);
    const nextCursor: ShopSyncCursor = {
      from: nextFrom,
      to: windowEndDate(input.mode, nextFrom, input.to),
      ...(page.recent ? { recent: true } : {}),
      skippedDays,
      ...(page.lastCoveredTo ? { lastCoveredTo: page.lastCoveredTo } : {}),
    };
    host.writeCursor(STEP_KEY, nextCursor);
    host.clearFetchBuffer(FETCH_BUFFER_SEQ);
    return scheduleBackfillOrContinue({
      account,
      runId,
      generation: host.meta.generation,
      mode: input.mode,
      nextCursor,
      gateKey,
      detail: "skip_rejected_day",
    });
  }

  // Final day skipped: stage terminal completion with durable skipped-day receipt.
  const completePayload = {
    skippedDays,
    provenCoveredThrough: page.lastCoveredTo ?? null,
  };
  const staged = host.stageCommit({
    kind: "shop_complete",
    payload: completePayload,
    cursorUpdate: {
      stepKey: STEP_KEY,
      cursor: { ...page, skippedDays, done: true } satisfies ShopSyncCursor,
    },
  });
  host.clearFetchBuffer(FETCH_BUFFER_SEQ);
  return drainPendingCommit(
    host,
    input,
    runId,
    account,
    gateKey,
    {
      seq: staged.seq,
      kind: "shop_complete",
      payload: completePayload,
      state: "pending",
      attempts: 0,
      appendedAtMs: Date.now(),
      committedAtMs: null,
      result: null,
    },
    { hasMorePending: false, preMappedRecords: [] },
  );
}

async function handleRateLimitedPage(params: {
  host: RunActorHost;
  account: ShopAccountStub | null;
  runId: RunId;
  input: ShopSyncRunInput;
  page: ShopSyncCursor;
  request: ShopOrderSearch;
  gateKey: string;
  response: Extract<ShopRead<ShopOrders>, { code: "shop_rate_limited" }>;
}): Promise<RunTurnOutcome> {
  const { host, account, runId, input, page, request, gateKey, response } =
    params;

  const counts = shopWindowCountsSchema.parse(page.counts ?? {});
  if (response.source === "http_429" || response.source === "upstream_tool") {
    counts.upstream429Count++;
  }
  if (response.source === "local_gate") {
    counts.localDeferralCount++;
  }
  log.warn("shop_sync_rate_limited", {
    runId,
    mode: input.mode,
    from: page.from,
    to: page.to,
    source: response.source,
    retryAfterMs: response.retryAfterMs,
    detail: response.detail ?? null,
  });
  const yieldMs = input.mode === "backfill" ? BACKFILL_RATE_LIMIT_YIELD_MS : 0;
  const now = Date.now();
  const nextCursor: ShopSyncCursor = {
    ...page,
    counts,
    lastRateLimit: {
      at: new Date(now).toISOString(),
      source: response.source,
      retryAfterMs: response.retryAfterMs,
      ...(response.detail ? { detail: response.detail } : {}),
    },
  };
  host.writeCursor(STEP_KEY, nextCursor);
  host.clearFetchBuffer(FETCH_BUFFER_SEQ);
  return scheduleShopWait({
    account,
    runId,
    generation: host.meta.generation,
    mode: input.mode,
    request,
    rawReadyAtMs: now + response.retryAfterMs + yieldMs,
    gateKey,
    cause: "rate_limited",
    detail: response.detail ?? response.source,
  });
}

function planPageTransition(params: {
  input: ShopSyncRunInput;
  activePage: Omit<ShopSyncCursor, "lastRateLimit">;
  bounded: boolean;
  counts: ShopWindowCounts;
  windowOrderIds: string[];
  hasNextPage: boolean;
  nextToken: string | null | undefined;
}): {
  writeReceipt: boolean;
  completeRun: boolean;
  nextCursor: ShopSyncCursor;
  nextFollowUp: ShopPageFollowUp;
} {
  const {
    input,
    activePage,
    bounded,
    counts,
    windowOrderIds,
    hasNextPage,
    nextToken,
  } = params;

  if (hasNextPage && nextToken) {
    const nextCursor: ShopSyncCursor = {
      ...activePage,
      counts,
      ...(bounded ? { windowOrderIds } : {}),
      cursor: nextToken,
    };
    const nextFollowUp: ShopPageFollowUp =
      input.mode === "backfill"
        ? {
            kind: "pace_backfill",
            nextRequest: buildShopSearchRequest(input.mode, nextCursor),
            delayMs: BACKFILL_PAGE_PACE_MS,
          }
        : { kind: "continue" };
    return {
      writeReceipt: false,
      completeRun: false,
      nextCursor,
      nextFollowUp,
    };
  }

  if (input.mode === "incremental" && !activePage.recent) {
    return {
      writeReceipt: false,
      completeRun: false,
      nextCursor: {
        from: activePage.from,
        to: activePage.to,
        recent: true,
        ...(activePage.skippedDays?.length
          ? { skippedDays: activePage.skippedDays }
          : {}),
        ...(activePage.lastCoveredTo
          ? { lastCoveredTo: activePage.lastCoveredTo }
          : {}),
      },
      nextFollowUp: { kind: "continue" },
    };
  }

  const nextLastCoveredTo = activePage.skippedDays?.length
    ? activePage.lastCoveredTo
    : activePage.to;

  if (activePage.to < input.to) {
    const nextFrom = shiftPlainDate(activePage.to, 1);
    const nextCursor: ShopSyncCursor = {
      from: nextFrom,
      to: windowEndDate(input.mode, nextFrom, input.to),
      ...(activePage.recent ? { recent: true } : {}),
      ...(activePage.skippedDays?.length
        ? { skippedDays: activePage.skippedDays }
        : {}),
      ...(nextLastCoveredTo ? { lastCoveredTo: nextLastCoveredTo } : {}),
    };
    const nextFollowUp: ShopPageFollowUp =
      input.mode === "backfill"
        ? {
            kind: "pace_backfill",
            nextRequest: buildShopSearchRequest(input.mode, nextCursor),
            delayMs: BACKFILL_PAGE_PACE_MS,
          }
        : { kind: "continue" };
    return {
      writeReceipt: true,
      completeRun: false,
      nextCursor,
      nextFollowUp,
    };
  }

  return {
    writeReceipt: true,
    completeRun: true,
    nextCursor: {
      ...activePage,
      ...(nextLastCoveredTo ? { lastCoveredTo: nextLastCoveredTo } : {}),
      counts,
      windowOrderIds,
      done: true,
    },
    nextFollowUp: { kind: "completed" },
  };
}

async function stageAndDrainFetchedPage(params: {
  host: RunActorHost;
  account: ShopAccountStub | null;
  runId: RunId;
  input: ShopSyncRunInput;
  page: ShopSyncCursor;
  bounded: boolean;
  gateKey: string;
  data: ShopOrders;
}): Promise<RunTurnOutcome> {
  const { host, account, runId, input, page, bounded, gateKey, data } = params;
  const { lastRateLimit: _clearedRateLimit, ...activePage } = page;
  const counts = shopWindowCountsSchema.parse(activePage.counts ?? {});
  counts.pagesFetched++;

  const info = shopPaginationSchema.parse(
    data.pagination ?? { has_next_page: false },
  );
  const nextToken = info.next_cursor ?? info.cursor ?? info.end_cursor;
  if (info.has_next_page && (!nextToken || nextToken === page.cursor)) {
    throw new Error("Shop pagination did not advance.");
  }

  const rawOrders: ShopRecord[] = data.orders ?? [];
  const rawShipments: ShopRecord[] = data.shipments ?? [];
  const records = await Promise.all([
    ...rawOrders.map((record) => mapShopOrder(record)),
    ...rawShipments.map((record) => mapShopOrder(record, true)),
  ]);

  const windowOrderIdSet = new Set(activePage.windowOrderIds ?? []);
  if (bounded) {
    for (const record of records) {
      windowOrderIdSet.add(record.row.shopOrderId);
      if (record.row.source === "shipment") counts.standaloneShipments++;
      else if (record.row.source === "email") counts.emailOrders++;
      else counts.nativeOrders++;
    }
  }
  const windowOrderIds = [...windowOrderIdSet];

  const transition = planPageTransition({
    input,
    activePage,
    bounded,
    counts,
    windowOrderIds,
    hasNextPage: info.has_next_page,
    nextToken,
  });

  const itemCommits: Array<{
    orders: ShopRecord[];
    shipments: ShopRecord[];
    record: MappedShopOrder;
  }> = [
    ...rawOrders.map((raw, idx) => ({
      orders: [raw],
      shipments: [],
      record: records[idx]!,
    })),
    ...rawShipments.map((raw, idx) => ({
      orders: [],
      shipments: [raw],
      record: records[rawOrders.length + idx]!,
    })),
  ];

  // Stage at most one order or standalone shipment per fenced Postgres
  // transaction so a 10-order page never hits the 20s connection/transaction
  // ceiling or holds the household money write gate across an entire page.
  const emptyCounts = shopWindowCountsSchema.parse({});
  const skippedDays = activePage.skippedDays ?? [];
  const provenCoveredThrough = transition.completeRun
    ? skippedDays.length > 0
      ? (activePage.lastCoveredTo ?? null)
      : activePage.to
    : undefined;
  const stagedPayloads: Array<{
    payload: ShopPageCommitPayload;
    preMappedRecords: MappedShopOrder[];
    cursorUpdate?: { stepKey: string; cursor: ShopSyncCursor };
  }> =
    itemCommits.length === 0
      ? [
          {
            payload: {
              orders: [],
              shipments: [],
              windowFrom: activePage.from,
              windowTo: activePage.to,
              bounded,
              writeReceipt: transition.writeReceipt,
              windowOrderIds: transition.writeReceipt ? windowOrderIds : [],
              counts,
              completeRun: transition.completeRun,
              skippedDays: transition.completeRun ? skippedDays : [],
              ...(provenCoveredThrough !== undefined
                ? { provenCoveredThrough }
                : {}),
              nextFollowUp: transition.nextFollowUp,
            },
            preMappedRecords: [],
            cursorUpdate: { stepKey: STEP_KEY, cursor: transition.nextCursor },
          },
        ]
      : itemCommits.map((item, idx) => {
          const isLast = idx === itemCommits.length - 1;
          return {
            payload: {
              orders: item.orders,
              shipments: item.shipments,
              windowFrom: activePage.from,
              windowTo: activePage.to,
              bounded,
              writeReceipt: isLast ? transition.writeReceipt : false,
              windowOrderIds:
                isLast && transition.writeReceipt ? windowOrderIds : [],
              counts: isLast ? counts : emptyCounts,
              completeRun: isLast ? transition.completeRun : false,
              skippedDays: isLast && transition.completeRun ? skippedDays : [],
              ...(isLast && provenCoveredThrough !== undefined
                ? { provenCoveredThrough }
                : {}),
              nextFollowUp: isLast
                ? transition.nextFollowUp
                : { kind: "continue" },
            },
            preMappedRecords: [item.record],
            ...(isLast
              ? {
                  cursorUpdate: {
                    stepKey: STEP_KEY,
                    cursor: transition.nextCursor,
                  },
                }
              : {}),
          };
        });

  let firstStaged: {
    seq: number;
    payload: ShopPageCommitPayload;
    preMappedRecords: MappedShopOrder[];
  } | null = null;
  for (const entry of stagedPayloads) {
    const staged = host.stageCommit({
      kind: "shop_page",
      payload: entry.payload,
      ...(entry.cursorUpdate ? { cursorUpdate: entry.cursorUpdate } : {}),
    });
    if (!firstStaged) {
      firstStaged = {
        seq: staged.seq,
        payload: entry.payload,
        preMappedRecords: entry.preMappedRecords,
      };
    }
  }
  host.clearFetchBuffer(FETCH_BUFFER_SEQ);

  return drainPendingCommit(
    host,
    input,
    runId,
    account,
    gateKey,
    {
      seq: firstStaged!.seq,
      kind: "shop_page",
      payload: firstStaged!.payload,
      state: "pending",
      attempts: 0,
      appendedAtMs: Date.now(),
      committedAtMs: null,
      result: null,
    },
    {
      hasMorePending: stagedPayloads.length > 1,
      preMappedRecords: firstStaged!.preMappedRecords,
    },
  );
}

/**
 * Ship 2 RunDurableObject turn executor for `shop_sync`.
 *
 * Keeps Neon completely asleep across rate-limit waits, quiet-hours deferrals,
 * and `upstream_response_rejected` window bisections; opens Neon only to commit
 * a staged page batch (or terminal completion) under a single money-gate +
 * `Run.commitSeq` fenced transaction.
 */
export async function executeShopSyncTurn(
  host: RunActorHost,
): Promise<RunTurnOutcome> {
  const runId = runEntityId.parse(host.meta.runId);
  const input = shopSyncRunInputSchema.parse(host.meta.input);
  const gateKey = `shop:${input.ledgerPartyId}`;
  const account = getShopAccountStub(host.env, input.ledgerPartyId);

  if (host.isCancelled()) {
    await cancelShopPendingFetchBestEffort(
      account,
      runId,
      host.meta.generation,
    );
    return { kind: "terminal", status: "cancelled", detail: "cancelled" };
  }

  // Always drain any staged pending commit first (crash recovery before fetching).
  const pendingCommits = host.readPendingCommits();
  if (pendingCommits.length > 0) {
    return drainPendingCommit(
      host,
      input,
      runId,
      account,
      gateKey,
      pendingCommits[0]!,
      { hasMorePending: pendingCommits.length > 1 },
    );
  }

  const rawCursor = host.readCursor<unknown>(STEP_KEY);
  const page = shopSyncCursorSchema.parse(
    rawCursor ?? {
      from: input.from,
      to: windowEndDate(input.mode, input.from, input.to),
    },
  );
  if (page.done) {
    await cancelShopPendingFetchBestEffort(
      account,
      runId,
      host.meta.generation,
    );
    return {
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    };
  }

  const request = buildShopSearchRequest(input.mode, page);
  const fetched = await fetchOrLoadBufferedPage({
    host,
    account,
    runId,
    input,
    page,
    request,
    gateKey,
  });
  if (fetched.kind === "outcome") {
    return fetched.outcome;
  }

  const bounded = input.mode === "backfill" || page.recent === true;
  if (!fetched.response.ok) {
    if (fetched.response.code === "upstream_response_rejected") {
      return handleRejectedPage({
        host,
        account,
        runId,
        input,
        page,
        bounded,
        gateKey,
        detail: fetched.response.detail,
      });
    }
    return handleRateLimitedPage({
      host,
      account,
      runId,
      input,
      page,
      request,
      gateKey,
      response: fetched.response,
    });
  }

  return stageAndDrainFetchedPage({
    host,
    account,
    runId,
    input,
    page,
    bounded,
    gateKey,
    data: fetched.response.data,
  });
}
