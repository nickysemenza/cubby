import {
  artistShortcode,
  ledgerPartyShortcode,
  outingShortcode,
} from "@cubby/schemas/identifiers";
import {
  OUTING_REPORT_IDS,
  plotOutingsInputSchema,
  artistCreditConventionSchema,
  spendingDateBasisSchema,
} from "@cubby/schemas/plot";
import { rankingScopeSchema } from "@cubby/schemas/ranking";
import { z } from "zod";

export const reportTitles = {
  year_in_music: "My year in music",
  festival_recap: "Festival recap",
  artist_history: "Artist history",
  our_taste: "Our taste",
  worth_it: "Was it worth it?",
  places: "Places we’ve been",
  taste_over_time: "Taste over time",
  entertainment_spending: "Entertainment spending",
  collection_overlap: "Collection overlap",
  "ranking-evolution": "Ranking evolution",
  "food-favorites": "Food favorites",
  "forgotten-favorites": "Forgotten favorites",
  "method-comparison": "Fitted vs direct and consensus",
  "sleep-after-concerts": "Sleep after concerts",
  "festival-activity": "Festival activity",
} as const;

export const reportIdSchema = z.enum([
  ...OUTING_REPORT_IDS,
  "ranking-evolution",
  "food-favorites",
  "forgotten-favorites",
  "method-comparison",
  "sleep-after-concerts",
  "festival-activity",
]);
export type PlotReportId = z.infer<typeof reportIdSchema>;

const HEALTH_PLOT_REPORT_IDS = new Set<PlotReportId>([
  "sleep-after-concerts",
  "festival-activity",
]);

export function isHealthPlotReport(id: PlotReportId): boolean {
  return HEALTH_PLOT_REPORT_IDS.has(id);
}
export const plotReportStateSchema = z.object({
  id: reportIdSchema,
  member: ledgerPartyShortcode.optional(),
  compareMemberA: ledgerPartyShortcode.optional(),
  compareMemberB: ledgerPartyShortcode.optional(),
  festivalId: outingShortcode.optional(),
  artistId: artistShortcode.optional(),
  creditConvention: artistCreditConventionSchema.optional(),
  spendingDateBasis: spendingDateBasisSchema.optional(),
  tier: plotOutingsInputSchema.shape.tier,
  festivalsOnly: z.boolean().optional(),
  tasteSort: plotOutingsInputSchema.shape.tasteSort.unwrap().optional(),
  tasteScoreMode: z.enum(["direct", "fitted"]).optional(),
  collectionStatus: z
    .enum(["all", "both", "seen_only", "owned_only"])
    .optional(),
  scope: rankingScopeSchema.optional(),
  recipePool: z.enum(["all", "tried"]).optional(),
  minComparisons: z.number().int().min(0).max(50).optional(),
  maxRank: z.number().int().min(1).max(200).optional(),
  minDaysSinceEaten: z.number().int().min(1).max(3650).optional(),
});
export type PlotReportState = z.infer<typeof plotReportStateSchema>;
