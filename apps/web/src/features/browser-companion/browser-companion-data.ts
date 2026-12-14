import {
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  originCoversDomain,
  type BrowserCompanionGrantSummary,
  type BrowserCompanionOverview,
  type BrowserCompanionSettings,
  type BrowserHandoff,
  type BrowserTaskFailureReason,
  type BrowserTaskKind,
  type VendorAccountBrowserPolicy,
} from "@cubby/schemas/browser-companion";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { browserCompanion } from "~/integrations/tanstack-query/generated/domains/browserCompanion.gen";

/**
 * The member's Browser Companion as Cubby web reads it: one overview query
 * (`browserCompanion.overview`) that every surface shares, and the member's
 * writes, whose invalidation tags refresh it. Settings, Work → Laptop and
 * VendorAccount detail all read the same cache entry, and the overview also
 * answers to VendorAccount writes, so a change in one shows in the others.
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

export function useResumeBrowserHandoff() {
  return useMutation(browserCompanion.resumeHandoff.mutationOptions());
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

export const liveGrants = (grants: readonly BrowserCompanionGrantSummary[]) =>
  grants.filter((grant) => grant.revokedAt === null);

/**
 * Whether the member approved one of the store's unblocked domains (or a
 * parent of one), as the server resolves the account's policy. Inherited
 * modes stay off at a store until it is approved; an explicit override is the
 * member's own choice and stands either way.
 */
export function storeApproved(
  vendorDomains: readonly string[],
  settings: Pick<BrowserCompanionSettings, "approvedDomains" | "deniedDomains">,
  builtInDeniedDomains: readonly string[],
): boolean {
  const denied = [...builtInDeniedDomains, ...settings.deniedDomains];
  return vendorDomains.some(
    (domain) =>
      !isDeniedBrowserHost(domain, denied) &&
      settings.approvedDomains.some((approved) =>
        browserHostMatchesDomain(domain, approved),
      ),
  );
}

/** Whether any of the account's capture modes is on. */
const policyCaptures = (policy: VendorAccountBrowserPolicy) =>
  policy.passiveCapture.value ||
  policy.quietBackfill.value ||
  policy.backgroundFetch.value;

/**
 * Capturing accounts this browser has no Chrome host permission for. Empty
 * until the browser reports its permissions on its first sync.
 */
export function missingPermissions(
  grant: BrowserCompanionGrantSummary,
  policies: readonly VendorAccountBrowserPolicy[],
): VendorAccountBrowserPolicy[] {
  if (grant.revokedAt !== null || grant.lastSeenAt === null) return [];
  return policies.filter(
    (policy) =>
      policyCaptures(policy) &&
      policy.vendorDomains.length > 0 &&
      !policy.vendorDomains.some((domain) =>
        grant.grantedOrigins.some((pattern) =>
          originCoversDomain(pattern, domain),
        ),
      ),
  );
}

const HANDOFF_REASON_LABELS: Record<BrowserTaskFailureReason, string> = {
  login_required: "Sign-in required",
  captcha: "Verification check",
  not_found: "Page not found",
  layout_changed: "Page layout changed",
  network: "Network error",
  denied_domain: "Blocked domain",
  held_for_review: "Held for review",
  identity_mismatch: "Page didn't match order",
  other: "Needs a look",
};

export const HANDOFF_TARGET_LABELS: Record<BrowserTaskKind, string> = {
  order_detail: "Order details",
  product_enrichment: "Product details",
};

export const handoffReason = (handoff: BrowserHandoff) =>
  handoff.reason ? HANDOFF_REASON_LABELS[handoff.reason] : "Paused";

/** A pause a sign-in (or a person check on the sign-in path) clears. */
export const handoffNeedsSignIn = (handoff: BrowserHandoff) =>
  handoff.reason === null ||
  handoff.reason === "login_required" ||
  handoff.reason === "captcha";

/** Only a plain https URL with no credentials is offered as a link. */
export function safeResumeUrl(url: string | null): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === "https:" && !parsed.username && !parsed.password
    ? parsed.href
    : null;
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
    key: "downloadPdfPrompt",
    label: "Offer to attach PDFs",
    description: "Ask before attaching an invoice or receipt you download.",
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
  {
    key: "macSignInNotifications",
    label: "Mac sign-in notifications",
    description:
      "Let the Cubby Mac app tell you when a store needs you to sign in.",
  },
];
