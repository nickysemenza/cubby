import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { shopSyncInput } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { and, eq, desc, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { getRunNamespace, getShopAccountNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, run, shopSyncWindowReceipt } from "~/server/db/schema";
import { attachShopOrderLineThumbnails } from "~/server/domains/purchase-import/operations/line-thumbnails";
import {
  type RunRow,
  writeRunningAttemptProgress,
} from "~/server/domains/run/repo/ai-work-state";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import type { RunPassCursor } from "~/server/domains/run/repo/run-execution";
import { definePass, type Claim, type PassResult } from "~/server/kernel/api";
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";
import { retryDoCall } from "~/server/lib/do-retry";
import { getRunStub, hasRunActorBinding } from "~/server/machinery/client";
import { registerShopSyncDomainPorts } from "~/server/machinery/run/shop-sync-runner";

import { mapShopOrder } from "../policy/order";
import type { ShopOrderSearch } from "../policy/read";
import { intakeShopOrder } from "./order-intake";
import type { ShopAccountRpc } from "./rpc";

const log = createLogger("shop.sync");

const windowCounts = z.object({
  nativeOrders: z.int().default(0),
  emailOrders: z.int().default(0),
  standaloneShipments: z.int().default(0),
  linkedPurchases: z.int().default(0),
  pagesFetched: z.int().default(0),
  upstream429Count: z.int().default(0),
  localDeferralCount: z.int().default(0),
});
const pageState = z.object({
  counts: windowCounts.optional(),
  linkedIds: z.array(z.string()).optional(),
  recent: z.boolean().optional(),
  rejectedOnce: z.boolean().optional(),
  lastRateLimit: z
    .object({
      at: z.string(),
      source: z.string(),
      retryAfterMs: z.number(),
      detail: z.string().optional(),
    })
    .optional(),
  from: z.iso.date(),
  to: z.iso.date(),
  cursor: z.string().optional(),
});
const BACKFILL_RATE_LIMIT_YIELD_MS = 5_000;
const BACKFILL_PAGE_PACE_MS = 60_000;
const progressAttempt = z.object({ attempt: z.number().int().nonnegative() });

// S7: Launches bump `progress.attempt` while `Run.attempt` stays 1.
function runGeneration(owner: RunRow): number {
  return (
    progressAttempt.safeParse(owner.progress).data?.attempt ??
    owner.attempt ??
    1
  );
}

registerShopSyncDomainPorts({
  intakeShopOrder,
  attachShopOrderLineThumbnails,
});
type ShopSyncAccount = Pick<
  ShopAccountRpc,
  | "searchOrders"
  | "schedulePendingFetch"
  | "consumePrefetchedOrders"
  | "cancelPendingFetch"
>;
type ShopPage = z.infer<typeof pageState>;
function shopSearchRequest(
  mode: "incremental" | "backfill",
  page: Pick<ShopPage, "from" | "to" | "recent" | "cursor">,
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
async function scheduleBackfillNext(
  account: ShopSyncAccount,
  ownerId: string,
  cursor: RunPassCursor,
  mode: "incremental" | "backfill",
  nextPage: ShopPage,
  delayMs?: number,
  extra?: Partial<Pick<PassResult, "waitForDaylight" | "waitCause">>,
): Promise<PassResult> {
  const waitMs =
    mode === "backfill" ? (delayMs ?? BACKFILL_PAGE_PACE_MS) : delayMs;
  if (waitMs !== undefined) {
    await account.schedulePendingFetch({
      runId: ownerId,
      generation: cursor.generation,
      mode,
      request: shopSearchRequest(mode, nextPage),
      readyAt: Date.now() + waitMs,
    });
    return {
      done: false,
      cursor: { ...cursor, page: nextPage },
      availableAt: null,
      ...extra,
    };
  }
  return {
    done: false,
    cursor: { ...cursor, page: nextPage },
    ...extra,
  };
}
const MS_PER_DAY = 86_400_000;
function midpointPlainDate(from: string, to: string): string {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const days = Math.floor((end - start) / MS_PER_DAY);
  return shiftPlainDate(from, Math.floor(days / 2));
}
const pagination = z.object({
  has_next_page: z.boolean(),
  cursor: z.string().nullish(),
  end_cursor: z.string().nullish(),
  next_cursor: z.string().nullish(),
});

export async function startShopSync(
  db: Database,
  actor: ActorContext,
  party: LedgerPartyId,
  mode: "incremental" | "backfill",
  scheduled = false,
  from?: string,
) {
  const to = householdLocalDate();
  const [last] = await getDb(db)
    .select({ input: run.input })
    .from(run)
    .where(
      and(
        notDeleted(run),
        eq(run.purpose, "shop_sync"),
        eq(run.ledgerPartyId, party),
        eq(run.status, "completed"),
        sql`${run.input}->>'mode' = ${shopSyncInput.shape.mode.enum.incremental}`,
      ),
    )
    .orderBy(desc(run.endedAt))
    .limit(1);
  const latest = shopSyncInput.safeParse(last?.input).data;
  const recent = shiftPlainDate(to, -13);
  const since =
    mode === "backfill"
      ? (from ?? shiftPlainDate(to, -364))
      : latest?.mode === "incremental" && latest.to < recent
        ? latest.to
        : recent;
  if (since > to) throw new Error("The start date is after today.");
  const ensureInput = {
    purpose: "shop_sync" as const,
    trigger: scheduled ? ("scheduled" as const) : ("manual" as const),
    ...(scheduled && {
      clientKey:
        "shop-sync:" + party + ":" + new Date().toISOString().slice(0, 13),
    }),
    input: { kind: "shop_sync" as const, mode, from: since, to },
  };
  if (Boolean(getRunNamespace()) && hasRunActorBinding()) {
    return withTransactionDatabase(db, async (tx) => {
      const createdId = await ensureRun(tx, actor, {
        ...ensureInput,
        execution: false,
      });
      await getDb(tx)
        .update(run)
        .set({
          commitSeq: 0,
          progress: sql`coalesce(${run.progress}, '{}'::jsonb) || jsonb_build_object('attempt', 1)`,
        })
        .where(
          and(
            eq(run.id, createdId),
            eq(run.purpose, "shop_sync"),
            eq(run.status, "running"),
            isNull(run.commitSeq),
          ),
        );
      // Always issue idempotent start() for live running rows so a prior failed
      // after-commit DO RPC is recovered on same-hour scheduled retries.
      const [liveRow] = await getDb(tx)
        .select({
          id: run.id,
          commitSeq: run.commitSeq,
          attempt: sql<number | null>`(${run.progress}->>'attempt')::int`,
        })
        .from(run)
        .where(
          and(
            eq(run.id, createdId),
            eq(run.purpose, "shop_sync"),
            eq(run.status, "running"),
          ),
        )
        .limit(1);
      if (liveRow) {
        const generation = liveRow.attempt ?? 1;
        const commitSeqBase = liveRow.commitSeq ?? 0;
        await runAfterCommit(tx, async () => {
          const stub = getRunStub(createdId);
          if (!stub) return;
          await retryDoCall(
            () =>
              stub.start({
                runId: createdId,
                purpose: "shop_sync",
                generation,
                trigger: scheduled ? "scheduled" : "manual",
                memberRequested: !scheduled,
                commitSeqBase,
                neonRowConfirmed: true,
                input: {
                  kind: "shop_sync",
                  mode,
                  from: since,
                  to,
                  ledgerPartyId: party,
                  actorUserId: actor.userId,
                  channel: actor.channel,
                },
              }),
            { maxAttempts: 3 },
          );
        });
      }
      return createdId;
    });
  }
  return ensureRun(db, actor, ensureInput);
}

export const shopSyncPass = definePass({
  name: "shop.discovery",
  async run(db, raw, claim) {
    const namespace = getShopAccountNamespace();
    if (namespace) {
      const members = await getDb(db)
        .select({ party: ledgerParty.id, user: ledgerParty.userId })
        .from(ledgerParty)
        .where(
          and(
            notDeleted(ledgerParty),
            eq(ledgerParty.kind, "member"),
            isNotNull(ledgerParty.userId),
          ),
        );
      for (const member of members) {
        if (
          member.user &&
          (await namespace.getByName(member.party).status()).connected
        ) {
          const actor = buildActorContext(member.user, "system");
          await claim.fenced((tx) =>
            startShopSync(tx, actor, member.party, "incremental", true),
          );
        }
      }
    }
    return { cursor: raw, done: true };
  },
});

export async function advanceShopSync(
  claim: Claim,
  cursor: RunPassCursor,
  owner: RunRow,
  account: ShopSyncAccount,
  db?: Database,
): Promise<PassResult> {
  const party = owner.ledgerPartyId;
  if (
    owner.status !== "running" ||
    runGeneration(owner) !== cursor.generation ||
    !party ||
    !owner.actorUserId ||
    owner.deletedAt ||
    owner.retiredAt
  ) {
    await account.cancelPendingFetch(owner.id);
    return { cursor, done: true };
  }
  const input = shopSyncInput.parse(owner.input);
  const until = (from: string) =>
    input.mode === "incremental"
      ? input.to
      : [shiftPlainDate(from, 13), input.to].sort()[0]!;
  const page = pageState.parse(
    cursor.page ?? { from: input.from, to: until(input.from) },
  );
  const bounded = input.mode === "backfill" || page.recent;
  const linkedIds = new Set(page.linkedIds);
  const counts = windowCounts.parse(page.counts ?? {});
  const request = shopSearchRequest(input.mode, page);
  const response =
    (await account.consumePrefetchedOrders(owner.id, request)) ??
    (await account.searchOrders(request));
  if (!response.ok) {
    if (response.code === "upstream_response_rejected") {
      if (!bounded) {
        return {
          done: false,
          cursor: {
            ...cursor,
            page: { from: page.from, to: page.to, recent: true },
          },
        };
      }
      if (page.from < page.to) {
        const mid = midpointPlainDate(page.from, page.to);
        return scheduleBackfillNext(account, owner.id, cursor, input.mode, {
          from: page.from,
          to: mid,
        });
      }
      if (!page.rejectedOnce) {
        return scheduleBackfillNext(
          account,
          owner.id,
          cursor,
          input.mode,
          { from: page.from, to: page.to, rejectedOnce: true },
          input.mode === "backfill" ? BACKFILL_PAGE_PACE_MS : 10_000,
          workAdmissionQuietHoursEnd() ? { waitForDaylight: true } : undefined,
        );
      }
      log.warn("skipping_day_after_upstream_response_rejected", {
        runId: owner.id,
        day: page.from,
        detail: response.detail ?? null,
      });
      if (page.to < input.to) {
        const from = shiftPlainDate(page.to, 1);
        return scheduleBackfillNext(account, owner.id, cursor, input.mode, {
          from,
          to: until(from),
        });
      }
      await account.cancelPendingFetch(owner.id);
      await claim.fenced((tx) =>
        writeRunningAttemptProgress(tx, owner.id, cursor.generation, {
          status: "completed",
          endedAt: new Date(),
        }),
      );
      return { cursor, done: true };
    }
    if (response.source === "http_429" || response.source === "upstream_tool")
      counts.upstream429Count++;
    if (response.source === "local_gate") counts.localDeferralCount++;
    log.warn("shop_sync_rate_limited", {
      runId: owner.id,
      mode: input.mode,
      from: page.from,
      to: page.to,
      source: response.source,
      retryAfterMs: response.retryAfterMs,
      detail: response.detail ?? null,
    });
    const yieldMs =
      input.mode === "backfill" ? BACKFILL_RATE_LIMIT_YIELD_MS : 0;
    return scheduleBackfillNext(
      account,
      owner.id,
      cursor,
      input.mode,
      {
        ...page,
        counts,
        lastRateLimit: {
          at: new Date().toISOString(),
          source: response.source,
          retryAfterMs: response.retryAfterMs,
          ...(response.detail && { detail: response.detail }),
        },
      },
      response.retryAfterMs + yieldMs,
      { waitCause: "rate_limited" },
    );
  }
  const { lastRateLimit: _clearedRateLimit, ...activePage } = page;
  counts.pagesFetched++;
  const result = response.data;
  const info = pagination.parse(result.pagination ?? { has_next_page: false });
  const next = info.next_cursor ?? info.cursor ?? info.end_cursor;
  if (info.has_next_page && (!next || next === page.cursor))
    throw new Error("Shop pagination did not advance.");
  const actor = buildActorContext(owner.actorUserId, owner.channel, {
    runId: owner.id,
  });
  const records = await Promise.all([
    ...(result.orders ?? []).map((record) => mapShopOrder(record)),
    ...(result.shipments ?? []).map((record) => mapShopOrder(record, true)),
  ]);
  for (const record of records) {
    const outcome = await claim.fenced((tx) =>
      intakeShopOrder(tx, actor, party, owner.id, record),
    );
    if (
      db &&
      outcome.purchaseId &&
      record.candidate?.lines.some((line) => line.imageUrl)
    )
      await attachShopOrderLineThumbnails(db, {
        purchaseId: outcome.purchaseId,
        lines: record.candidate.lines,
      });
    if (!bounded) continue;
    if (outcome.purchaseId) linkedIds.add(outcome.purchaseId);
    counts.linkedPurchases = linkedIds.size;
    if (record.row.source === "shipment") counts.standaloneShipments++;
    else if (record.row.source === "email") counts.emailOrders++;
    else counts.nativeOrders++;
  }
  if (info.has_next_page && next)
    return scheduleBackfillNext(account, owner.id, cursor, input.mode, {
      ...activePage,
      counts,
      linkedIds: [...linkedIds],
      cursor: next,
    });
  if (input.mode === "incremental" && !page.recent)
    return {
      done: false,
      cursor: {
        ...cursor,
        page: { from: page.from, to: page.to, recent: true },
      },
    };
  await claim.fenced((tx) =>
    getDb(tx)
      .insert(shopSyncWindowReceipt)
      .values({
        ...counts,
        runId: owner.id,
        ledgerPartyId: party,
        mode: input.mode,
        windowFrom: householdDateTime(page.from),
        windowTo: householdDateTime(shiftPlainDate(page.to, 1)),
      })
      .onConflictDoNothing(),
  );
  if (page.to < input.to) {
    const from = shiftPlainDate(page.to, 1);
    return scheduleBackfillNext(account, owner.id, cursor, input.mode, {
      from,
      to: until(from),
    });
  }
  await account.cancelPendingFetch(owner.id);
  await claim.fenced((tx) =>
    writeRunningAttemptProgress(tx, owner.id, cursor.generation, {
      status: "completed",
      endedAt: new Date(),
    }),
  );
  return { done: true, cursor };
}
