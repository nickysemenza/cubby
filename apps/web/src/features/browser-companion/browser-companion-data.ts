import {
  ALL_STORES_WILDCARD,
  hasAllStoresApproval,
  originCoversDomain,
  type BrowserCompanionGrantSummary,
  type BrowserCompanionOverview,
  type BrowserCompanionSettings,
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

export function useCreateBrowserGrant() {
  return useMutation(browserCompanion.createGrant.mutationOptions());
}

export function useRevokeBrowserGrant() {
  return useMutation(browserCompanion.revokeGrant.mutationOptions());
}

/**
 * Write any subset of the member's defaults. The cache takes the patch at
 * once so a switch never lags the click; the operation's invalidation then
 * rereads the overview, whose account policies inherit these defaults.
 */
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

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

export const liveGrants = (grants: readonly BrowserCompanionGrantSummary[]) =>
  grants.filter((grant) => grant.revokedAt === null);

/**
 * Approved store domains this browser has no Chrome host permission for.
 * Empty until the browser reports its permissions on its first sync.
 */
export function missingPermissions(
  grant: BrowserCompanionGrantSummary,
  approvedDomains: readonly string[],
): string[] {
  if (grant.revokedAt !== null || grant.lastSeenAt === null) return [];
  if (hasAllStoresApproval(approvedDomains)) {
    const coversAll = grant.grantedOrigins.some((pattern) =>
      originCoversDomain(pattern, ALL_STORES_WILDCARD),
    );
    return coversAll ? [] : [ALL_STORES_WILDCARD];
  }
  return approvedDomains.filter(
    (domain) =>
      !grant.grantedOrigins.some((pattern) =>
        originCoversDomain(pattern, domain),
      ),
  );
}

type BooleanSetting = {
  [
    K in keyof BrowserCompanionSettings
  ]: BrowserCompanionSettings[K] extends boolean ? K : never;
}[keyof BrowserCompanionSettings];

export interface SettingToggle {
  key: BooleanSetting;
  label: string;
  description: string;
}

export const CAPTURE_TOGGLES: readonly SettingToggle[] = [
  {
    key: "passiveOrderCapture",
    label: "Capture order pages",
    description:
      "Record an order page you open on any approved store. Revisiting an order with nothing new is skipped.",
  },
  {
    key: "quietOrderListBackfill",
    label: "Find missing orders",
    description:
      "When you view an approved store's order list, open each order Cubby is missing or hasn't itemized in a background tab, up to your daily page limit. Other orders aren't opened. Off until you turn it on.",
  },
  {
    key: "checkoutBadgeDetection",
    label: "Checkout badge",
    description: "Show a badge the first time you check out at a new store.",
  },
  {
    key: "livePopupMemory",
    label: "Show what Cubby knows",
    description:
      "When you open the extension, show the matching order or product and what it still needs.",
  },
  {
    key: "aiReceiptAutoSettle",
    label: "Settle AI-read receipts",
    description:
      "Settle a receipt only when every amount adds up and another record confirms it. Anything else waits for review.",
  },
];

export const BACKGROUND_TOGGLES: readonly SettingToggle[] = [
  {
    key: "backgroundOrderFetch",
    label: "Fetch order details in the background",
    description:
      "Open an order page Cubby has seen you open, or the store's own order link, in a quiet tab to fill in missing items. Never follows links from mail.",
  },
  {
    key: "backgroundProductEnrichment",
    label: "Fill in product details",
    description:
      "Open a product's listing on an approved store to add a missing photo or details.",
  },
];
