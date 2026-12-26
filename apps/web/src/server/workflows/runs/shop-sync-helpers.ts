import {
  isFullHistoryShopBackfill,
  shopBackfillSummarySchema,
  type ShopBackfillSummary,
  type ShopBackfillUnresolvedSample,
  type ShopSyncInput,
} from "@cubby/schemas/run-fields";
import { z } from "zod";

import type {
  ShopOrderSearch,
  ShopSyncMode,
} from "~/domains/shop/server/policy/read";
import {
  scrubText,
  wellFormedShopText,
} from "~/domains/shop/server/policy/scrub";
import { shiftPlainDate } from "~/lib/household-date";
import {
  isLockContention,
  isPgDeadlock,
  isTransactionTimeout,
  isTransientConnectionError,
} from "~/server/errors/db-errors";

const MS_PER_DAY = 86_400_000;

export const MAX_SHOP_SYNC_RETRIES = 3;
export const MAX_FULL_HISTORY_CURSOR_RESETS = 1;
const MAX_UNRESOLVED_SAMPLES = 10;

const SHOP_RETRY_DELAYS_SECONDS = [15, 60, 300] as const;

export function shopRetryDelaySeconds(failures: number): number {
  const index = Math.min(
    Math.max(failures - 1, 0),
    SHOP_RETRY_DELAYS_SECONDS.length - 1,
  );
  return SHOP_RETRY_DELAYS_SECONDS[index]!;
}

export const shopWindowCountsSchema = z.object({
  nativeOrders: z.int().nonnegative().default(0),
  emailOrders: z.int().nonnegative().default(0),
  standaloneShipments: z.int().nonnegative().default(0),
  pagesFetched: z.int().nonnegative().default(0),
  upstream429Count: z.int().nonnegative().default(0),
  localDeferralCount: z.int().nonnegative().default(0),
});
export type ShopWindowCounts = z.infer<typeof shopWindowCountsSchema>;

const skippedShopDaySchema = z.object({
  day: z.iso.date(),
  detail: z.string().nullable(),
});

const shopSyncDatedCursorSchema = z.object({
  scope: z.undefined().optional(),
  from: z.iso.date(),
  to: z.iso.date(),
  recent: z.boolean().optional(),
  rejectedOnce: z.boolean().optional(),
  cursor: z.string().optional(),
  counts: shopWindowCountsSchema.optional(),
  windowOrderIds: z.array(z.string()).optional(),
  skippedDays: z.array(skippedShopDaySchema).optional(),
  lastCoveredTo: z.iso.date().optional(),
  consecutiveFailures: z.int().nonnegative().optional(),
  done: z.boolean().optional(),
});

const shopSyncAllCursorSchema = z.object({
  scope: z.literal("all"),
  cursor: z.string().optional(),
  counts: shopWindowCountsSchema.optional(),
  oldestPlacedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  lastPageAt: z.iso.datetime({ offset: true }).nullable().optional(),
  consecutiveFailures: z.int().nonnegative().optional(),
  cursorResets: z.int().nonnegative().optional(),
  lastCursorResetPages: z.int().nonnegative().optional(),
  cursorExpired: z.boolean().optional(),
  done: z.boolean().optional(),
});
export type ShopSyncAllCursor = z.infer<typeof shopSyncAllCursorSchema>;

const shopSyncCursorSchema = z.union([
  shopSyncAllCursorSchema,
  shopSyncDatedCursorSchema,
]);
export type ShopSyncCursor = z.infer<typeof shopSyncCursorSchema>;

export const shopSyncProgressSchema = z.object({
  shopCursor: shopSyncCursorSchema.optional(),
  shopSummary: shopBackfillSummarySchema.optional(),
  waitingUntil: z.iso.datetime({ offset: true }).optional(),
  /** When the one queued backstop step for this Run is due. */
  shopBackstopAt: z.iso.datetime({ offset: true }).optional(),
  /** Monotonic checkpoint sequence for CAS fencing against duplicate wakes. */
  shopStepSeq: z.int().nonnegative().optional(),
});

const shopPaginationSchema = z.object({
  has_next_page: z.boolean(),
  cursor: z.string().nullish(),
  end_cursor: z.string().nullish(),
  next_cursor: z.string().nullish(),
});

export function shopStepSeqOf(progress: unknown): number {
  return shopSyncProgressSchema.safeParse(progress).data?.shopStepSeq ?? 0;
}

export function windowEndDate(
  mode: ShopSyncMode,
  from: string,
  to: string,
): string {
  return mode === "backfill" ? [shiftPlainDate(from, 13), to].sort()[0]! : to;
}

export function midpointPlainDate(from: string, to: string): string {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const days = Math.floor((end - start) / MS_PER_DAY);
  return shiftPlainDate(from, Math.floor(days / 2));
}

/**
 * Reset traversal-scoped counts and summary for a fresh full-history pass
 * (after an expired-cursor recovery or manual resume) while preserving
 * Run-level rate-limit counters so restarted traversals never double-count.
 */
export function resetFullHistoryTraversal(
  priorCounts: ShopWindowCounts,
  priorSummary: ShopBackfillSummary,
): {
  counts: ShopWindowCounts;
  summary: ShopBackfillSummary;
} {
  const upstream429Count = Math.max(
    priorCounts.upstream429Count,
    priorSummary.upstream429Count,
  );
  const localDeferralCount = Math.max(
    priorCounts.localDeferralCount,
    priorSummary.localDeferralCount,
  );
  return {
    counts: {
      nativeOrders: 0,
      emailOrders: 0,
      standaloneShipments: 0,
      pagesFetched: 0,
      upstream429Count,
      localDeferralCount,
    },
    summary: {
      pagesFetched: 0,
      nativeOrders: 0,
      emailOrders: 0,
      standaloneShipments: 0,
      upstream429Count,
      localDeferralCount,
      unresolvedOrders: 0,
      oldestPlacedAt: null,
      lastPageAt: null,
    },
  };
}

export function resolveShopSyncState(
  input: ShopSyncInput,
  savedCursor: ShopSyncCursor | undefined,
  savedSummary: ShopBackfillSummary | undefined,
): {
  page: ShopSyncCursor;
  priorSummary: ShopBackfillSummary;
} {
  const baseSummary = shopBackfillSummarySchema.parse(savedSummary ?? {});
  if (isFullHistoryShopBackfill(input)) {
    if (savedCursor?.scope === "all") {
      if (savedCursor.cursorExpired) {
        const fresh = resetFullHistoryTraversal(
          shopWindowCountsSchema.parse(savedCursor.counts ?? {}),
          baseSummary,
        );
        return {
          page: {
            scope: "all",
            counts: fresh.counts,
          },
          priorSummary: fresh.summary,
        };
      }
      return { page: savedCursor, priorSummary: baseSummary };
    }
    return { page: { scope: "all" }, priorSummary: baseSummary };
  }
  if (savedCursor && savedCursor.scope !== "all") {
    return { page: savedCursor, priorSummary: baseSummary };
  }
  const from = input.from!;
  const to = input.to!;
  return {
    page: {
      from,
      to: windowEndDate(input.mode, from, to),
      // Incremental Runs page the recent date window; in-progress orders are
      // the separate `tracking` poll.
      ...(input.mode === "incremental" && { recent: true }),
      ...(input.mode === "tracking" && { recent: false }),
    },
    priorSummary: baseSummary,
  };
}

export const shopWindowBounded = (
  mode: ShopSyncMode,
  page: ShopSyncCursor,
): boolean => {
  if (page.scope === "all") return false;
  return (
    mode === "backfill" || (mode === "incremental" && page.recent !== false)
  );
};

/**
 * `tracking` polls only Shop's in-progress orders (no date window);
 * full-history `backfill` (`scope: "all"`) polls `status: "all"` without date
 * bounds; dated `incremental` and `backfill` page date windows of every order.
 */
export function buildShopSearchRequest(
  mode: ShopSyncMode,
  page: ShopSyncCursor,
): ShopOrderSearch {
  if (page.scope === "all") {
    return {
      filters: { status: "all" },
      pagination: { limit: 10, ...(page.cursor && { cursor: page.cursor }) },
    };
  }
  const bounded = shopWindowBounded(mode, page);
  return {
    filters: {
      status: bounded ? "all" : "in_progress",
      ...(bounded && { date: { from: page.from, to: page.to } }),
    },
    pagination: { limit: 10, ...(page.cursor && { cursor: page.cursor }) },
  };
}

function nextShopCursorToken(rawPagination: unknown): string | undefined {
  const parsed = shopPaginationSchema.safeParse(rawPagination).data;
  if (!parsed?.has_next_page) return undefined;
  const raw = parsed.next_cursor ?? parsed.end_cursor ?? parsed.cursor;
  const token = typeof raw === "string" ? raw.trim() : "";
  return token || undefined;
}

export type FullHistoryPaginationResult =
  | { kind: "exhausted" }
  | { kind: "next"; cursor: string }
  | {
      kind: "invalid";
      reason: "missing_pagination" | "missing_cursor" | "repeated_cursor";
      detail: string;
    };

/**
 * Strict pagination parser for full-history backfills: ONLY an explicit
 * `has_next_page: false` ends the backfill. Missing/malformed pagination,
 * `has_next_page: true` without a usable cursor, or a repeated cursor must
 * never complete the Run.
 */
export function parseFullHistoryPagination(
  rawPagination: unknown,
  currentCursor: string | undefined,
): FullHistoryPaginationResult {
  const parsed = shopPaginationSchema.safeParse(rawPagination);
  if (!parsed.success) {
    return {
      kind: "invalid",
      reason: "missing_pagination",
      detail:
        "Shop response omitted or returned malformed pagination metadata.",
    };
  }
  if (!parsed.data.has_next_page) {
    return { kind: "exhausted" };
  }
  const rawToken =
    parsed.data.next_cursor ?? parsed.data.end_cursor ?? parsed.data.cursor;
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!token) {
    return {
      kind: "invalid",
      reason: "missing_cursor",
      detail:
        "Shop indicated more pages (has_next_page: true) without a pagination cursor.",
    };
  }
  if (currentCursor !== undefined && token === currentCursor) {
    return {
      kind: "invalid",
      reason: "repeated_cursor",
      detail: "Shop returned the same pagination cursor twice in a row.",
    };
  }
  return { kind: "next", cursor: token };
}

export function minPlacedAtIso(
  prior: string | null | undefined,
  placedDates: readonly (Date | null)[],
): string | null {
  let oldestMs =
    prior && Number.isFinite(Date.parse(prior)) ? Date.parse(prior) : Infinity;
  for (const placed of placedDates) {
    if (!placed) continue;
    const ms = placed.getTime();
    if (Number.isFinite(ms) && ms < oldestMs) oldestMs = ms;
  }
  return Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : null;
}

function sanitizeUnresolvedSample(
  sample: ShopBackfillUnresolvedSample,
): ShopBackfillUnresolvedSample {
  return {
    shopOrder: scrubText(sample.shopOrder).trim() || "(missing id)",
    sellerName: sample.sellerName
      ? scrubText(sample.sellerName).trim() || null
      : null,
    reason: wellFormedShopText(scrubText(sample.reason).slice(0, 240)),
  };
}

export function mergeUnresolvedSamples(
  existing: readonly ShopBackfillUnresolvedSample[] | undefined,
  additions: readonly ShopBackfillUnresolvedSample[],
): ShopBackfillUnresolvedSample[] | undefined {
  if (!additions.length) {
    return existing?.length
      ? existing.map(sanitizeUnresolvedSample).slice(-MAX_UNRESOLVED_SAMPLES)
      : undefined;
  }
  const byOrder = new Map<string, ShopBackfillUnresolvedSample>();
  for (const sample of existing ?? []) {
    const clean = sanitizeUnresolvedSample(sample);
    byOrder.set(clean.shopOrder, clean);
  }
  for (const sample of additions) {
    const clean = sanitizeUnresolvedSample(sample);
    byOrder.set(clean.shopOrder, clean);
  }
  return [...byOrder.values()].slice(-MAX_UNRESOLVED_SAMPLES);
}

export function isShopAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /connect shop|authorization expired|removed account access|invalid_grant|invalid_client|invalid_refresh_token|refresh_token_expired|refresh_token_invalidated|refresh_token_reused|token_expired|unauthorized|unauthenticated|\bHTTP\s+(?:401|403)\b/iu.test(
    message,
  );
}

export function isShopExpiredCursorDetail(detail: string | undefined): boolean {
  if (!detail) return false;
  return /\b(?:cursor|page.?token|pagination)\b.*\b(?:expired|invalid|stale|malformed|unknown|not found)\b|\b(?:expired|invalid|stale|malformed)\b.*\b(?:cursor|page.?token|pagination)\b/iu.test(
    detail,
  );
}

export function isTransientShopInfraError(error: unknown): boolean {
  return (
    isTransactionTimeout(error) ||
    isTransientConnectionError(error, { allowBareSocketErrors: false }) ||
    isLockContention(error) ||
    isPgDeadlock(error)
  );
}

export function buildNextShopSummary(input: {
  priorSummary: ShopBackfillSummary;
  fullHistory: boolean;
  pageCounts: ShopWindowCounts;
  pageDelta: {
    nativeOrders: number;
    emailOrders: number;
    standaloneShipments: number;
  };
  oldestPlacedAt: string | null;
  lastPageAt: string;
  unresolvedAdditions: readonly ShopBackfillUnresolvedSample[];
}): ShopBackfillSummary {
  const {
    priorSummary,
    fullHistory,
    pageCounts,
    pageDelta,
    oldestPlacedAt,
    lastPageAt,
    unresolvedAdditions,
  } = input;
  const unresolvedSamples = mergeUnresolvedSamples(
    priorSummary.unresolvedSamples,
    unresolvedAdditions,
  );
  if (fullHistory) {
    return {
      pagesFetched: pageCounts.pagesFetched,
      nativeOrders: pageCounts.nativeOrders,
      emailOrders: pageCounts.emailOrders,
      standaloneShipments: pageCounts.standaloneShipments,
      upstream429Count: pageCounts.upstream429Count,
      localDeferralCount: pageCounts.localDeferralCount,
      unresolvedOrders:
        priorSummary.unresolvedOrders + unresolvedAdditions.length,
      ...(unresolvedSamples ? { unresolvedSamples } : {}),
      oldestPlacedAt,
      lastPageAt,
    };
  }
  return {
    pagesFetched: priorSummary.pagesFetched + 1,
    nativeOrders: priorSummary.nativeOrders + pageDelta.nativeOrders,
    emailOrders: priorSummary.emailOrders + pageDelta.emailOrders,
    standaloneShipments:
      priorSummary.standaloneShipments + pageDelta.standaloneShipments,
    upstream429Count: Math.max(
      priorSummary.upstream429Count,
      pageCounts.upstream429Count,
    ),
    localDeferralCount: Math.max(
      priorSummary.localDeferralCount,
      pageCounts.localDeferralCount,
    ),
    unresolvedOrders:
      priorSummary.unresolvedOrders + unresolvedAdditions.length,
    ...(unresolvedSamples ? { unresolvedSamples } : {}),
    oldestPlacedAt,
    lastPageAt,
  };
}

export type PlannedShopCursorTransition = {
  nextCursor: ShopSyncCursor;
  writeReceipt: boolean;
  completeRun: boolean;
  provenCoveredThrough: string | null;
};

export function planNextShopCursor(input: {
  parsedInput: ShopSyncInput;
  page: ShopSyncCursor;
  counts: ShopWindowCounts;
  windowOrderIds: string[];
  oldestPlacedAt: string | null;
  pageNowIso: string;
  rawPagination: unknown;
  fullHistoryExhausted: boolean;
  fullHistoryNextCursor: string | undefined;
}): PlannedShopCursorTransition {
  const {
    parsedInput,
    page,
    counts,
    windowOrderIds,
    oldestPlacedAt,
    pageNowIso,
    rawPagination,
    fullHistoryExhausted,
    fullHistoryNextCursor,
  } = input;
  if (page.scope === "all") {
    // Once a restarted traversal progresses past the prior cursor-expiry depth,
    // clear its reset counter so a later expiry deeper in history can recover.
    const clearedReset =
      page.lastCursorResetPages !== undefined &&
      counts.pagesFetched > page.lastCursorResetPages;
    return {
      nextCursor: {
        scope: "all",
        ...(fullHistoryExhausted
          ? { done: true, cursor: undefined }
          : { cursor: fullHistoryNextCursor }),
        counts,
        oldestPlacedAt,
        lastPageAt: pageNowIso,
        consecutiveFailures: 0,
        ...(clearedReset
          ? {}
          : {
              ...(page.cursorResets !== undefined
                ? { cursorResets: page.cursorResets }
                : {}),
              ...(page.lastCursorResetPages !== undefined
                ? { lastCursorResetPages: page.lastCursorResetPages }
                : {}),
            }),
      },
      writeReceipt: false,
      completeRun: fullHistoryExhausted,
      provenCoveredThrough: null,
    };
  }
  const bounded = shopWindowBounded(parsedInput.mode, page);
  const nextToken = nextShopCursorToken(rawPagination);
  if (nextToken) {
    return {
      nextCursor: {
        ...page,
        cursor: nextToken,
        counts,
        windowOrderIds,
        consecutiveFailures: 0,
      },
      writeReceipt: false,
      completeRun: false,
      provenCoveredThrough: null,
    };
  }
  if (parsedInput.mode === "tracking") {
    return {
      nextCursor: {
        ...page,
        done: true,
        cursor: undefined,
        counts,
        consecutiveFailures: 0,
      },
      writeReceipt: false,
      completeRun: true,
      provenCoveredThrough: null,
    };
  }
  if (!bounded) {
    return {
      nextCursor: {
        from: parsedInput.from!,
        to: parsedInput.to!,
        recent: true,
        skippedDays: page.skippedDays,
        lastCoveredTo: page.lastCoveredTo,
        consecutiveFailures: 0,
      },
      writeReceipt: false,
      completeRun: false,
      provenCoveredThrough: null,
    };
  }
  const nextFrom = shiftPlainDate(page.to, 1);
  const covered = page.to;
  if (nextFrom > parsedInput.to!) {
    return {
      nextCursor: {
        ...page,
        done: true,
        cursor: undefined,
        counts,
        windowOrderIds,
        lastCoveredTo: covered,
        consecutiveFailures: 0,
      },
      writeReceipt: true,
      completeRun: true,
      provenCoveredThrough: covered,
    };
  }
  return {
    nextCursor: {
      from: nextFrom,
      to: windowEndDate(parsedInput.mode, nextFrom, parsedInput.to!),
      recent: page.recent,
      skippedDays: page.skippedDays,
      lastCoveredTo: covered,
      consecutiveFailures: 0,
    },
    writeReceipt: true,
    completeRun: false,
    provenCoveredThrough: null,
  };
}
