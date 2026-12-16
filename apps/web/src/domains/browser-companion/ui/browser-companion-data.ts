import type {
  BrowserCompanionGrantSummary,
  BrowserCompanionOverview,
} from "@cubby/schemas/browser-companion";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { browserCompanion } from "~/integrations/tanstack-query/generated/domains/browserCompanion.gen";

/**
 * The member's Browser Companion as Cubby web reads it: one overview query
 * (`browserCompanion.overview`) that Settings and Work → Laptop share, plus
 * the member's writes, whose invalidation tags refresh it.
 */
export function useBrowserCompanionOverview() {
  return useQuery(browserCompanion.overview.queryOptions());
}

export function useRevokeBrowserGrant() {
  return useMutation(browserCompanion.revokeGrant.mutationOptions());
}

/** Write the member's denied-domain exclusions optimistically. */
export function useUpdateBrowserSettings() {
  const client = useQueryClient();
  const overviewKey = browserCompanion.overview.queryKey();
  return useMutation(
    browserCompanion.updateSettings.mutationOptions({
      onMutate: async (patch) => {
        await client.cancelQueries({ queryKey: overviewKey });
        const previous =
          client.getQueryData<BrowserCompanionOverview>(overviewKey);
        if (previous)
          client.setQueryData<BrowserCompanionOverview>(overviewKey, {
            ...previous,
            settings: { ...previous.settings, ...patch },
          });
        return { previous };
      },
      onError: (_error, _patch, context) => {
        const previous = (
          context as { previous?: BrowserCompanionOverview } | undefined
        )?.previous;
        if (previous) client.setQueryData(overviewKey, previous);
      },
    }),
  );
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

export const liveGrants = (grants: readonly BrowserCompanionGrantSummary[]) =>
  grants.filter((grant) => isRecentlyActiveGrant(grant));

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
