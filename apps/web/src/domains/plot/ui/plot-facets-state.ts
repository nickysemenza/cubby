import { plotGroupBySchema } from "@cubby/schemas/plot-primitives";
import { z } from "zod";

const plotFacetDisplayModeSchema = z.enum([
  "overlay",
  "separate",
  "volume",
  "share",
]);
export type PlotFacetDisplayMode = z.infer<typeof plotFacetDisplayModeSchema>;

/**
 * URL-serializable state for guided multi-dimensional faceting (`PlotFacets`).
 * Kept lightweight (Zod + plot schema only) with no UI or lazy imports reachable.
 */
export const plotFacetStateSchema = z.object({
  /** When true, bypass guided facets and render the raw PlotCanvas. */
  raw: z.boolean().optional(),
  /** Dimension encoded by shared color across panes. */
  color: plotGroupBySchema.optional(),
  /** Dimension splitting synchronized small-multiple panes. */
  panel: plotGroupBySchema.optional(),
  /** Third dimension narrowed by an explicit value choice. */
  choice: plotGroupBySchema.optional(),
  /** Selected value key for the third (`choice`) dimension. */
  choiceKey: z.string().min(1).max(160).optional(),
  /** Visual display mode within each pane. */
  display: plotFacetDisplayModeSchema.optional(),
});
export type PlotFacetState = z.infer<typeof plotFacetStateSchema>;
