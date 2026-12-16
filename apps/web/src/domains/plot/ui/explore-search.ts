import {
  plotCompareModeSchema,
  plotGranularitySchema,
  plotLayoutModeSchema,
} from "@cubby/schemas/plot";
import { z } from "zod";

import { plotTrendlineModeSchema } from "./plot-trendline";

export const exploreSearchSchema = z.object({
  preset: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  granularity: plotGranularitySchema.optional(),
  compare: plotCompareModeSchema.optional(),
  layout: plotLayoutModeSchema.optional(),
  trendline: plotTrendlineModeSchema.optional(),
  series: z.string().optional(),
});
export type ExploreSearch = z.infer<typeof exploreSearchSchema>;
