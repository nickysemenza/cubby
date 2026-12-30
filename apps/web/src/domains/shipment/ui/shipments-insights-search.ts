import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { isValidCalendarDate } from "@cubby/schemas/plot-primitives";
import {
  OTHER_CARRIER_KEY,
  plotShipmentRowsInputSchema,
  UNKNOWN_CARRIER_KEY,
} from "@cubby/schemas/plot-shipment-rows";
import { z } from "zod";

import type { BreakdownDisplayMode } from "~/domains/plot/ui/plot-canvas";
import { ALL_TIME_SEARCH_VALUE } from "~/domains/plot/ui/plot-window";

/** The saved link repeats the rows a server read accepts, so it checks them the same way. */
const rowsShape = plotShipmentRowsInputSchema.shape;

/**
 * Validate and deduplicate an `excludeCarriers` list (comma-separated string or
 * string array) into canonical vendor shortcodes. Fails closed (returns
 * `undefined`) if any entry is invalid or exceeds the server cap, avoiding
 * partial filtering that would silently broaden an `Other` cohort.
 */
export function normalizeValidatedExcludeCarriers(
  raw: unknown,
): string[] | undefined {
  const items =
    typeof raw === "string" ? (raw ? raw.split(",") : undefined) : raw;
  const parsed = rowsShape.excludeCarriers.safeParse(items);
  if (!parsed.success || !parsed.data?.length) return undefined;
  return [...new Set(parsed.data)];
}

const optionalPlainDate = z
  .string()
  .refine(isValidCalendarDate)
  .optional()
  .catch(undefined);

const optionalWindowFrom = z
  .string()
  .refine((v) => v === ALL_TIME_SEARCH_VALUE || isValidCalendarDate(v))
  .optional()
  .catch(undefined);

const optionalCarrier = z
  .preprocess(
    (key) => (key === FILTER_NONE ? UNKNOWN_CARRIER_KEY : key),
    rowsShape.carrier.unwrap(),
  )
  .optional()
  .catch(undefined);

const optionalExcludeCarriers = z
  .preprocess(
    (value) =>
      typeof value === "string" ? (value ? value.split(",") : []) : value,
    z.array(z.string()),
  )
  .optional()
  // An explicit but invalid list must reach the error state. Only an absent
  // list is allowed to derive a fresh complement from the current ranking.
  .catch([]);

const shipmentsInsightsSearchSchema = z.object({
  from: optionalWindowFrom,
  to: optionalPlainDate,
  view: rowsShape.basis.unwrap().optional().catch(undefined),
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
  inclusion: rowsShape.inclusion.unwrap().optional().catch(undefined),
  exclusion: rowsShape.exclusionReason.catch(undefined),
  sortBy: rowsShape.sortBy.unwrap().optional().catch(undefined),
  sortDir: rowsShape.sortDir.unwrap().optional().catch(undefined),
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
      search.carrier === FILTER_NONE ? UNKNOWN_CARRIER_KEY : search.carrier;
  }
  if (
    next.carrier === OTHER_CARRIER_KEY &&
    search.excludeCarriers !== undefined
  ) {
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
