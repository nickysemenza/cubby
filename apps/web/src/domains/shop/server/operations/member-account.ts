import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type {
  ShopConnectionStatus,
  ShopStatus,
} from "~/domains/shop/shop.contract";
import { createAppError } from "~/server/errors/app-error";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

import { readMemberShopSyncWindows } from "../repo/sync-health";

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
 * counters and latest incremental/backfill receipts. Returns `syncHealth: null`
 * while disconnected so device sign-in polling skips Postgres.
 */
export async function memberShopConnectionStatus(
  context: AuthenticatedRequestContext,
  action: (account: ExternalAccountRpc) => Promise<ShopStatus> = (account) =>
    account.status(),
): Promise<ShopConnectionStatus> {
  const { party, account } = await memberShopAccount(context);
  const status = await action(account);
  if (!status.connected) return { ...status, syncHealth: null };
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
    },
  };
}
