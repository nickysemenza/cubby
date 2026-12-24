import { contributionRole } from "@cubby/schemas/ledger-party-fields";
import {
  plotCompareModeSchema,
  plotGranularitySchema,
} from "@cubby/schemas/plot-primitives";
import { z } from "zod";

export const spendingSearchSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  granularity: plotGranularitySchema.optional(),
  compare: plotCompareModeSchema.optional(),
  parent: z.string().optional(),
  parentLabel: z.string().optional(),
  role: contributionRole.optional(),
  /** Comma-separated party keys (shortcodes or unattributed sentinel). Omitted = all parties. */
  parties: z.string().optional(),
  /** When true, Household attribution splits evenly across active members. */
  effective: z.boolean().optional(),
  /** Chart breakdown axis: primary dimension (category/vendor/project) or attribution party. */
  split: z.enum(["dimension", "party"]).optional(),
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

export function parsePartySearch(value: string | undefined): string[] {
  if (!value) return [];
  return [
    ...new Set(
      value
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

export function serializePartySearch(
  keys: readonly string[],
): string | undefined {
  const clean = [...new Set(keys.filter(Boolean))];
  return clean.length > 0 ? clean.join(",") : undefined;
}
