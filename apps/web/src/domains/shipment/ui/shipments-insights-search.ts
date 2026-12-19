import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { vendorShortcode } from "@cubby/schemas/identifiers";
import type { PlotShipmentRowsInput } from "@cubby/schemas/plot";
import { z } from "zod";

import type { BreakdownDisplayMode } from "~/domains/plot/ui/plot-canvas";
import { ALL_TIME_SEARCH_VALUE } from "~/domains/plot/ui/plot-window";

const PLAIN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_EXCLUDE_CARRIERS = 20;

/**
 * Validate and deduplicate an `excludeCarriers` list (comma-separated string or
 * string array) into canonical vendor shortcodes. Fails closed (returns
 * `undefined`) if any entry is invalid or exceeds the server cap, avoiding
 * partial filtering that would silently broaden an `Other` cohort.
 */
export function normalizeValidatedExcludeCarriers(
  raw: unknown,
): string[] | undefined {
  if (raw === undefined) return undefined;
  let items: readonly string[];
  if (typeof raw === "string") {
    if (raw.length === 0) return undefined;
    items = raw.split(",");
  } else if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined;
    if (!raw.every((entry): entry is string => typeof entry === "string")) {
      return undefined;
    }
    items = raw;
  } else {
    return undefined;
  }

  if (items.length > MAX_EXCLUDE_CARRIERS) return undefined;

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!vendorShortcode.safeParse(item).success) return undefined;
    if (seen.has(item)) continue;
    seen.add(item);
    deduped.push(item);
  }
  return deduped.length > 0 ? deduped : undefined;
}

const EXCLUSION_REASONS = [
  "missing_purchase_link",
  "multiple_order_dates",
  "notification_only_delivery",
  "conflicting_delivery_dates",
  "conflicting_delivery_times",
  "undatable_delivery",
  "coarse_delivery_time",
  "label_only",
  "missing_dispatch_notice",
  "missing_carrier_possession",
  "conflicting_possession_time",
  "coarse_possession_time",
  "negative_duration",
] as const satisfies readonly NonNullable<
  PlotShipmentRowsInput["exclusionReason"]
>[];

function isValidPlainDate(value: string): boolean {
  if (!PLAIN_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

const optionalPlainDate = z
  .string()
  .refine(isValidPlainDate)
  .optional()
  .catch(undefined);

const optionalWindowFrom = z
  .string()
  .refine((v) => v === ALL_TIME_SEARCH_VALUE || isValidPlainDate(v))
  .optional()
  .catch(undefined);

const optionalCarrier = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (v) =>
      v === "__unknown_carrier__" ||
      v === FILTER_NONE ||
      v === "__other__" ||
      vendorShortcode.safeParse(v).success,
  )
  .transform((v) => (v === FILTER_NONE ? "__unknown_carrier__" : v))
  .optional()
  .catch(undefined);

const optionalExcludeCarriers = z
  .unknown()
  // An explicit but invalid list must reach the error state. Only an absent
  // list is allowed to derive a fresh complement from the current ranking.
  .transform((value) => normalizeValidatedExcludeCarriers(value) ?? [])
  .optional();

const shipmentsInsightsSearchSchema = z.object({
  from: optionalWindowFrom,
  to: optionalPlainDate,
  view: z
    .enum([
      "order",
      "notice",
      "carrier",
    ] as const satisfies readonly PlotShipmentRowsInput["basis"][])
    .optional()
    .catch(undefined),
  breakdown: z
    .enum([
      "amount",
      "percent",
      "trends",
    ] as const satisfies readonly BreakdownDisplayMode[])
    .optional()
    .catch(undefined),
  carrier: optionalCarrier,
  excludeCarriers: optionalExcludeCarriers,
  deliveryFrom: optionalPlainDate,
  deliveryTo: optionalPlainDate,
  activityFrom: optionalPlainDate,
  activityTo: optionalPlainDate,
  inclusion: z
    .enum([
      "all",
      "eligible",
      "excluded",
    ] as const satisfies readonly PlotShipmentRowsInput["inclusion"][])
    .optional()
    .catch(undefined),
  exclusion: z.enum(EXCLUSION_REASONS).optional().catch(undefined),
  sortBy: z
    .enum([
      "date",
      "elapsed",
      "carrier",
      "merchant",
      "status",
    ] as const satisfies readonly PlotShipmentRowsInput["sortBy"][])
    .optional()
    .catch(undefined),
  sortDir: z
    .enum([
      "asc",
      "desc",
    ] as const satisfies readonly PlotShipmentRowsInput["sortDir"][])
    .optional()
    .catch(undefined),
  page: z.coerce.number().int().min(1).optional().catch(undefined),
});

export type ShipmentsInsightsSearch = z.infer<
  typeof shipmentsInsightsSearchSchema
>;

/** Parse unknown route search state into a validated, canonical ShipmentsInsightsSearch. */
export function parseShipmentsInsightsSearch(
  raw: unknown,
): ShipmentsInsightsSearch {
  const result = shipmentsInsightsSearchSchema.safeParse(raw ?? {});
  if (!result.success) return {};
  return compactShipmentsInsightsSearch(result.data);
}

/**
 * Strip default values, unpaired/reversed date filters, and empty keys so URLs
 * remain minimal, deterministic, and free of transient UI state.
 */
export function compactShipmentsInsightsSearch(
  search: ShipmentsInsightsSearch,
): ShipmentsInsightsSearch {
  const next: ShipmentsInsightsSearch = {};

  if (search.from) next.from = search.from;
  if (search.to && search.from !== ALL_TIME_SEARCH_VALUE) {
    if (!search.from || search.from <= search.to) {
      next.to = search.to;
    }
  }
  if (search.view && search.view !== "order") next.view = search.view;
  if (search.breakdown && search.breakdown !== "amount") {
    next.breakdown = search.breakdown;
  }
  if (search.carrier) {
    next.carrier =
      search.carrier === FILTER_NONE ? "__unknown_carrier__" : search.carrier;
  }
  if (next.carrier === "__other__" && search.excludeCarriers !== undefined) {
    const validatedExcluded = normalizeValidatedExcludeCarriers(
      search.excludeCarriers,
    );
    next.excludeCarriers = validatedExcluded ?? [];
  }

  if (
    search.deliveryFrom &&
    search.deliveryTo &&
    search.deliveryFrom <= search.deliveryTo
  ) {
    next.deliveryFrom = search.deliveryFrom;
    next.deliveryTo = search.deliveryTo;
  }

  if (
    search.activityFrom &&
    search.activityTo &&
    search.activityFrom <= search.activityTo
  ) {
    next.activityFrom = search.activityFrom;
    next.activityTo = search.activityTo;
  }

  if (search.exclusion) {
    next.exclusion = search.exclusion;
    next.inclusion = "excluded";
  } else if (search.inclusion && search.inclusion !== "all") {
    next.inclusion = search.inclusion;
  }

  if (search.sortBy && search.sortBy !== "date") next.sortBy = search.sortBy;
  if (search.sortDir && search.sortDir !== "desc") {
    next.sortDir = search.sortDir;
  }
  if (search.page && search.page > 1) next.page = search.page;

  return next;
}

/** Build a canonical relative URL for sharing or restoring report state. */
export function buildShipmentsInsightsUrl(
  pathname: string,
  search: ShipmentsInsightsSearch,
): string {
  const compact = compactShipmentsInsightsSearch(search);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(compact)) {
    if (value !== undefined) {
      params.set(key, Array.isArray(value) ? value.join(",") : String(value));
    }
  }
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}
