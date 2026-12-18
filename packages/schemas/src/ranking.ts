import { z } from "zod";
import { plainDate } from "./base-entity";
import { dateTime } from "./codec";
import {
  ledgerPartyShortcode,
  outingShortcode,
  recipeShortcode,
} from "./identifier-fields";
import { outingSetTypeSchema } from "./outing-fields";

export const rankingScopeValues = ["outing_sets:shows", "recipes"] as const;
export type RankingScope = (typeof rankingScopeValues)[number];
export const rankingScopeSchema = z.enum(rankingScopeValues);

export const RANKING_SCOPE_LABELS: Record<RankingScope, string> = {
  "outing_sets:shows": "Live shows",
  recipes: "Recipes",
};

const rankingOutcomeValues = ["a", "b", "draw", "skip"] as const;
export type RankingOutcome = (typeof rankingOutcomeValues)[number];
export const rankingOutcomeSchema = z.enum(rankingOutcomeValues);

const rankingRecipePoolValues = ["tried", "all"] as const;
export type RankingRecipePool = (typeof rankingRecipePoolValues)[number];
const rankingRecipePoolSchema = z.enum(rankingRecipePoolValues);

/** Target identifier in a scope: OutingSet UUID for `outing_sets:shows`, Recipe shortcode for `recipes`. */
const rankingTargetIdSchema = z.string().min(1).max(100);

export const rankingRecordComparisonInput = z.strictObject({
  scope: rankingScopeSchema,
  /** Defaults to the signed-in member's LedgerParty when omitted. */
  ledgerPartyId: ledgerPartyShortcode.optional(),
  targetAId: rankingTargetIdSchema,
  targetBId: rankingTargetIdSchema,
  outcome: rankingOutcomeSchema,
  isRecheck: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(1).max(200),
  /** Optional explicit timestamp for historical imports; defaults to server now. */
  createdAt: dateTime.optional(),
  /** Optional explicit void timestamp for historical tombstones. */
  voidedAt: dateTime.nullable().optional(),
});
export type RankingRecordComparisonInput = z.infer<
  typeof rankingRecordComparisonInput
>;

export const rankingUndoComparisonInput = z.strictObject({
  scope: rankingScopeSchema.optional(),
  ledgerPartyId: ledgerPartyShortcode.optional(),
  /** Specific comparison ID to void; omits to void the member's latest active comparison in scope. */
  comparisonId: z.uuid().optional(),
});
export type RankingUndoComparisonInput = z.infer<
  typeof rankingUndoComparisonInput
>;

export const rankingNextMatchInput = z.strictObject({
  scope: rankingScopeSchema,
  ledgerPartyId: ledgerPartyShortcode.optional(),
  recipePool: rankingRecipePoolSchema.default("tried"),
  includeComedy: z.boolean().default(false),
  excludePairKeys: z.array(z.string().min(1)).max(100).default([]),
  focusTargetIds: z.array(rankingTargetIdSchema).max(50).default([]),
});
export type RankingNextMatchInput = z.infer<typeof rankingNextMatchInput>;

export const rankingLeaderboardInput = z.strictObject({
  scope: rankingScopeSchema,
  ledgerPartyId: ledgerPartyShortcode.optional(),
  recipePool: rankingRecipePoolSchema.default("tried"),
  includeComedy: z.boolean().default(false),
  includeRecency: z.boolean().default(true),
  /** When true for `outing_sets:shows`, restrict fit inputs and ranks to sets whose parent Outing attendance has `publishToSite = true`. */
  publishedOnly: z.boolean().default(false),
  asOf: dateTime.optional(),
});
export type RankingLeaderboardInput = z.infer<typeof rankingLeaderboardInput>;

export const rankingConsensusInput = z.strictObject({
  scope: rankingScopeSchema,
  recipePool: rankingRecipePoolSchema.default("tried"),
  includeComedy: z.boolean().default(false),
  minComparisonsPerMember: z.number().int().min(1).max(20).default(2),
});
export type RankingConsensusInput = z.infer<typeof rankingConsensusInput>;

const rankingTargetSummaryOut = z.object({
  id: z.string(),
  label: z.string(),
  subtitle: z.string().nullable(),
  date: plainDate.nullable(),
  entityRef: z.union([outingShortcode, recipeShortcode]).nullable(),
  entityKind: z.enum(["outing", "recipe"]),
  entityName: z.string().nullable().optional(),
  setType: outingSetTypeSchema.nullable(),
  seedRating: z.number().nullable(),
});
export type RankingTargetSummaryOut = z.infer<typeof rankingTargetSummaryOut>;

const rankingLeaderboardEntryOut = z.object({
  rank: z.number().int().min(1),
  target: rankingTargetSummaryOut,
  theta: z.number(),
  se: z.number(),
  wins: z.number().int().min(0),
  losses: z.number().int().min(0),
  draws: z.number().int().min(0),
  comparisons: z.number().int().min(0),
  /** Concert-calibrated star display (only populated for `outing_sets:shows`). */
  stars: z.number().nullable(),
  /** Concert recency-adjusted star display (only populated for `outing_sets:shows`). */
  displayStars: z.number().nullable(),
  /** Positive = climbed ranks in latest session; negative = dropped; null = no previous session. */
  movement: z.number().int().nullable(),
});
export type RankingLeaderboardEntryOut = z.infer<
  typeof rankingLeaderboardEntryOut
>;

const rankingCoverageStatsOut = z.object({
  totalItems: z.number().int().min(0),
  totalComparisons: z.number().int().min(0),
  activeComparisons: z.number().int().min(0),
  skips: z.number().int().min(0),
  uncomparedCount: z.number().int().min(0),
  minComparisons: z.number().int().min(0),
  medianComparisons: z.number(),
  targetComparisonsPerItem: z.number().int().min(1),
  coverageRatio: z.number().min(0).max(1),
});
export type RankingCoverageStatsOut = z.infer<typeof rankingCoverageStatsOut>;

export const rankingNextMatchOut = z.object({
  scope: rankingScopeSchema,
  ledgerPartyId: ledgerPartyShortcode,
  revision: z.string(),
  stats: rankingCoverageStatsOut,
  match: z
    .object({
      pairKey: z.string(),
      targetA: rankingTargetSummaryOut,
      targetB: rankingTargetSummaryOut,
      isRecheck: z.boolean(),
      reason: z.string(),
      aScore: z.object({
        theta: z.number(),
        comparisons: z.number().int().min(0),
        rank: z.number().int().min(1).nullable(),
      }),
      bScore: z.object({
        theta: z.number(),
        comparisons: z.number().int().min(0),
        rank: z.number().int().min(1).nullable(),
      }),
    })
    .nullable(),
});
export type RankingNextMatchOut = z.infer<typeof rankingNextMatchOut>;

export const rankingLeaderboardOut = z.object({
  scope: rankingScopeSchema,
  ledgerPartyId: ledgerPartyShortcode,
  revision: z.string(),
  stats: rankingCoverageStatsOut,
  entries: z.array(rankingLeaderboardEntryOut),
  recentComparisons: z.array(
    z.object({
      id: z.uuid(),
      targetALabel: z.string(),
      targetBLabel: z.string(),
      outcome: rankingOutcomeSchema,
      isRecheck: z.boolean(),
      createdAt: dateTime,
    }),
  ),
});
export type RankingLeaderboardOut = z.infer<typeof rankingLeaderboardOut>;

const rankingConsensusEntryOut = z.object({
  rank: z.number().int().min(1),
  target: rankingTargetSummaryOut,
  theta: z.number(),
  se: z.number(),
  sufficient: z.boolean(),
  perMemberComparisons: z.array(
    z.object({
      ledgerPartyId: ledgerPartyShortcode,
      ledgerPartyName: z.string(),
      comparisons: z.number().int().min(0),
    }),
  ),
});
export type RankingConsensusEntryOut = z.infer<typeof rankingConsensusEntryOut>;

export const rankingConsensusOut = z.object({
  scope: rankingScopeSchema,
  participatingMembers: z.array(
    z.object({
      ledgerPartyId: ledgerPartyShortcode,
      ledgerPartyName: z.string(),
      activeComparisons: z.number().int().min(0),
    }),
  ),
  sharedTargetCount: z.number().int().min(0),
  minComparisonsPerMember: z.number().int().min(1),
  sufficient: z.boolean(),
  entries: z.array(rankingConsensusEntryOut),
});
export type RankingConsensusOut = z.infer<typeof rankingConsensusOut>;

export const rankingComparisonOut = z.object({
  id: z.uuid(),
  scope: rankingScopeSchema,
  ledgerPartyId: ledgerPartyShortcode,
  targetAId: z.string(),
  targetBId: z.string(),
  outcome: rankingOutcomeSchema,
  isRecheck: z.boolean(),
  idempotencyKey: z.string(),
  createdAt: dateTime,
  voidedAt: dateTime.nullable(),
});
export type RankingComparisonOut = z.infer<typeof rankingComparisonOut>;
