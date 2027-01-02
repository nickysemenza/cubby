import { vendorAccountShortcode } from "@cubby/schemas/identifiers";
import { mailCoverageView } from "@cubby/schemas/mail-coverage";
import { z } from "zod";

const backgroundViewSchema = z.enum([
  "overview",
  "queue",
  "mail",
  "reconciliation",
  "providers",
  "retailers",
  "jobs",
  "map",
]);
export type BackgroundView = z.infer<typeof backgroundViewSchema>;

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
  view: backgroundViewSchema.optional().catch(undefined),
  provider: providerDetailSchema.optional().catch(undefined),
  /** Sub-view for legacy retailer shortlist visits vs extraction review. */
  retailerLane: retailerLaneSchema.optional().catch(undefined),
  /** Deep-link to open a VendorAccount inspector directly on Overview. */
  accountId: vendorAccountShortcode.optional().catch(undefined),
  /** Mail coverage deep-link filters preserved from `/system/sources`. */
  vendor: z.string().optional(),
  mailbox: z.string().optional(),
  account: z.string().optional(),
  mailView: mailCoverageView.optional().catch(undefined),
});
type BackgroundSearch = z.output<typeof backgroundSearchSchema>;

export function resolveBackgroundView(
  search: BackgroundSearch,
): BackgroundView {
  if (search.view) return search.view;
  if (search.retailerLane) return "retailers";
  if (search.vendor || search.mailbox || search.account || search.mailView) {
    return "mail";
  }
  if (search.provider) return "providers";
  return "overview";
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

/** Map legacy `/system/pipelines` query params onto `/system/background`. */
export function redirectSearchFromPipelines(search: {
  view?: string;
}): BackgroundSearch {
  if (search.view === "map" || search.view === "queue") {
    return { view: search.view };
  }
  return {};
}

/** Map legacy `/system/sources` query params onto `/system/background`, preserving meaningful deep-links. */
export function redirectSearchFromSources(search: {
  view?: string;
  source?: string;
  vendor?: string;
  mailbox?: string;
  account?: string;
  mailView?: z.output<typeof mailCoverageView>;
  historySource?: string;
}): BackgroundSearch {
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
      view: "mail",
      ...(search.vendor ? { vendor: search.vendor } : {}),
      ...(search.mailbox ? { mailbox: search.mailbox } : {}),
      ...(search.account ? { account: search.account } : {}),
      ...(search.mailView ? { mailView: search.mailView } : {}),
    };
  }
  if (
    search.view === "reconciliation" ||
    search.source === "bank" ||
    search.source === "monarch" ||
    search.source === "statement_import"
  ) {
    return { view: "reconciliation" };
  }
  const provider =
    normalizeProvider(search.historySource) ?? normalizeProvider(search.source);
  if (search.view === "history" || provider) {
    return {
      view: "providers",
      provider: provider ?? "shop",
    };
  }
  return {};
}
