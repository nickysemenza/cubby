import {
  parseShortcodeFor,
  type LedgerPartyId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  isFullHistoryShopBackfill,
  runStatus,
  shopBackfillSummarySchema,
  shopSyncInput,
} from "@cubby/schemas/run-fields";
import type { SyncActivityDay } from "@cubby/schemas/sync-activity";
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type {
  ShopBackfillStatus,
  ShopSyncWindowSummary,
} from "~/domains/shop/shop.contract";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import { denseSyncDays, syncActivityFrom } from "~/lib/sync-activity";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDayOfInstantSql } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shopSyncWindowReceipt } from "~/server/db/retained-tables";
import { run } from "~/server/db/schema";

export type MemberShopSyncWindows = {
  latestIncremental: ShopSyncWindowSummary | null;
  latestBackfill: ShopSyncWindowSummary | null;
  backfill: ShopBackfillStatus | null;
  incrementalDays: SyncActivityDay[];
};

const backfillProgressFallbackSchema = z.object({
  waitingUntil: z.iso.datetime({ offset: true }).optional(),
  shopSummary: shopBackfillSummarySchema.optional(),
  shopCursor: z
    .object({
      done: z.boolean().optional(),
      oldestPlacedAt: z.iso.datetime({ offset: true }).nullable().optional(),
      lastPageAt: z.iso.datetime({ offset: true }).nullable().optional(),
      counts: z
        .object({
          pagesFetched: z.int().nonnegative().default(0),
          nativeOrders: z.int().nonnegative().default(0),
          emailOrders: z.int().nonnegative().default(0),
          standaloneShipments: z.int().nonnegative().default(0),
          upstream429Count: z.int().nonnegative().default(0),
          localDeferralCount: z.int().nonnegative().default(0),
        })
        .optional(),
    })
    .optional(),
});

const BACKFILL_HEALTH_STATUSES = [
  runStatus.enum.running,
  runStatus.enum.paused,
  runStatus.enum.paused_auth,
  runStatus.enum.paused_offline,
  runStatus.enum.completed,
  runStatus.enum.failed,
] as const;

export const ACTIVE_OR_PAUSED_BACKFILL_STATUSES = new Set<string>([
  runStatus.enum.running,
  runStatus.enum.paused,
  runStatus.enum.paused_auth,
  runStatus.enum.paused_offline,
]);

function normalizeIsoDatetime(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Sum completed `ShopSyncWindowReceipt` counters for one dated backfill Run.
 * Used when a legacy in-flight or completed dated Run has no `shopSummary` yet.
 */
export async function sumShopSyncReceiptTotals(
  db: Database,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
) {
  const [totals] = await repositoryQueries(db)
    .select({
      pagesFetched: sql<number>`coalesce(sum(${shopSyncWindowReceipt.pagesFetched}), 0)::int`,
      nativeOrders: sql<number>`coalesce(sum(${shopSyncWindowReceipt.nativeOrders}), 0)::int`,
      emailOrders: sql<number>`coalesce(sum(${shopSyncWindowReceipt.emailOrders}), 0)::int`,
      standaloneShipments: sql<number>`coalesce(sum(${shopSyncWindowReceipt.standaloneShipments}), 0)::int`,
      upstream429Count: sql<number>`coalesce(sum(${shopSyncWindowReceipt.upstream429Count}), 0)::int`,
      localDeferralCount: sql<number>`coalesce(sum(${shopSyncWindowReceipt.localDeferralCount}), 0)::int`,
    })
    .from(shopSyncWindowReceipt)
    .where(
      and(
        eq(shopSyncWindowReceipt.ledgerPartyId, ledgerPartyId),
        eq(shopSyncWindowReceipt.runId, runId),
        eq(shopSyncWindowReceipt.mode, shopSyncInput.shape.mode.enum.backfill),
      ),
    );
  return {
    pagesFetched: totals?.pagesFetched ?? 0,
    nativeOrders: totals?.nativeOrders ?? 0,
    emailOrders: totals?.emailOrders ?? 0,
    standaloneShipments: totals?.standaloneShipments ?? 0,
    upstream429Count: totals?.upstream429Count ?? 0,
    localDeferralCount: totals?.localDeferralCount ?? 0,
  };
}

async function resolveBackfillCounts(
  db: Database,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  fullHistory: boolean,
  progress: z.infer<typeof backfillProgressFallbackSchema> | undefined,
) {
  const summary = progress?.shopSummary;
  const cursor = progress?.shopCursor;
  const cursorCounts = cursor?.counts;
  const oldestPlacedAt = normalizeIsoDatetime(
    summary?.oldestPlacedAt ?? cursor?.oldestPlacedAt,
  );
  const lastPageAt = normalizeIsoDatetime(
    summary?.lastPageAt ?? cursor?.lastPageAt,
  );
  if (summary) {
    return {
      pagesFetched: summary.pagesFetched,
      nativeOrders: summary.nativeOrders,
      emailOrders: summary.emailOrders,
      standaloneShipments: summary.standaloneShipments,
      unresolvedOrders: summary.unresolvedOrders,
      oldestPlacedAt,
      lastPageAt,
      upstream429Count: summary.upstream429Count,
      localDeferralCount: summary.localDeferralCount,
      activity: summary.activity ?? [],
    };
  }
  if (fullHistory) {
    return {
      pagesFetched: cursorCounts?.pagesFetched ?? 0,
      nativeOrders: cursorCounts?.nativeOrders ?? 0,
      emailOrders: cursorCounts?.emailOrders ?? 0,
      standaloneShipments: cursorCounts?.standaloneShipments ?? 0,
      unresolvedOrders: 0,
      oldestPlacedAt,
      lastPageAt,
      upstream429Count: cursorCounts?.upstream429Count ?? 0,
      localDeferralCount: cursorCounts?.localDeferralCount ?? 0,
      activity: [],
    };
  }
  // Legacy dated backfill without `shopSummary`: combine completed window
  // receipts with the current in-progress window only (never double-count a
  // `done` window whose receipt was already written).
  const receipts = await sumShopSyncReceiptTotals(db, ledgerPartyId, runId);
  const current = cursor?.done ? null : cursorCounts;
  return {
    pagesFetched: receipts.pagesFetched + (current?.pagesFetched ?? 0),
    nativeOrders: receipts.nativeOrders + (current?.nativeOrders ?? 0),
    emailOrders: receipts.emailOrders + (current?.emailOrders ?? 0),
    standaloneShipments:
      receipts.standaloneShipments + (current?.standaloneShipments ?? 0),
    unresolvedOrders: 0,
    oldestPlacedAt,
    lastPageAt,
    upstream429Count:
      receipts.upstream429Count + (current?.upstream429Count ?? 0),
    localDeferralCount:
      receipts.localDeferralCount + (current?.localDeferralCount ?? 0),
    activity: [],
  };
}

/**
 * Latest member-scoped Shop backfill Run (preferring active running, then
 * paused/auth-paused, then completed/failed). Preserves dated vs all scope
 * without fabricating dates or leaking other members' runs.
 */
export async function readMemberShopBackfillStatus(
  db: Database,
  ledgerPartyId: LedgerPartyId,
): Promise<ShopBackfillStatus | null> {
  const [row] = await repositoryQueries(db)
    .select({
      id: run.id,
      shortcode: run.shortcode,
      status: run.status,
      failureCode: run.failureCode,
      dispatchError: run.dispatchError,
      input: run.input,
      progress: run.progress,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
    })
    .from(run)
    .where(
      and(
        notDeleted(run),
        isNull(run.retiredAt),
        eq(run.purpose, "shop_sync"),
        eq(run.ledgerPartyId, ledgerPartyId),
        inArray(run.status, [...BACKFILL_HEALTH_STATUSES]),
        sql`${run.input}->>'mode' = ${shopSyncInput.shape.mode.enum.backfill}`,
      ),
    )
    .orderBy(
      sql`CASE
        WHEN ${run.status} = ${runStatus.enum.running} THEN 0
        WHEN ${run.status} IN (${runStatus.enum.paused}, ${runStatus.enum.paused_auth}, ${runStatus.enum.paused_offline}) THEN 1
        ELSE 2
      END`,
      sql`coalesce(${run.endedAt}, ${run.startedAt}, ${run.createdAt}) DESC`,
      desc(run.id),
    )
    .limit(1);
  if (!row) return null;

  const parsedInput = shopSyncInput.safeParse(row.input).data;
  const parsedStatus = runStatus.safeParse(row.status).data;
  if (parsedInput?.mode !== "backfill" || !parsedStatus) return null;

  const fullHistory = isFullHistoryShopBackfill(parsedInput);
  const progress = backfillProgressFallbackSchema.safeParse(row.progress).data;
  const counts = await resolveBackfillCounts(
    db,
    ledgerPartyId,
    row.id,
    fullHistory,
    progress,
  );
  const activeOrCompleted =
    parsedStatus === runStatus.enum.running ||
    parsedStatus === runStatus.enum.completed;

  return {
    run: parseShortcodeFor("run", row.shortcode),
    scope: fullHistory ? "all" : "dated",
    status: parsedStatus,
    failureCode: row.failureCode ?? null,
    issue: activeOrCompleted ? null : (row.dispatchError ?? null),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    waitingUntil:
      parsedStatus === runStatus.enum.running
        ? normalizeIsoDatetime(progress?.waitingUntil)
        : null,
    from: fullHistory ? null : (parsedInput.from ?? null),
    to: fullHistory ? null : (parsedInput.to ?? null),
    ...counts,
  };
}

/** Pages the routine incremental sync read per household day. */
async function readIncrementalDays(
  db: Database,
  ledgerPartyId: LedgerPartyId,
): Promise<SyncActivityDay[]> {
  const today = householdLocalDate();
  const day = householdDayOfInstantSql(shopSyncWindowReceipt.completedAt);
  const rows = await repositoryQueries(db)
    .select({
      day,
      count: sql<number>`sum(${shopSyncWindowReceipt.pagesFetched})::int`,
    })
    .from(shopSyncWindowReceipt)
    .where(
      and(
        eq(shopSyncWindowReceipt.ledgerPartyId, ledgerPartyId),
        eq(
          shopSyncWindowReceipt.mode,
          shopSyncInput.shape.mode.enum.incremental,
        ),
        gte(
          shopSyncWindowReceipt.completedAt,
          householdDateTime(syncActivityFrom(today)),
        ),
      ),
    )
    .groupBy(sql`1`);
  return denseSyncDays(new Map(rows.map((r) => [r.day, r.count])), today);
}

/**
 * Latest completed incremental and dated backfill receipts plus active, paused,
 * or completed backfill progress for one member. Scopes strictly to
 * `ledgerPartyId` so another member's traffic or tracking polls never interfere.
 */
export async function readMemberShopSyncWindows(
  db: Database,
  ledgerPartyId: LedgerPartyId,
): Promise<MemberShopSyncWindows> {
  const [rows, backfill, incrementalDays] = await Promise.all([
    repositoryQueries(db)
      .selectDistinctOn([shopSyncWindowReceipt.mode], {
        mode: shopSyncWindowReceipt.mode,
        windowFrom: shopSyncWindowReceipt.windowFrom,
        windowTo: shopSyncWindowReceipt.windowTo,
        completedAt: shopSyncWindowReceipt.completedAt,
      })
      .from(shopSyncWindowReceipt)
      .where(
        and(
          eq(shopSyncWindowReceipt.ledgerPartyId, ledgerPartyId),
          inArray(shopSyncWindowReceipt.mode, ["incremental", "backfill"]),
        ),
      )
      .orderBy(
        shopSyncWindowReceipt.mode,
        desc(shopSyncWindowReceipt.completedAt),
        desc(shopSyncWindowReceipt.id),
      ),
    readMemberShopBackfillStatus(db, ledgerPartyId),
    readIncrementalDays(db, ledgerPartyId),
  ]);

  let latestIncremental: ShopSyncWindowSummary | null = null;
  let latestBackfill: ShopSyncWindowSummary | null = null;
  for (const row of rows) {
    const summary: ShopSyncWindowSummary = {
      windowFrom: row.windowFrom.toISOString(),
      windowTo: row.windowTo.toISOString(),
      completedAt: row.completedAt.toISOString(),
    };
    if (row.mode === "incremental") latestIncremental = summary;
    else if (row.mode === "backfill") latestBackfill = summary;
  }
  return { latestIncremental, latestBackfill, backfill, incrementalDays };
}
