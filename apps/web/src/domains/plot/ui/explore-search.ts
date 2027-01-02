import {
  plotCompareModeSchema,
  plotGranularitySchema,
  plotLayoutModeSchema,
} from "@cubby/schemas/plot-primitives";
import { z } from "zod";

import { plotFacetStateSchema } from "./plot-facets-state";
import { plotGapModeSchema, plotScaleModeSchema } from "./plot-scale";
import { plotTrendlineModeSchema } from "./plot-trendline";
import { seriesDisplaySchema } from "./series-display";

export const EXPLORE_URL_VERSION = 2;

const exploreDeskLayoutSchema = z.enum(["focus", "pair", "main-2"]);
export type ExploreDeskLayout = z.infer<typeof exploreDeskLayoutSchema>;

const exploreInspectorViewSchema = z.enum(["chart", "rows", "pivot"]);
export type ExploreInspectorView = z.infer<typeof exploreInspectorViewSchema>;

const plotRelationshipTransformSchema = z.enum(["levels", "change"]);
const plotRelationshipViewModeSchema = z.enum(["scatter", "paired_lanes"]);

export const MAX_RELATIONSHIP_LAG = 7;

/**
 * URL schema matching `PlotRelationshipState` from `plot-relationship.tsx`
 * (unknown keys are stripped by `z.object`).
 */
export const plotRelationshipStateSchema = z.object({
  xSeriesId: z.string().min(1).max(128).optional(),
  ySeriesId: z.string().min(1).max(128).optional(),
  lag: z
    .number()
    .int()
    .min(-MAX_RELATIONSHIP_LAG)
    .max(MAX_RELATIONSHIP_LAG)
    .optional(),
  transform: plotRelationshipTransformSchema.optional(),
  showFit: z.boolean().optional(),
  excludePartial: z.boolean().optional(),
  view: plotRelationshipViewModeSchema.optional(),
});

const jsonParamSchema = z
  .preprocess((value) => {
    if (value === undefined) return undefined;
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value) ?? "";
    } catch {
      return "";
    }
  }, z.string())
  .optional();

/**
 * Versioned URL search schema for `/explore`.
 *
 * Preserves all v1 preset & series query parameters (`preset`, `from`, `to`,
 * `granularity`, `compare`, `layout`, `trendline`, `series`), starter
 * parameter (`starter`), legacy custom formula parameters (`formula`, `fv`,
 * retained only so old links surface an unsupported notice cleanly), panel
 * display options (`scale`, `gap`, `rel`), and v2 multi-panel Market desk
 * state (`v`, `desk`, `active`, `panels`, `filters`, `view`, `overlays`,
 * `report`, `shippingRows`). Malformed enum values fall back safely instead of
 * throwing on route entry so `parseExploreSearch` can repair or fail closed
 * cleanly.
 */
export const exploreSearchSchema = z.object({
  seriesDisplay: seriesDisplaySchema.optional().catch(undefined),
  facets: plotFacetStateSchema.optional().catch(undefined),
  breakdown: z
    .enum(["amount", "percent", "trends"])
    .optional()
    .catch(undefined),
  ledger: z
    .object({
      sort: z
        .object({
          column: z.union([
            z.literal("label"),
            z.literal("total"),
            z.templateLiteral(["bucket:", z.string().max(64)]),
          ]),
          direction: z.enum(["asc", "desc"]),
        })
        .nullable(),
      search: z.string().max(512),
      heat: z.boolean(),
      flipped: z.boolean(),
      page: z.number().int().min(0).max(100000),
      columnPage: z.number().int().min(0).max(100000).optional(),
      periodOrder: z.enum(["asc", "desc"]).optional(),
      expandedKeys: z.array(z.string().max(1024)).max(256),
      selectedKey: z.string().max(2048).nullable(),
    })
    .optional()
    .catch(undefined),
  v: z.coerce.number().int().positive().optional().catch(undefined),
  preset: z.string().optional().catch(undefined),
  starter: z.string().optional().catch(undefined),
  from: z.string().optional().catch(undefined),
  to: z.string().optional().catch(undefined),
  granularity: plotGranularitySchema.optional().catch(undefined),
  compare: plotCompareModeSchema.optional().catch(undefined),
  layout: plotLayoutModeSchema.optional().catch(undefined),
  trendline: plotTrendlineModeSchema.optional().catch(undefined),
  scale: plotScaleModeSchema.optional().catch(undefined),
  gap: plotGapModeSchema.optional().catch(undefined),
  rel: jsonParamSchema,
  series: jsonParamSchema,
  formula: jsonParamSchema,
  fv: jsonParamSchema,
  desk: exploreDeskLayoutSchema.optional().catch(undefined),
  active: z.string().optional().catch(undefined),
  panels: jsonParamSchema,
  filters: jsonParamSchema,
  view: exploreInspectorViewSchema.optional().catch(undefined),
  overlays: z.string().optional().catch(undefined),
  report: jsonParamSchema,
  shippingRows: jsonParamSchema,
});
export type ExploreSearch = z.infer<typeof exploreSearchSchema>;
