import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type {
  ShopConnectionStatus,
  ShopStatus,
} from "~/domains/shop/shop.contract";
import { createAppError } from "~/server/errors/app-error";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

import {
  ACTIVE_OR_PAUSED_BACKFILL_STATUSES,
  readMemberShopBackfillStatus,
  readMemberShopSyncWindows,
} from "../repo/sync-health";

export async function memberShopAccount(context: AuthenticatedRequestContext) {
  requireMemberControl(context.actorContext);
  const party = await context.currentParty();
  if (!party)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Link this login to a household member in Settings first.",
    );
  const account = externalAccountStub("shop", party.id);
  if (!account) throw new Error("Shop storage is unavailable.");
  return { party, account };
}

/**
 * Runs a member Shop account action and attaches that member's rate gate
 * counters, latest incremental/backfill receipts, and backfill progress.
 * Skips Postgres during active device sign-in polling. When disconnected
 * outside device sign-in, still surfaces any active or paused backfill so auth
 * loss never hides in-flight progress while never-connected accounts stay null.
 */
export async function memberShopConnectionStatus(
  context: AuthenticatedRequestContext,
  action: (
    account: ExternalAccountRpc,
    party: Awaited<ReturnType<typeof memberShopAccount>>["party"],
  ) => Promise<ShopStatus> = (account) => account.status(),
): Promise<ShopConnectionStatus> {
  const { party, account } = await memberShopAccount(context);
  const status = await action(account, party);
  if (!status.connected) {
    if (status.device) return { ...status, syncHealth: null };
    const backfill = await readMemberShopBackfillStatus(context.db, party.id);
    if (!backfill || !ACTIVE_OR_PAUSED_BACKFILL_STATUSES.has(backfill.status)) {
      return { ...status, syncHealth: null };
    }
    return {
      ...status,
      syncHealth: {
        upstream429Count: 0,
        localDeferralCount: 0,
        latestIncremental: null,
        latestBackfill: null,
        backfill,
      },
    };
  }
  const [gate, windows] = await Promise.all([
    account.gateState(),
    readMemberShopSyncWindows(context.db, party.id),
  ]);
  return {
    ...status,
    syncHealth: {
      upstream429Count: gate.upstream429Count,
      localDeferralCount: gate.localDeferralCount,
      latestIncremental: windows.latestIncremental,
      latestBackfill: windows.latestBackfill,
      backfill: windows.backfill,
    },
  };
}
