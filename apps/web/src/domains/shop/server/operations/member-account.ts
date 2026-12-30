import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";

import { resolveTargetMemberParty } from "~/domains/ledger-party/server/repo/target-member";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type {
  ShopConnectionStatus,
  ShopStatus,
} from "~/domains/shop/shop.contract";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

import {
  ACTIVE_OR_PAUSED_BACKFILL_STATUSES,
  readMemberShopBackfillStatus,
  readMemberShopSyncWindows,
} from "../repo/sync-health";

export async function memberShopAccount(
  context: AuthenticatedRequestContext,
  targetMember?: LedgerPartyShortcode,
) {
  requireMemberControl(context.actorContext);
  const { party, userId } = await resolveTargetMemberParty(
    context,
    targetMember,
  );
  const account = externalAccountStub("shop", party.id);
  if (!account) throw new Error("Shop storage is unavailable.");
  return { party, userId, account };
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
  targetMember?: LedgerPartyShortcode,
): Promise<ShopConnectionStatus> {
  const { party, account } = await memberShopAccount(context, targetMember);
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
        lastUpstream429At: null,
        incrementalDays: [],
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
      lastUpstream429At: gate.lastUpstream429At,
      incrementalDays: windows.incrementalDays,
      latestIncremental: windows.latestIncremental,
      latestBackfill: windows.latestBackfill,
      backfill: windows.backfill,
    },
  };
}
