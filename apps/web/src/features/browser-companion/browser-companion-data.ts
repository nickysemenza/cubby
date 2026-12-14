import {
  browserCompanionOverview,
  browserHostMatchesDomain,
  createBrowserCompanionGrantOut,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  resumeBrowserHandoffOut,
  browserCompanionSettings,
  type BrowserCompanionGrantSummary,
  type BrowserCompanionOverview,
  type BrowserCompanionSettings,
  type BrowserHandoff,
  type BrowserTaskFailureReason,
  type BrowserTaskKind,
  type UpdateMemberBrowserCompanionSettingsInput,
  type VendorAccountBrowserPolicy,
} from "@cubby/schemas/browser-companion";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";

/**
 * The member's Browser Companion as Cubby web reads it: one overview query
 * (`GET /api/capture/grants`) that every surface shares, and the session
 * writes that refresh it. Settings, Work → Laptop and VendorAccount detail
 * all read the same cache entry, so a change in one shows in the others.
 */
const BROWSER_COMPANION_OVERVIEW_KEY = [
  "browser-companion",
  "overview",
] as const;

class CaptureRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CaptureRequestError";
  }
}

async function captureRequest(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;
    throw new CaptureRequestError(
      body?.message ?? `Request failed (${response.status})`,
      response.status,
    );
  }
  return response.status === 204 ? null : ((await response.json()) as unknown);
}

export function useBrowserCompanionOverview() {
  return useQuery({
    queryKey: BROWSER_COMPANION_OVERVIEW_KEY,
    queryFn: async () =>
      browserCompanionOverview.parse(
        await captureRequest("/api/capture/grants"),
      ),
  });
}

// A plain fetch query has no operation tags; reread it outright, mounted or not.
const refresh = (client: QueryClient) =>
  client.refetchQueries({
    queryKey: BROWSER_COMPANION_OVERVIEW_KEY,
    type: "all",
  });

export function useCreateBrowserGrant() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (deviceLabel: string) =>
      createBrowserCompanionGrantOut.parse(
        await captureRequest("/api/capture/grants", {
          method: "POST",
          body: JSON.stringify({ deviceLabel }),
        }),
      ),
    onSettled: () => refresh(client),
  });
}

export function useRevokeBrowserGrant() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (grantId: string) => {
      await captureRequest(
        `/api/capture/grants/${encodeURIComponent(grantId)}`,
        { method: "DELETE" },
      );
    },
    onSettled: () => refresh(client),
  });
}

/**
 * `PUT /api/capture/settings` with any subset. The cache takes the patch at
 * once so a switch never lags the click, and the server's answer replaces it.
 */
export function useUpdateBrowserSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (patch: UpdateMemberBrowserCompanionSettingsInput) =>
      browserCompanionSettings.parse(
        await captureRequest("/api/capture/settings", {
          method: "PUT",
          body: JSON.stringify(patch),
        }),
      ),
    onMutate: async (patch) => {
      await client.cancelQueries({ queryKey: BROWSER_COMPANION_OVERVIEW_KEY });
      const previous = client.getQueryData<BrowserCompanionOverview>(
        BROWSER_COMPANION_OVERVIEW_KEY,
      );
      if (previous)
        client.setQueryData<BrowserCompanionOverview>(
          BROWSER_COMPANION_OVERVIEW_KEY,
          { ...previous, settings: { ...previous.settings, ...patch } },
        );
      return { previous };
    },
    onError: (_error, _patch, context) => {
      if (context?.previous)
        client.setQueryData(BROWSER_COMPANION_OVERVIEW_KEY, context.previous);
    },
    // Account policies inherit these defaults; reread them too.
    onSettled: () => refresh(client),
  });
}

export function useResumeBrowserHandoff() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (handoffId: string) =>
      resumeBrowserHandoffOut.parse(
        await captureRequest(
          `/api/capture/handoffs/${encodeURIComponent(handoffId)}/resume`,
          { method: "POST" },
        ),
      ),
    onSettled: () => refresh(client),
  });
}

/** Invalidate after a VendorAccount override write elsewhere. */
export function useRefreshBrowserCompanion() {
  const client = useQueryClient();
  return () => refresh(client);
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

export const liveGrants = (grants: readonly BrowserCompanionGrantSummary[]) =>
  grants.filter((grant) => grant.revokedAt === null);

/** Whether a Chrome host permission pattern covers a store domain. */
function originCoversDomain(pattern: string, domain: string): boolean {
  const host = /^(?:https?|\*):\/\/([^/]+)\//u.exec(pattern)?.[1];
  if (!host) return false;
  if (host === "*") return true;
  if (host.startsWith("*.")) {
    const base = host.slice(2);
    return base === domain || browserHostMatchesDomain(domain, base);
  }
  const normalized = normalizeBrowserDomain(host);
  return (
    normalized !== null &&
    (normalized === domain || browserHostMatchesDomain(normalized, domain))
  );
}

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
      "When you view a store's order list, automatically open each order Cubby is missing or hasn't itemized in a background tab, up to your daily page limit, and add product links and photos to the rest without changing amounts. Off until you turn it on.",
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
