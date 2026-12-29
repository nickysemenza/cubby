import { z } from "zod";
import { plainDate } from "./base-entity";
import { dateTime } from "./codec";
import {
  ledgerPartyShortcode,
  imageShortcode,
  outingShortcode,
  placeShortcode,
  productCategoryShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifier-fields";
import { outingRatingSchema, outingSetTypeSchema } from "./outing-fields";
import {
  productAttributes,
  productRatingProfile,
  productRatingProfileKey,
} from "./product-rating-profiles";

export const rankingScopeValues = [
  "outing_sets:shows",
  "recipes",
  "products",
] as const;
export type RankingScope = (typeof rankingScopeValues)[number];
export const rankingScopeSchema = z.enum(rankingScopeValues);

export const RANKING_SCOPE_LABELS: Record<RankingScope, string> = {
  "outing_sets:shows": "Live shows",
  recipes: "Recipes",
  products: "Products",
};

const rankingOutcomeValues = ["a", "b", "draw", "skip"] as const;
export type RankingOutcome = (typeof rankingOutcomeValues)[number];
export const rankingOutcomeSchema = z.enum(rankingOutcomeValues);

const rankingRecipePoolValues = ["tried", "all"] as const;
export type RankingRecipePool = (typeof rankingRecipePoolValues)[number];
const rankingRecipePoolSchema = z.enum(rankingRecipePoolValues);

/** Target identifier in a scope: OutingSet UUID for `outing_sets:shows`, Recipe shortcode for `recipes`, Product shortcode for `products`. */
const rankingTargetIdSchema = z.string().min(1).max(100);

/** The category whose Products are ranked. Required for `products`, refused elsewhere. */
const rankingCategory = { categoryId: productCategoryShortcode.optional() };
const categoryMatchesScope = (input: {
  scope: RankingScope;
  categoryId?: string;
}) => (input.scope === "products") === (input.categoryId !== undefined);
const categoryScopeIssue = {
  path: ["categoryId"],
  message: "Pass categoryId with the products scope, and only then.",
};

export const rankingRecordComparisonInput = z
  .strictObject({
    scope: rankingScopeSchema,
    ...rankingCategory,
    /** Defaults to the signed-in member's LedgerParty when omitted; `products` accepts no one else. */
    ledgerPartyId: ledgerPartyShortcode.optional(),
    targetAId: rankingTargetIdSchema,
    targetBId: rankingTargetIdSchema,
    outcome: rankingOutcomeSchema,
    isRecheck: z.boolean().default(false),
    idempotencyKey: z.string().trim().min(1).max(200),
    /** Optional explicit timestamp for historical imports; defaults to server now. Refused for `products`. */
    createdAt: dateTime.optional(),
    /** Optional explicit void timestamp for historical tombstones. Refused for `products`. */
    voidedAt: dateTime.nullable().optional(),
  })
  .refine(categoryMatchesScope, categoryScopeIssue);
export type RankingRecordComparisonInput = z.infer<
  typeof rankingRecordComparisonInput
>;

export const rankingUndoComparisonInput = z
  .strictObject({
    scope: rankingScopeSchema.optional(),
    /** With `products`, which category's latest comparison to void. */
    ...rankingCategory,
    ledgerPartyId: ledgerPartyShortcode.optional(),
    /** Specific comparison ID to void; omits to void the member's latest active comparison in scope. */
    comparisonId: z.uuid().optional(),
  })
  .refine(
    (input) =>
      input.categoryId
        ? input.scope === "products"
        : input.scope !== "products" || input.comparisonId !== undefined,
    categoryScopeIssue,
  );
export type RankingUndoComparisonInput = z.infer<
  typeof rankingUndoComparisonInput
>;

export const rankingNextMatchInput = z
  .strictObject({
    scope: rankingScopeSchema,
    ...rankingCategory,
    ledgerPartyId: ledgerPartyShortcode.optional(),
    recipePool: rankingRecipePoolSchema.default("tried"),
    includeComedy: z.boolean().default(false),
    excludePairKeys: z.array(z.string().min(1)).max(100).default([]),
    focusTargetIds: z.array(rankingTargetIdSchema).max(50).default([]),
  })
  .refine(categoryMatchesScope, categoryScopeIssue);
export type RankingNextMatchInput = z.infer<typeof rankingNextMatchInput>;

export const rankingLeaderboardInput = z
  .strictObject({
    scope: rankingScopeSchema,
    ...rankingCategory,
    ledgerPartyId: ledgerPartyShortcode.optional(),
    recipePool: rankingRecipePoolSchema.default("tried"),
    includeComedy: z.boolean().default(false),
    includeRecency: z.boolean().default(true),
    /** When true for `outing_sets:shows`, restrict fit inputs and ranks to sets whose parent Outing attendance has `publishToSite = true`. */
    publishedOnly: z.boolean().default(false),
    asOf: dateTime.optional(),
  })
  .refine(categoryMatchesScope, categoryScopeIssue);
export type RankingLeaderboardInput = z.infer<typeof rankingLeaderboardInput>;

export const rankingConsensusInput = z
  .strictObject({
    scope: rankingScopeSchema,
    ...rankingCategory,
    recipePool: rankingRecipePoolSchema.default("tried"),
    includeComedy: z.boolean().default(false),
    minComparisonsPerMember: z.number().int().min(1).max(20).default(2),
  })
  .refine(categoryMatchesScope, categoryScopeIssue);
export type RankingConsensusInput = z.infer<typeof rankingConsensusInput>;

const rankingTargetSummaryOut = z
  .object({
    id: z.string(),
    label: z.string(),
    subtitle: z.string().nullable(),
    date: plainDate.nullable(),
    entityRef: z
      .union([outingShortcode, recipeShortcode, productShortcode])
      .nullable(),
    entityKind: z.enum(["outing", "recipe", "product"]),
    entityName: z.string().nullable().optional(),
    /** `products` only: where the member last tried it. */
    placeName: z.string().nullable().optional(),
    /** `products` only: its cover, else the member's latest photo of it. */
    photoUrl: z.string().nullable().optional(),
    setType: outingSetTypeSchema.nullable(),
    seedRating: z.number().nullable(),
  })
  .meta({ id: "RankingTargetSummary" });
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

const rankingMatchScoreOut = z.object({
  theta: z.number(),
  comparisons: z.number().int().min(0),
  rank: z.number().int().min(1).nullable(),
});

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
      /** Null for `products`, whose comparisons are blind to scores and ranks. */
      aScore: rankingMatchScoreOut.nullable(),
      bScore: rankingMatchScoreOut.nullable(),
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

// ---------------------------------------------------------------------------
// Product experiences: what makes a Product rankable for a member
// ---------------------------------------------------------------------------

const namedRef = <Id extends z.ZodType>(id: Id) =>
  z.object({ id, name: z.string() });

export const rankingScopesInput = z.strictObject({
  /** Just the ranking this category belongs to, rated yet or not. */
  categoryId: productCategoryShortcode.optional(),
});
export type RankingScopesInput = z.infer<typeof rankingScopesInput>;

const ratingCategoryOut = z
  .object({
    categoryId: productCategoryShortcode,
    name: z.string(),
    emoji: z.string().nullable(),
  })
  .meta({ id: "RatingCategory" });
export type RatingCategoryOut = z.infer<typeof ratingCategoryOut>;

const rankingProductScopeOut = ratingCategoryOut
  .extend({
    /** Every category ranked here that a Product can be filed in. */
    assignableCategories: z.array(ratingCategoryOut),
    /** Where to file a new Product, or null when a member must choose. */
    defaultCategoryId: productCategoryShortcode.nullable(),
    profileKey: productRatingProfileKey.nullable(),
    profile: productRatingProfile,
    experienceCount: z.number().int().min(0),
  })
  .meta({ id: "RatingScope" });
export const rankingScopesOut = z.object({
  scopes: z.array(rankingProductScopeOut),
  /** Every profile a category can choose as `ratingProfile`. */
  profiles: z.array(
    z.object({ key: productRatingProfileKey, profile: productRatingProfile }),
  ),
  defaultProfile: productRatingProfile,
});
export type RankingScopesOut = z.infer<typeof rankingScopesOut>;

const ratedProductOut = z
  .object({
    id: productShortcode,
    name: z.string(),
    brand: z.string().nullable(),
    size: z.string().nullable(),
    /** Null once its category is cleared; its experiences stay but rank nowhere. */
    categoryId: productCategoryShortcode.nullable(),
    attributes: productAttributes,
    photoUrl: z.string().nullable(),
  })
  .meta({ id: "RatedProduct" });
export type RatedProductOut = z.infer<typeof ratedProductOut>;

const experienceParticipantOut = z
  .object({
    ledgerPartyId: ledgerPartyShortcode,
    name: z.string(),
    score: z.number().nullable(),
    note: z.string().nullable(),
  })
  .meta({ id: "ExperienceParticipant" });

export const productExperienceOut = z
  .object({
    id: z.uuid(),
    date: plainDate.nullable(),
    /** The ranking target it counts toward, shared by Products of the same rank. */
    targetId: productShortcode,
    product: ratedProductOut,
    place: namedRef(placeShortcode).nullable(),
    photo: z.object({ id: imageShortcode, url: z.string() }).nullable(),
    participants: z.array(experienceParticipantOut),
    /** The Product it was corrected from. Move it back there to undo. */
    movedFrom: namedRef(productShortcode).nullable(),
  })
  .meta({ id: "ProductExperience" });
export type ProductExperienceOut = z.infer<typeof productExperienceOut>;

export const rankingExperiencesInput = z.strictObject({
  categoryId: productCategoryShortcode.optional(),
  /** Also lists Products that share its rank. */
  productId: productShortcode.optional(),
  experienceId: z.uuid().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.number().int().min(0).default(0),
});
export type RankingExperiencesInput = z.infer<typeof rankingExperiencesInput>;

export const rankingExperiencesOut = z.object({
  /** The signed-in member, or null for a login with no member. */
  ledgerPartyId: ledgerPartyShortcode.nullable(),
  items: z.array(productExperienceOut),
  nextCursor: z.number().int().nullable(),
});
export type RankingExperiencesOut = z.infer<typeof rankingExperiencesOut>;

const productFacts = z.strictObject({
  categoryId: productCategoryShortcode,
  name: z.string().trim().min(1).max(200),
  brand: z.string().trim().min(1).max(200).nullish(),
  size: z.string().trim().min(1).max(100).nullish(),
  attributes: productAttributes.default({}),
});
/** A known Product, or facts to match against the category and create if new. */
const ratedProductTarget = z
  .strictObject({
    productId: productShortcode.optional(),
    /** Refuse `productId` unless it ranks with this category. */
    categoryId: productCategoryShortcode.optional(),
    facts: productFacts.optional(),
    /** Create even though similar Products exist. */
    createNew: z.boolean().default(false),
  })
  .refine(
    (target) =>
      (target.productId === undefined) !== (target.facts === undefined),
    { path: ["productId"], message: "Pass either productId or facts." },
  )
  .refine((target) => !target.facts || target.categoryId === undefined, {
    path: ["categoryId"],
    message: "Facts name their own category.",
  })
  .meta({ id: "ExperienceTarget" });
export type RatedProductTarget = z.infer<typeof ratedProductTarget>;

const experienceParticipantInput = z
  .strictObject({
    /** Defaults to the signed-in member. */
    ledgerPartyId: ledgerPartyShortcode.optional(),
    /** Omit to keep, null to clear. */
    score: outingRatingSchema.nullable().optional(),
    note: z.string().trim().max(5000).nullable().optional(),
  })
  .meta({ id: "ExperienceParticipantInput" });
export type ExperienceParticipantInput = z.infer<
  typeof experienceParticipantInput
>;
const experienceDetails = {
  date: plainDate.nullable().optional(),
  placeId: placeShortcode.nullable().optional(),
  imageId: imageShortcode.nullable().optional(),
};

export const rankingLogExperienceInput = z.strictObject({
  target: ratedProductTarget,
  ...experienceDetails,
  /** Everyone who tried it. Defaults to the signed-in member alone. */
  participants: z
    .array(experienceParticipantInput)
    .min(1)
    .max(20)
    .default([{}]),
  idempotencyKey: z.string().trim().min(1).max(200),
});
export type RankingLogExperienceInput = z.infer<
  typeof rankingLogExperienceInput
>;

/** `choose` saved nothing: resend with one candidate's id, or `createNew`. */
export const rankingExperienceChangeOut = z.object({
  status: z.enum(["saved", "choose"]),
  experiences: z.array(productExperienceOut),
  candidates: z.array(ratedProductOut),
});
export type RankingExperienceChangeOut = z.infer<
  typeof rankingExperienceChangeOut
>;

export const rankingUpdateExperienceInput = z.strictObject({
  experienceId: z.uuid(),
  ...experienceDetails,
  /** Added or updated; anyone not named is unchanged. */
  participants: z.array(experienceParticipantInput).max(20).default([]),
  removeParticipantIds: z.array(ledgerPartyShortcode).max(20).default([]),
  /** Remove the whole experience, or bring it back. */
  removed: z.boolean().optional(),
});
export type RankingUpdateExperienceInput = z.infer<
  typeof rankingUpdateExperienceInput
>;

export const rankingMoveExperiencesInput = z.strictObject({
  experienceIds: z.array(z.uuid()).min(1).max(100),
  /** Where they are now; the move is refused if any is elsewhere. */
  fromProductId: productShortcode,
  target: ratedProductTarget,
});
export type RankingMoveExperiencesInput = z.infer<
  typeof rankingMoveExperiencesInput
>;
