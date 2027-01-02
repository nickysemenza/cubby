import { mailCoverageView } from "@cubby/schemas/mail-coverage";
import { z } from "zod";

const backgroundViewSchema = z.enum(["mail", "providers", "retailers", "jobs"]);
export type BackgroundView = z.infer<typeof backgroundViewSchema>;

const retiredBackgroundViewSchema = z.enum(["reconciliation"]);

const retailerLaneSchema = z.enum(["laptop", "engineering"]);
export type RetailerLane = z.infer<typeof retailerLaneSchema>;

export const providerDetailSchema = z.enum([
  "shop",
  "parcel",
  "google_calendar",
  "messages",
  "attachments",
  "calendar_feed",
]);
export type ProviderDetailId = z.infer<typeof providerDetailSchema>;

export const backgroundSearchSchema = z.object({
  view: z
    .union([backgroundViewSchema, retiredBackgroundViewSchema])
    .optional()
    .catch(undefined),
  provider: providerDetailSchema.optional().catch(undefined),
  /** Sub-view for legacy retailer shortlist visits vs extraction review. */
  retailerLane: retailerLaneSchema.optional().catch(undefined),
  /** Mail coverage deep-link filters preserved from `/system/sources`. */
  vendor: z.string().optional(),
  mailbox: z.string().optional(),
  account: z.string().optional(),
  mailView: mailCoverageView.optional().catch(undefined),
});
type BackgroundSearch = z.output<typeof backgroundSearchSchema>;

type BackgroundRedirectTarget =
  | { to: "/work" }
  | { to: "/purchases" }
  | { to: "/finance/triage" }
  | { to: "/system/background"; search: BackgroundSearch };

/**
 * Resolve which System tool view a `/system/background` URL targets.
 * Returns `null` for bare URLs or retired views (`overview`, `queue`, `map`,
 * `reconciliation`), which redirect to their replacements.
 */
export function resolveBackgroundView(
  search: BackgroundSearch,
): BackgroundView | null {
  if (search.view === "reconciliation") return null;
  if (search.view) return search.view;
  if (search.retailerLane) return "retailers";
  if (search.vendor || search.mailbox || search.account || search.mailView) {
    return "mail";
  }
  if (search.provider) return "providers";
  return null;
}

/** Replacement route when `/system/background` has no kept view. */
export function redirectTargetForBackground(
  search: BackgroundSearch,
): { to: "/work" } | { to: "/purchases" } {
  if (search.view === "reconciliation") return { to: "/purchases" };
  return { to: "/work" };
}

const LEGACY_PROVIDER_ALIASES: Record<string, ProviderDetailId> = {
  shop: "shop",
  parcel: "parcel",
  google_calendar: "google_calendar",
  "google-calendar": "google_calendar",
  messages: "messages",
  attachments: "attachments",
  calendar_feed: "calendar_feed",
  calendar: "calendar_feed",
  caldav: "calendar_feed",
};

function normalizeProvider(raw: string | undefined): ProviderDetailId | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return LEGACY_PROVIDER_ALIASES[trimmed] ?? null;
}

/**
 * Map legacy `/system/pipelines` query params onto a kept `/system/background`
 * view or its replacement route.
 */
export function redirectFromPipelines(search: {
  view?: string;
}): BackgroundRedirectTarget {
  if (search.view === "reconciliation") {
    return { to: "/purchases" };
  }
  const parsed = backgroundViewSchema.safeParse(search.view);
  if (parsed.success) {
    return { to: "/system/background", search: { view: parsed.data } };
  }
  return { to: "/work" };
}

/**
 * Map legacy `/system/sources` query params onto `/system/background` or
 * the retired view's replacement route.
 */
export function redirectFromSources(search: {
  view?: string;
  source?: string;
  vendor?: string;
  mailbox?: string;
  account?: string;
  mailView?: z.output<typeof mailCoverageView>;
  historySource?: string;
}): BackgroundRedirectTarget {
  if (
    search.view === "mail" ||
    search.vendor ||
    search.mailbox ||
    search.account ||
    search.mailView ||
    search.source === "gmail" ||
    search.source === "mail" ||
    search.source === "email"
  ) {
    return {
      to: "/system/background",
      search: {
        view: "mail",
        ...(search.vendor ? { vendor: search.vendor } : {}),
        ...(search.mailbox ? { mailbox: search.mailbox } : {}),
        ...(search.account ? { account: search.account } : {}),
        ...(search.mailView ? { mailView: search.mailView } : {}),
      },
    };
  }
  if (search.view === "reconciliation") {
    return { to: "/purchases" };
  }
  if (
    search.source === "bank" ||
    search.source === "monarch" ||
    search.source === "statement_import"
  ) {
    return { to: "/finance/triage" };
  }
  const provider =
    normalizeProvider(search.historySource) ?? normalizeProvider(search.source);
  if (search.view === "history" || provider) {
    return {
      to: "/system/background",
      search: {
        view: "providers",
        provider: provider ?? "shop",
      },
    };
  }
  return { to: "/work" };
}
