import type { BrowserCompanionGrantSummary } from "@cubby/schemas/browser-companion";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";

import { browserCompanion } from "~/integrations/tanstack-query/generated/domains/browserCompanion.gen";

/**
 * The member's Browser Companion as Cubby web reads it: one overview query
 * (`browserCompanion.overview`) that Settings and Work → Laptop share, plus
 * the member's writes, whose invalidation tags refresh it.
 */
export function useBrowserCompanionOverview(member?: LedgerPartyShortcode) {
  const selfOverview = useQuery({
    ...browserCompanion.overview.queryOptions(),
    enabled: !member,
  });
  const memberOverview = useQuery({
    ...browserCompanion.memberOverview.queryOptions(
      member ? { member } : undefined,
    ),
    enabled: Boolean(member),
  });
  return member ? memberOverview : selfOverview;
}

export function useRevokeBrowserGrant() {
  return useMutation(browserCompanion.revokeGrant.mutationOptions());
}

export function useRevokeMemberBrowserGrant() {
  return useMutation(browserCompanion.revokeMemberGrant.mutationOptions());
}

const ACTIVE_BROWSER_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export const isRecentlyActiveGrant = (
  grant: BrowserCompanionGrantSummary,
  nowMs = Date.now(),
) => {
  if (grant.revokedAt !== null || !grant.lastSeenAt) return false;
  const seenMs = Date.parse(grant.lastSeenAt);
  return Number.isFinite(seenMs) && nowMs - seenMs <= ACTIVE_BROWSER_WINDOW_MS;
};

export const liveGrants = (
  grants: readonly BrowserCompanionGrantSummary[],
  nowMs: number,
) => grants.filter((grant) => isRecentlyActiveGrant(grant, nowMs));

/** Whether a synced live browser grant lacks broad HTTPS host permission. */
export function grantMissingAllSitesAccess(
  grant: BrowserCompanionGrantSummary,
): boolean {
  if (grant.revokedAt !== null || grant.lastSeenAt === null) return false;
  return !grant.grantedOrigins.some(
    (origin) =>
      origin === "https://*/*" ||
      origin === "*://*/*" ||
      origin === "<all_urls>",
  );
}
