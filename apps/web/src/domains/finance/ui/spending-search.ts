import {
  plotCompareModeSchema,
  plotGranularitySchema,
} from "@cubby/schemas/plot";
import { z } from "zod";

export const spendingSearchSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  granularity: plotGranularitySchema.optional(),
  compare: plotCompareModeSchema.optional(),
  parent: z.string().optional(),
  parentLabel: z.string().optional(),
  tab: z
    .enum([
      "categories",
      "vendors",
      "projects",
      "ytd",
      "distribution",
      "flow",
      "anomalies",
    ])
    .optional(),
});
export type SpendingSearch = z.infer<typeof spendingSearchSchema>;
