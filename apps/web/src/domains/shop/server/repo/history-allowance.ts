import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { QUIET_HOURS_END } from "@cubby/schemas/values/client-constants";
import {
  and,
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

import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { getExternalAccountNamespace } from "~/server/cf-env";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { shopSyncWindowReceipt } from "~/server/db/retained-tables";
import { ledgerParty, run } from "~/server/db/schema";
import { externalAccountStub } from "~/server/generic/external-account/client";

const SHOP_HISTORY_BASE_PAGES_PER_DAY = 2;
const SHOP_HISTORY_BONUS_PAGES_PER_DAY = 3;
export const SHOP_HISTORY_ALLOWANCE_KEY = "shop:history-allowance";

const historyAllowanceSchema = z.object({
  day: z.iso.date(),
  firstTrackedDay: z.iso.date(),
  lastThrottledDay: z.iso.date().nullable(),
  accounts: z.record(
    z.uuid(),
    z.object({
      attempts: z.int().nonnegative(),
      secondAttemptAt: z.iso.datetime().nullable(),
      /** Map of `attemptKey -> ISO timestamp` for deduplicating duplicate deliveries. */
      claimedKeys: z.record(z.string(), z.iso.datetime()).optional(),
    }),
  ),
});

export type ShopHistoryAllowanceState = z.infer<typeof historyAllowanceSchema>;

type DenialReason =
  | "shop_refused_today"
  | "daily_limit_reached"
  | "awaiting_fresh_orders"
  | "awaiting_fresh_orders_for_third_page"
  | "attempt_in_flight";

type ShopHistoryAllowanceClaim =
  | { allowed: true; attemptNumber: number; dailyCap: number; day: string }
  | {
      allowed: false;
      reason: DenialReason;
      retryAt: Date;
      day: string;
      attempts: number;
      dailyCap: number;
    };

const FRESH_MODES = ["incremental", "tracking"] as const;
const FRESH_RETRY_MS = 5 * 60_000;
/** Lease window during which a duplicate delivery for the same step skips fetching Shop. */
const SHOP_ATTEMPT_IN_FLIGHT_MS = 90_000;
const SHOP_ATTEMPT_IN_FLIGHT_RETRY_MS = 15_000;

function hasCleanPriorShopHistoryDay(
  state: ShopHistoryAllowanceState,
): boolean {
  const yesterday = shiftPlainDate(state.day, -1);
  return (
    state.firstTrackedDay <= yesterday &&
    state.lastThrottledDay !== state.day &&
    state.lastThrottledDay !== yesterday
  );
}

function dailyPageCap(
  state: ShopHistoryAllowanceState,
  priorDayHad429: boolean,
) {
  return hasCleanPriorShopHistoryDay(state) && !priorDayHad429
    ? SHOP_HISTORY_BONUS_PAGES_PER_DAY
    : SHOP_HISTORY_BASE_PAGES_PER_DAY;
}

export function evaluateShopHistoryPageAttempt(
  state: ShopHistoryAllowanceState,
  party: LedgerPartyId,
  now: Date,
  checks: {
    priorDayHad429: boolean;
    freshOrdersCurrent: boolean;
    freshOrdersAfterSecondAttempt: boolean;
  },
): ShopHistoryAllowanceClaim {
  const { day } = state;
  const attempts = state.accounts[party]?.attempts ?? 0;
  const dailyCap = dailyPageCap(state, checks.priorDayHad429);

  const deny = (
    reason: DenialReason,
    retryAt: Date,
  ): ShopHistoryAllowanceClaim => ({
    allowed: false,
    reason,
    retryAt,
    day,
    attempts,
    dailyCap,
  });

  const tomorrowMorning = householdDateTime(
    shiftPlainDate(day, 1),
    QUIET_HOURS_END * 60,
  );
  if (state.lastThrottledDay === day)
    return deny("shop_refused_today", tomorrowMorning);
  if (attempts >= dailyCap) return deny("daily_limit_reached", tomorrowMorning);

  const nextFreshCheck = new Date(now.getTime() + FRESH_RETRY_MS);
  if (!checks.freshOrdersCurrent)
    return deny("awaiting_fresh_orders", nextFreshCheck);
  if (
    attempts === SHOP_HISTORY_BASE_PAGES_PER_DAY &&
    !checks.freshOrdersAfterSecondAttempt
  ) {
    return deny("awaiting_fresh_orders_for_third_page", nextFreshCheck);
  }

  return { allowed: true, attemptNumber: attempts + 1, dailyCap, day };
}

async function resolveConnectedParties(
  db: Database,
  party: LedgerPartyId,
  connectedParties?: readonly LedgerPartyId[],
): Promise<readonly LedgerPartyId[]> {
  if (connectedParties) return connectedParties;
  const namespace = getExternalAccountNamespace();
  if (!namespace) return [party];

  const connected: LedgerPartyId[] = [];
  const memberRows = await repositoryQueries(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.kind, "member"),
        isNotNull(ledgerParty.userId),
        notDeleted(ledgerParty),
      ),
    );
  const statuses = await Promise.all(
    memberRows.map((member) =>
      externalAccountStub("shop", member.id, namespace)?.status(),
    ),
  );
  for (let i = 0; i < memberRows.length; i += 1) {
    if (statuses[i]?.connected) connected.push(memberRows[i]!.id);
  }
  return connected;
}

async function areFreshShopSyncsCurrent(
  db: Database,
  party: LedgerPartyId,
  connectedParties: readonly LedgerPartyId[],
  day: string,
  secondAttemptAt: string | null,
) {
  if (!connectedParties.includes(party)) {
    return { freshOrdersCurrent: false, freshOrdersAfterSecondAttempt: false };
  }

  const mode = sql<(typeof FRESH_MODES)[number]>`${run.input}->>'mode'`;
  const rows = await repositoryQueries(db)
    .select({
      party: run.ledgerPartyId,
      mode,
      status: run.status,
      endedAt: run.endedAt,
    })
    .from(run)
    .where(
      and(
        notDeleted(run),
        isNull(run.retiredAt),
        eq(run.purpose, "shop_sync"),
        inArray(run.ledgerPartyId, connectedParties),
        inArray(mode, FRESH_MODES),
        or(
          eq(run.status, "running"),
          and(
            eq(run.status, "completed"),
            gte(run.endedAt, householdDateTime(day)),
            lt(run.endedAt, householdDateTime(shiftPlainDate(day, 1))),
          ),
        ),
      ),
    );

  const hasCompletedBoth = (id: LedgerPartyId, after?: Date) =>
    FRESH_MODES.every((freshMode) =>
      rows.some(
        (row) =>
          row.party === id &&
          row.mode === freshMode &&
          row.status === "completed" &&
          row.endedAt !== null &&
          (after === undefined || row.endedAt > after),
      ),
    );

  return {
    freshOrdersCurrent:
      !rows.some((row) => row.status === "running") &&
      connectedParties.every((id) => hasCompletedBoth(id)),
    freshOrdersAfterSecondAttempt:
      secondAttemptAt !== null &&
      hasCompletedBoth(party, new Date(secondAttemptAt)),
  };
}

async function priorDayHadShop429(db: Database, day: string): Promise<boolean> {
  const [receipt] = await repositoryQueries(db)
    .select({ id: shopSyncWindowReceipt.id })
    .from(shopSyncWindowReceipt)
    .where(
      and(
        gt(shopSyncWindowReceipt.upstream429Count, 0),
        gte(
          shopSyncWindowReceipt.completedAt,
          householdDateTime(shiftPlainDate(day, -1)),
        ),
        lt(shopSyncWindowReceipt.completedAt, householdDateTime(day)),
      ),
    )
    .limit(1);
  return receipt !== undefined;
}

async function readStoredAllowance(
  db: Database,
): Promise<ShopHistoryAllowanceState | null> {
  const [row] = await repositoryQueries(db)
    .select({ payload: observabilitySnapshot.payload })
    .from(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, SHOP_HISTORY_ALLOWANCE_KEY));
  return row ? historyAllowanceSchema.parse(row.payload) : null;
}

function stateForDay(
  state: ShopHistoryAllowanceState | null,
  day: string,
): ShopHistoryAllowanceState {
  if (!state)
    return { day, firstTrackedDay: day, lastThrottledDay: null, accounts: {} };
  return state.day === day ? state : { ...state, day, accounts: {} };
}

export async function readShopHistoryAllowanceState(
  db: Database,
  now = new Date(),
): Promise<ShopHistoryAllowanceState> {
  return stateForDay(await readStoredAllowance(db), householdLocalDate(now));
}

async function writeShopHistoryAllowanceState(
  db: Database,
  payload: ShopHistoryAllowanceState,
  computedAt: Date,
): Promise<void> {
  await repositoryQueries(db)
    .insert(observabilitySnapshot)
    .values({ key: SHOP_HISTORY_ALLOWANCE_KEY, payload, computedAt })
    .onConflictDoUpdate({
      target: observabilitySnapshot.key,
      set: { payload, computedAt },
    });
}

export async function claimShopHistoryPageAttempt(
  db: Database,
  party: LedgerPartyId,
  options?: {
    now?: Date;
    connectedParties?: readonly LedgerPartyId[];
    /** Idempotency key for one Run step delivery (e.g. `runId:gen:seq:fails`). */
    attemptKey?: string;
  },
): Promise<ShopHistoryAllowanceClaim> {
  // Resolve account RPCs before entering the household transaction.
  const connectedParties = await resolveConnectedParties(
    db,
    party,
    options?.connectedParties,
  );
  return repositoryTransactionDatabase(db, async (tx) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "shop-history-allowance",
      "household",
    );
    const now = options?.now ?? new Date();
    const stored = await readStoredAllowance(tx);
    const state = stateForDay(stored, householdLocalDate(now));
    const account = state.accounts[party];

    // Check receipt evidence whenever the snapshot would otherwise grant a clean day.
    const priorDayHad429 =
      hasCleanPriorShopHistoryDay(state) &&
      (await priorDayHadShop429(tx, state.day));
    const cap = dailyPageCap(state, priorDayHad429);

    // Duplicate deliveries for the exact same Run generation + step + retry
    // must NOT send a second upstream request to Shop while the first delivery
    // is still in flight; after the lease expires, a crash retry reuses the
    // charged slot without double-charging `attempts` (unless Shop refused).
    if (
      options?.attemptKey &&
      state.lastThrottledDay !== state.day &&
      account
    ) {
      const priorClaimedAtIso = account.claimedKeys?.[options.attemptKey];
      if (priorClaimedAtIso) {
        const priorClaimedAtMs = Date.parse(priorClaimedAtIso);
        if (
          Number.isFinite(priorClaimedAtMs) &&
          now.getTime() - priorClaimedAtMs < SHOP_ATTEMPT_IN_FLIGHT_MS
        ) {
          return {
            allowed: false,
            reason: "attempt_in_flight",
            retryAt: new Date(now.getTime() + SHOP_ATTEMPT_IN_FLIGHT_RETRY_MS),
            day: state.day,
            attempts: account.attempts,
            dailyCap: cap,
          };
        }
        const refreshedKeys: Record<string, string> = {
          ...account.claimedKeys,
          [options.attemptKey]: now.toISOString(),
        };
        state.accounts[party] = {
          attempts: account.attempts,
          secondAttemptAt: account.secondAttemptAt ?? null,
          claimedKeys: refreshedKeys,
        };
        await writeShopHistoryAllowanceState(tx, state, now);
        return {
          allowed: true,
          attemptNumber: account.attempts,
          dailyCap: cap,
          day: state.day,
        };
      }
    }

    const needsFreshOrders =
      state.lastThrottledDay !== state.day && (account?.attempts ?? 0) < cap;
    const freshness = needsFreshOrders
      ? await areFreshShopSyncsCurrent(
          tx,
          party,
          connectedParties,
          state.day,
          account?.secondAttemptAt ?? null,
        )
      : { freshOrdersCurrent: false, freshOrdersAfterSecondAttempt: false };

    const claim = evaluateShopHistoryPageAttempt(state, party, now, {
      ...freshness,
      priorDayHad429,
    });
    if (claim.allowed) {
      const priorEntries = Object.entries(account?.claimedKeys ?? {});
      const trimmedEntries = priorEntries.slice(-31);
      const claimedKeys = options?.attemptKey
        ? Object.fromEntries([
            ...trimmedEntries,
            [options.attemptKey, now.toISOString()],
          ])
        : priorEntries.length
          ? Object.fromEntries(priorEntries)
          : undefined;
      state.accounts[party] = {
        attempts: claim.attemptNumber,
        secondAttemptAt:
          claim.attemptNumber === SHOP_HISTORY_BASE_PAGES_PER_DAY
            ? now.toISOString()
            : (account?.secondAttemptAt ?? null),
        ...(claimedKeys ? { claimedKeys } : {}),
      };
    }
    if (claim.allowed || !stored) {
      await writeShopHistoryAllowanceState(tx, state, now);
    }
    return claim;
  });
}

export async function recordShopHistoryRefusal(
  db: Database,
  now?: Date,
): Promise<void> {
  await repositoryTransactionDatabase(db, async (tx) => {
    await advisoryXactLock(
      repositoryQueries(tx),
      "shop-history-allowance",
      "household",
    );
    const refusedAt = now ?? new Date();
    const refusedDay = householdLocalDate(refusedAt);
    const stored = await readStoredAllowance(tx);
    // A delayed refusal from yesterday must not erase today's attempts.
    const state =
      stored && stored.day > refusedDay
        ? stored
        : stateForDay(stored, refusedDay);
    if (state.lastThrottledDay !== null && state.lastThrottledDay >= refusedDay)
      return;
    state.lastThrottledDay = refusedDay;
    await writeShopHistoryAllowanceState(tx, state, refusedAt);
  });
}
