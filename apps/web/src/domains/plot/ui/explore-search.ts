import {
  plotCompareModeSchema,
  plotGranularitySchema,
  plotLayoutModeSchema,
} from "@cubby/schemas/plot";
import { z } from "zod";

import { plotTrendlineModeSchema } from "./plot-trendline";

export const EXPLORE_URL_VERSION = 2;

export const exploreDeskLayoutSchema = z.enum(["focus", "pair", "main-2"]);
export type ExploreDeskLayout = z.infer<typeof exploreDeskLayoutSchema>;

export const exploreInspectorViewSchema = z.enum(["chart", "rows", "pivot"]);
export type ExploreInspectorView = z.infer<typeof exploreInspectorViewSchema>;

/**
 * Versioned URL search schema for `/explore`.
 *
 * Preserves all v1 preset & series query parameters (`preset`, `from`, `to`,
 * `granularity`, `compare`, `layout`, `trendline`, `series`) and layers v2
 * multi-panel Market desk state (`v`, `desk`, `panels`, `filters`, `view`,
 * `overlays`). Malformed enum values fall back safely instead of throwing on
 * route entry so `parseExploreSearch` can repair the URL cleanly.
 */
export const exploreSearchSchema = z.object({
  v: z.coerce.number().int().positive().optional().catch(undefined),
  preset: z.string().optional().catch(undefined),
  from: z.string().optional().catch(undefined),
  to: z.string().optional().catch(undefined),
  granularity: plotGranularitySchema.optional().catch(undefined),
  compare: plotCompareModeSchema.optional().catch(undefined),
  layout: plotLayoutModeSchema.optional().catch(undefined),
  trendline: plotTrendlineModeSchema.optional().catch(undefined),
  series: z.string().optional().catch(undefined),
  desk: exploreDeskLayoutSchema.optional().catch(undefined),
  panels: z.string().optional().catch(undefined),
  filters: z.string().optional().catch(undefined),
  view: exploreInspectorViewSchema.optional().catch(undefined),
  overlays: z.string().optional().catch(undefined),
});
export type ExploreSearch = z.infer<typeof exploreSearchSchema>;
