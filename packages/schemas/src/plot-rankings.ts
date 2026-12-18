import { z } from "zod";

import { plainDate } from "./base-entity";
import {
  ledgerPartyShortcode,
  outingShortcode,
  recipeShortcode,
} from "./identifier-fields";
import { outingSetTypeSchema } from "./outing-fields";
import { rankingScopeSchema } from "./ranking";

const plotRankingRecipePoolSchema = z.enum(["tried", "all"]);
export type PlotRankingRecipePool = z.infer<typeof plotRankingRecipePoolSchema>;

const plotRankingScaleKindSchema = z.enum(["show_stars", "recipe_ordinal"]);
export type PlotRankingScaleKind = z.infer<typeof plotRankingScaleKindSchema>;

const plotMealHistoryStatusSchema = z.enum([
  "dated",
  "never_tried",
  "unknown_history",
]);
export type PlotMealHistoryStatus = z.infer<typeof plotMealHistoryStatusSchema>;

const plotCostStatusSchema = z.enum(["complete", "partial", "unavailable"]);
export type PlotCostStatus = z.infer<typeof plotCostStatusSchema>;

const plotForgottenBucketSchema = z.enum([
  "forgotten",
  "recent",
  "never_tried",
  "unknown_history",
]);
export type PlotForgottenBucket = z.infer<typeof plotForgottenBucketSchema>;

export const plotRankingsInputSchema = z
  .object({
    dateFrom: plainDate,
    dateTo: plainDate,
    /** Household member whose personal ranking is read; defaults to the signed-in member. */
    member: ledgerPartyShortcode.optional(),
    /** Ranking scope for evolution and method comparison; food reports always use `recipes`. */
    scope: rankingScopeSchema.default("outing_sets:shows"),
    recipePool: plotRankingRecipePoolSchema.default("tried"),
    includeComedy: z.boolean().default(false),
    includeRecency: z.boolean().default(true),
    /** Maximum rank (inclusive) to include in Forgotten favorites. */
    maxRank: z.number().int().min(1).max(200).default(15),
    /** Minimum calendar days since last actual meal for Forgotten favorites. */
    minDaysSinceEaten: z.number().int().min(1).max(3650).default(30),
    /** Top items tracked in the bump chart and head-to-head matrix. */
    topN: z.number().int().min(2).max(24).default(10),
    /** Per-member comparisons required for household consensus sufficiency. */
    minComparisonsPerMember: z.number().int().min(1).max(20).default(2),
  })
  .superRefine((input, ctx) => {
    if (input.dateFrom > input.dateTo) {
      ctx.addIssue({
        code: "custom",
        path: ["dateTo"],
        message: "dateTo must be on or after dateFrom",
      });
    }
  });
export type PlotRankingsInput = z.infer<typeof plotRankingsInputSchema>;

export const plotRankingMemberSchema = z.object({
  id: ledgerPartyShortcode,
  name: z.string(),
});
export type PlotRankingMember = z.infer<typeof plotRankingMemberSchema>;

export const plotRankingTargetSchema = z.object({
  id: z.string(),
  label: z.string(),
  subtitle: z.string().nullable(),
  date: plainDate.nullable(),
  entityRef: z.union([outingShortcode, recipeShortcode]).nullable(),
  entityKind: z.enum(["outing", "recipe"]),
  setType: outingSetTypeSchema.nullable(),
  seedRating: z.number().nullable(),
});
export type PlotRankingTarget = z.infer<typeof plotRankingTargetSchema>;

export const plotRankingSessionSchema = z.object({
  sessionIndex: z.number().int().min(1),
  id: z.string(),
  startedAt: z.string(),
  endedAt: z.string(),
  date: plainDate,
  inWindow: z.boolean(),
  activeComparisons: z.number().int().min(0),
  draws: z.number().int().min(0),
  skips: z.number().int().min(0),
  voids: z.number().int().min(0),
  rechecks: z.number().int().min(0),
  cumulativeComparisons: z.number().int().min(0),
  eligiblePoolSize: z.number().int().min(0),
  poolDelta: z.number().int(),
  newlyEnteredIds: z.array(z.string()),
});
export type PlotRankingSession = z.infer<typeof plotRankingSessionSchema>;

export const plotRankingTrackPointSchema = z.object({
  sessionId: z.string(),
  rank: z.number().int().min(1).nullable(),
  theta: z.number().nullable(),
  stars: z.number().nullable(),
  inPool: z.boolean(),
  comparisonsToDate: z.number().int().min(0),
});
export type PlotRankingTrackPoint = z.infer<typeof plotRankingTrackPointSchema>;

export const plotRankingTrackSchema = z.object({
  target: plotRankingTargetSchema,
  currentRank: z.number().int().min(1),
  previousRank: z.number().int().min(1).nullable(),
  netMovement: z.number().int().nullable(),
  latestSessionMovement: z.number().int().nullable(),
  theta: z.number(),
  se: z.number(),
  stars: z.number().nullable(),
  displayStars: z.number().nullable(),
  wins: z.number().int().min(0),
  losses: z.number().int().min(0),
  draws: z.number().int().min(0),
  comparisons: z.number().int().min(0),
  points: z.array(plotRankingTrackPointSchema),
});
export type PlotRankingTrack = z.infer<typeof plotRankingTrackSchema>;

export const plotRankingMoverSchema = z.object({
  target: plotRankingTargetSchema,
  fromRank: z.number().int().min(1),
  toRank: z.number().int().min(1),
  movement: z.number().int(),
  thetaDelta: z.number(),
  comparisonsAdded: z.number().int().min(0),
  basis: z.enum(["latest_session", "window"]),
});
export type PlotRankingMover = z.infer<typeof plotRankingMoverSchema>;

export const plotHeadToHeadMatrixItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  rank: z.number().int().min(1),
  entityRef: z.union([outingShortcode, recipeShortcode]).nullable(),
  entityKind: z.enum(["outing", "recipe"]),
});
export type PlotHeadToHeadMatrixItem = z.infer<
  typeof plotHeadToHeadMatrixItemSchema
>;

export const plotHeadToHeadCellStateSchema = z.enum([
  "self",
  "unplayed",
  "win",
  "loss",
  "draw",
]);
export type PlotHeadToHeadCellState = z.infer<
  typeof plotHeadToHeadCellStateSchema
>;

export const plotHeadToHeadCellSchema = z.object({
  rowId: z.string(),
  colId: z.string(),
  state: plotHeadToHeadCellStateSchema,
  wins: z.number().int().min(0),
  losses: z.number().int().min(0),
  draws: z.number().int().min(0),
  skips: z.number().int().min(0),
  voids: z.number().int().min(0),
  latestOutcome: z.enum(["win", "loss", "draw"]).nullable(),
  latestAt: z.string().nullable(),
});
export type PlotHeadToHeadCell = z.infer<typeof plotHeadToHeadCellSchema>;

export const plotRankingEvolutionSchema = z.object({
  scope: rankingScopeSchema,
  historyKind: z.literal("retrospective_replay"),
  historyDisclosure: z.string(),
  scaleKind: plotRankingScaleKindSchema,
  coverage: z.object({
    totalEligible: z.number().int().min(0),
    comparedCount: z.number().int().min(0),
    uncomparedCount: z.number().int().min(0),
    activeComparisons: z.number().int().min(0),
    skips: z.number().int().min(0),
    voids: z.number().int().min(0),
    sessionCount: z.number().int().min(0),
    windowSessionCount: z.number().int().min(0),
    coverageRatio: z.number().min(0).max(1),
  }),
  sessions: z.array(plotRankingSessionSchema),
  tracks: z.array(plotRankingTrackSchema),
  movers: z.array(plotRankingMoverSchema),
  matrix: z.object({
    items: z.array(plotHeadToHeadMatrixItemSchema),
    cells: z.array(plotHeadToHeadCellSchema),
  }),
});
export type PlotRankingEvolution = z.infer<typeof plotRankingEvolutionSchema>;

export const plotFoodFavoriteItemSchema = z.object({
  rank: z.number().int().min(1),
  target: plotRankingTargetSchema,
  theta: z.number(),
  se: z.number(),
  wins: z.number().int().min(0),
  losses: z.number().int().min(0),
  draws: z.number().int().min(0),
  comparisons: z.number().int().min(0),
  mealCountInWindow: z.number().int().min(0),
  totalMealCount: z.number().int().min(0),
  lastEatenDate: plainDate.nullable(),
  daysSinceLastEaten: z.number().int().min(0).nullable(),
  mealHistoryStatus: plotMealHistoryStatusSchema,
  costPerServingCents: z.number().int().min(0).nullable(),
  costStatus: plotCostStatusSchema,
  servings: z.number().positive().nullable(),
});
export type PlotFoodFavoriteItem = z.infer<typeof plotFoodFavoriteItemSchema>;

export const plotFoodFavoritesSchema = z.object({
  recipePool: plotRankingRecipePoolSchema,
  scaleKind: z.literal("recipe_ordinal"),
  coverage: z.object({
    totalRecipes: z.number().int().min(0),
    rankedRecipes: z.number().int().min(0),
    withActualMeals: z.number().int().min(0),
    withCostPerServing: z.number().int().min(0),
    skippedPortionsExcluded: z.number().int().min(0),
    futurePortionsExcluded: z.number().int().min(0),
    unknownMealDateCount: z.number().int().min(0),
    neverTriedCount: z.number().int().min(0),
    activeComparisons: z.number().int().min(0),
    skips: z.number().int().min(0),
    voids: z.number().int().min(0),
  }),
  items: z.array(plotFoodFavoriteItemSchema),
});
export type PlotFoodFavorites = z.infer<typeof plotFoodFavoritesSchema>;

export const plotForgottenFavoriteCandidateSchema = z.object({
  rank: z.number().int().min(1),
  target: plotRankingTargetSchema,
  theta: z.number(),
  comparisons: z.number().int().min(0),
  totalMealCount: z.number().int().min(0),
  lastEatenDate: plainDate.nullable(),
  daysSinceLastEaten: z.number().int().min(0).nullable(),
  costPerServingCents: z.number().int().min(0).nullable(),
  mealHistoryStatus: plotMealHistoryStatusSchema,
  bucket: plotForgottenBucketSchema,
});
export type PlotForgottenFavoriteCandidate = z.infer<
  typeof plotForgottenFavoriteCandidateSchema
>;

export const plotForgottenFavoritesSchema = z.object({
  criteria: z.object({
    maxRank: z.number().int().min(1),
    minDaysSinceEaten: z.number().int().min(1),
    minComparisons: z.number().int().min(0),
  }),
  counts: z.object({
    matchingCount: z.number().int().min(0),
    recentlyEatenCount: z.number().int().min(0),
    neverTriedCount: z.number().int().min(0),
    unknownHistoryCount: z.number().int().min(0),
  }),
  candidates: z.array(plotForgottenFavoriteCandidateSchema),
});
export type PlotForgottenFavorites = z.infer<
  typeof plotForgottenFavoritesSchema
>;

export const plotRankCorrelationSchema = z.object({
  spearmanRho: z.number().min(-1).max(1).nullable(),
  pairCount: z.number().int().min(0),
  suppressedReason: z.string().nullable(),
});
export type PlotRankCorrelation = z.infer<typeof plotRankCorrelationSchema>;

export const plotMethodComparisonMemberSchema = z.object({
  id: ledgerPartyShortcode,
  name: z.string(),
  activeComparisons: z.number().int().min(0),
  weight: z.number().min(0),
});
export type PlotMethodComparisonMember = z.infer<
  typeof plotMethodComparisonMemberSchema
>;

export const plotMethodComparisonRowSchema = z.object({
  target: plotRankingTargetSchema,
  directRating: z.number().nullable(),
  directRank: z.number().int().min(1).nullable(),
  fittedRank: z.number().int().min(1),
  fittedTheta: z.number(),
  fittedSe: z.number(),
  fittedStars: z.number().nullable(),
  fittedDisplayStars: z.number().nullable(),
  personalComparisons: z.number().int().min(0),
  consensusRank: z.number().int().min(1).nullable(),
  consensusTheta: z.number().nullable(),
  consensusSe: z.number().nullable(),
  consensusSufficient: z.boolean(),
  consensusMemberCount: z.number().int().min(0),
  consensusTotalComparisons: z.number().int().min(0),
  /** `directRank - fittedRank`; positive means pairwise fit ranked it higher than direct rating. */
  directToFittedRankShift: z.number().int().nullable(),
  /** `consensusRank - fittedRank`; positive means this member ranks it higher than household consensus. */
  fittedToConsensusRankShift: z.number().int().nullable(),
  /** `fittedStars - directRating` for shows; null for recipes. */
  directToFittedStarDelta: z.number().nullable(),
});
export type PlotMethodComparisonRow = z.infer<
  typeof plotMethodComparisonRowSchema
>;

export const plotRankingMethodComparisonSchema = z.object({
  scope: rankingScopeSchema,
  scaleKind: plotRankingScaleKindSchema,
  coverage: z.object({
    totalEligible: z.number().int().min(0),
    withDirectRating: z.number().int().min(0),
    withPersonalComparisons: z.number().int().min(0),
    inConsensusPool: z.number().int().min(0),
    sufficientConsensus: z.number().int().min(0),
    overlapAllThree: z.number().int().min(0),
    participatingMembers: z.array(plotMethodComparisonMemberSchema),
    minComparisonsPerMember: z.number().int().min(1),
  }),
  correlations: z.object({
    directVsFitted: plotRankCorrelationSchema,
    fittedVsConsensus: plotRankCorrelationSchema,
    directVsConsensus: plotRankCorrelationSchema,
  }),
  rows: z.array(plotMethodComparisonRowSchema),
});
export type PlotRankingMethodComparison = z.infer<
  typeof plotRankingMethodComparisonSchema
>;

export const plotRankingsOutputSchema = z.object({
  dateFrom: plainDate,
  dateTo: plainDate,
  asOf: plainDate,
  scope: rankingScopeSchema,
  member: plotRankingMemberSchema,
  availableMembers: z.array(plotRankingMemberSchema),
  warnings: z.array(z.string()),
  evolution: plotRankingEvolutionSchema,
  foodFavorites: plotFoodFavoritesSchema,
  forgottenFavorites: plotForgottenFavoritesSchema,
  methodComparison: plotRankingMethodComparisonSchema,
});
export type PlotRankingsOutput = z.infer<typeof plotRankingsOutputSchema>;
