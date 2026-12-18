import { z } from "zod";

import { plainDate } from "./base-entity";
import {
  artistShortcode,
  expenseShortcode,
  ledgerPartyShortcode,
  outingShortcode,
  placeShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  spendingCategoryShortcode,
} from "./identifiers";
import {
  outingKindSchema,
  outingSetTypeSchema,
  outingTierSchema,
  placeKindSchema,
} from "./outing-fields";

export const OUTING_REPORT_IDS = [
  "year_in_music",
  "festival_recap",
  "artist_history",
  "our_taste",
  "worth_it",
  "places",
  "taste_over_time",
  "entertainment_spending",
  "collection_overlap",
] as const;

export const outingReportIdSchema = z.enum(OUTING_REPORT_IDS);
export type OutingReportId = z.infer<typeof outingReportIdSchema>;

export const artistCreditConventionSchema = z.enum([
  "billed",
  "include_group_members",
]);
export type ArtistCreditConvention = z.infer<
  typeof artistCreditConventionSchema
>;

export const spendingDateBasisSchema = z.enum(["outing", "purchase"]);
export type SpendingDateBasis = z.infer<typeof spendingDateBasisSchema>;

export const tasteSortSchema = z.enum(["gap", "agreement", "consensus"]);
export type TasteSort = z.infer<typeof tasteSortSchema>;

export const entertainmentSpendBucketSchema = z.enum([
  "tickets",
  "travel",
  "lodging",
  "other_trip",
]);
export type EntertainmentSpendBucket = z.infer<
  typeof entertainmentSpendBucketSchema
>;

export const plotOutingsInputSchema = z
  .object({
    dateFrom: plainDate,
    dateTo: plainDate,
    member: ledgerPartyShortcode.optional(),
    report: outingReportIdSchema.default("year_in_music"),
    festivalId: outingShortcode.optional(),
    artistId: artistShortcode.optional(),
    creditConvention: artistCreditConventionSchema.default("billed"),
    tier: outingTierSchema.optional(),
    festivalsOnly: z.boolean().optional(),
    spendingDateBasis: spendingDateBasisSchema.default("outing"),
    tasteSort: tasteSortSchema.default("gap"),
    compareMemberA: ledgerPartyShortcode.optional(),
    compareMemberB: ledgerPartyShortcode.optional(),
    includeHistoricalTicketFallback: z.boolean().default(true),
  })
  .superRefine(({ dateFrom, dateTo }, ctx) => {
    if (dateFrom > dateTo) {
      ctx.addIssue({
        code: "custom",
        path: ["dateTo"],
        message: "dateTo must be on or after dateFrom",
      });
    }
  });
export type PlotOutingsInput = z.infer<typeof plotOutingsInputSchema>;

// ─── Shared typed entity references ─────────────────────────────────────────

export const outingMemberRefSchema = z.object({
  id: ledgerPartyShortcode,
  name: z.string(),
});
export type OutingMemberRef = z.infer<typeof outingMemberRefSchema>;

export const outingArtistRefSchema = z.object({
  id: artistShortcode,
  name: z.string(),
});
export type OutingArtistRef = z.infer<typeof outingArtistRefSchema>;

export const outingPlaceRefSchema = z.object({
  id: placeShortcode,
  name: z.string(),
  kind: placeKindSchema,
  locality: z.string().nullable(),
});
export type OutingPlaceRef = z.infer<typeof outingPlaceRefSchema>;

export const outingSummaryRefSchema = z.object({
  id: outingShortcode,
  name: z.string(),
  kind: outingKindSchema,
  startDate: plainDate,
  endDate: plainDate.nullable(),
  place: outingPlaceRefSchema.nullable(),
});
export type OutingSummaryRef = z.infer<typeof outingSummaryRefSchema>;

export const howCalculatedSchema = z.object({
  formula: z.string(),
  source: z.string(),
  dateBasis: z.string(),
  exclusions: z.array(z.string()),
});
export type HowCalculated = z.infer<typeof howCalculatedSchema>;

// ─── 1. My year in music ────────────────────────────────────────────────────

export const yearInMusicMonthSchema = z.object({
  month: z.string(),
  showsCount: z.number().int().min(0),
  festivalsCount: z.number().int().min(0),
  setsCount: z.number().int().min(0),
  uniqueActsCount: z.number().int().min(0),
  firstSightingsCount: z.number().int().min(0),
  repeatsCount: z.number().int().min(0),
});

export const yearInMusicArtistRowSchema = z.object({
  artist: outingArtistRefSchema,
  setsInWindow: z.number().int().min(0),
  totalSetsEver: z.number().int().min(0),
  firstSeenDate: plainDate,
  isFirstSightingInWindow: z.boolean(),
  directSetsInWindow: z.number().int().min(0),
  groupCreditSetsInWindow: z.number().int().min(0),
  outings: z.array(outingSummaryRefSchema),
});

export const yearInMusicReportSchema = z.object({
  summary: z.object({
    outingsCount: z.number().int().min(0),
    showsCount: z.number().int().min(0),
    festivalsCount: z.number().int().min(0),
    setsCount: z.number().int().min(0),
    unconfirmedSetsCount: z.number().int().min(0),
    uniqueActsCount: z.number().int().min(0),
    firstSightingsCount: z.number().int().min(0),
    repeatsCount: z.number().int().min(0),
  }),
  monthly: z.array(yearInMusicMonthSchema),
  artists: z.array(yearInMusicArtistRowSchema),
  outings: z.array(
    outingSummaryRefSchema.extend({
      setCount: z.number().int().min(0),
      uniqueActCount: z.number().int().min(0),
    }),
  ),
  howCalculated: howCalculatedSchema,
});
export type YearInMusicReport = z.infer<typeof yearInMusicReportSchema>;

// ─── 2. Festival recap ──────────────────────────────────────────────────────

export const festivalAttendanceStatusSchema = z.enum([
  "recorded",
  "unknown_set_attendance",
]);

export const festivalRecapSetRowSchema = z.object({
  setKey: z.string().min(1),
  date: plainDate,
  sortOrder: z.number().int().min(0),
  stage: z.string().nullable(),
  stageLabel: z.string(),
  setType: outingSetTypeSchema,
  label: z.string(),
  artists: z.array(outingArtistRefSchema),
  isDiscovery: z.boolean(),
  discoveryArtistIds: z.array(artistShortcode),
  attendanceScope: z.enum(["shared", "individual", "unrecorded"]),
  attendees: z.array(
    z.object({
      member: outingMemberRefSchema,
      status: festivalAttendanceStatusSchema,
      rating: z.number().nullable(),
    }),
  ),
  averageRating: z.number().nullable(),
});

export const festivalHeatmapCellSchema = z.object({
  day: plainDate,
  stage: z.string(),
  setCount: z.number().int().min(0),
  sharedCount: z.number().int().min(0),
  individualCount: z.number().int().min(0),
  unrecordedCount: z.number().int().min(0),
  averageRating: z.number().nullable(),
  setKeys: z.array(z.string().min(1)),
});

export const festivalRecapReportSchema = z.object({
  selectedFestival: outingSummaryRefSchema.nullable(),
  availableFestivals: z.array(outingSummaryRefSchema),
  days: z.array(plainDate),
  stages: z.array(z.string()),
  heatmap: z.array(festivalHeatmapCellSchema),
  sets: z.array(festivalRecapSetRowSchema),
  favorites: z.array(festivalRecapSetRowSchema),
  discoveries: z.array(
    z.object({
      artist: outingArtistRefSchema,
      firstSeenDate: plainDate,
      setKey: z.string().min(1),
      stageLabel: z.string(),
    }),
  ),
  attendanceSummary: z.object({
    festivalAttendees: z.array(outingMemberRefSchema),
    sharedSetsCount: z.number().int().min(0),
    individualSetsCount: z.number().int().min(0),
    unrecordedSetsCount: z.number().int().min(0),
    note: z.string(),
  }),
  howCalculated: howCalculatedSchema,
});
export type FestivalRecapReport = z.infer<typeof festivalRecapReportSchema>;

// ─── 3. Artist history ──────────────────────────────────────────────────────

export const artistAppearanceRowSchema = z.object({
  setKey: z.string().min(1),
  date: plainDate,
  outing: outingSummaryRefSchema,
  effectivePlace: outingPlaceRefSchema.nullable(),
  stage: z.string().nullable(),
  setType: outingSetTypeSchema,
  isJointBill: z.boolean(),
  creditType: z.enum(["direct", "group_member"]),
  billedArtists: z.array(outingArtistRefSchema),
  ratings: z.array(
    z.object({
      member: outingMemberRefSchema,
      directRating: z.number().nullable(),
      fittedStars: z.number().nullable(),
    }),
  ),
  averageDirectRating: z.number().nullable(),
});

export const artistHistoryReportSchema = z.object({
  selectedArtist: outingArtistRefSchema
    .extend({
      aliases: z.array(z.string()),
      members: z.array(outingArtistRefSchema),
      groups: z.array(outingArtistRefSchema),
    })
    .nullable(),
  availableArtists: z.array(
    outingArtistRefSchema.extend({
      directSetCount: z.number().int().min(0),
      totalCreditedSetCount: z.number().int().min(0),
    }),
  ),
  creditConvention: artistCreditConventionSchema,
  summary: z.object({
    totalSets: z.number().int().min(0),
    directSets: z.number().int().min(0),
    groupCreditSets: z.number().int().min(0),
    soloSets: z.number().int().min(0),
    jointBillSets: z.number().int().min(0),
    liveSets: z.number().int().min(0),
    djSets: z.number().int().min(0),
    comedySets: z.number().int().min(0),
    firstSeenDate: plainDate.nullable(),
    lastSeenDate: plainDate.nullable(),
    averageDirectRating: z.number().nullable(),
  }),
  appearances: z.array(artistAppearanceRowSchema),
  howCalculated: howCalculatedSchema,
});
export type ArtistHistoryReport = z.infer<typeof artistHistoryReportSchema>;

// ─── 4. Our taste (paired set ratings) ──────────────────────────────────────

export const pairedSetRatingRowSchema = z.object({
  setKey: z.string().min(1),
  label: z.string(),
  date: plainDate,
  setType: outingSetTypeSchema,
  outing: outingSummaryRefSchema,
  artists: z.array(outingArtistRefSchema),
  directRatingA: z.number().nullable(),
  directRatingB: z.number().nullable(),
  directGap: z.number().nullable(),
  fittedStarsA: z.number().nullable(),
  fittedStarsB: z.number().nullable(),
  fittedGap: z.number().nullable(),
  comparisonsA: z.number().int().min(0),
  comparisonsB: z.number().int().min(0),
  consensusRank: z.number().int().min(1).nullable(),
  consensusStars: z.number().nullable(),
  consensusSufficient: z.boolean(),
});

export const ourTasteReportSchema = z.object({
  memberA: outingMemberRefSchema.nullable(),
  memberB: outingMemberRefSchema.nullable(),
  sort: tasteSortSchema,
  overlap: z.object({
    sharedSetsCount: z.number().int().min(0),
    sharedDirectRatingsCount: z.number().int().min(0),
    sharedRankedSetsCount: z.number().int().min(0),
    consensusPoolCount: z.number().int().min(0),
    consensusSufficientCount: z.number().int().min(0),
    meanDirectGap: z.number().nullable(),
    meanFittedGap: z.number().nullable(),
    memberAEvidence: z.object({
      directRatingsCount: z.number().int().min(0),
      activeComparisonsCount: z.number().int().min(0),
    }),
    memberBEvidence: z.object({
      directRatingsCount: z.number().int().min(0),
      activeComparisonsCount: z.number().int().min(0),
    }),
  }),
  rows: z.array(pairedSetRatingRowSchema),
  howCalculated: howCalculatedSchema,
});
export type OurTasteReport = z.infer<typeof ourTasteReportSchema>;

// ─── 5. Was it worth it? ────────────────────────────────────────────────────

export const worthItOutingRowSchema = z.object({
  outing: outingSummaryRefSchema,
  member: outingMemberRefSchema.nullable(),
  tier: outingTierSchema.nullable(),
  rating: z.number().nullable(),
  ticketCostCents: z.number().int().nullable(),
  ticketPriceSource: z.enum(["expense", "historical", "none"]),
  hasDualTicketPrice: z.boolean(),
  attendedSetCount: z.number().int().min(0),
  totalOutingSetCount: z.number().int().min(0),
  attendanceIncomplete: z.boolean(),
  costPerAttendedSetCents: z.number().int().nullable(),
});

export const worthItReportSchema = z.object({
  filters: z.object({
    tier: outingTierSchema.nullable(),
    festivalsOnly: z.boolean(),
    includeHistoricalTicketFallback: z.boolean(),
  }),
  summary: z.object({
    outingsCount: z.number().int().min(0),
    pricedAndRatedCount: z.number().int().min(0),
    missingPriceCount: z.number().int().min(0),
    missingRatingCount: z.number().int().min(0),
    incompleteAttendanceCount: z.number().int().min(0),
    historicalFallbackCount: z.number().int().min(0),
    medianTicketCostCents: z.number().int().nullable(),
    medianCostPerSetCents: z.number().int().nullable(),
    averageRating: z.number().nullable(),
  }),
  rows: z.array(worthItOutingRowSchema),
  howCalculated: howCalculatedSchema,
});
export type WorthItReport = z.infer<typeof worthItReportSchema>;

// ─── 6. Places we've been ───────────────────────────────────────────────────

export const placeRankingRowSchema = z.object({
  place: outingPlaceRefSchema,
  parentPlace: outingPlaceRefSchema.nullable(),
  visitCount: z.number().int().min(0),
  repeatVisitCount: z.number().int().min(0),
  setCount: z.number().int().min(0),
  stageOverrideSetCount: z.number().int().min(0),
  childVenueCount: z.number().int().min(0),
  firstVisitDate: plainDate.nullable(),
  lastVisitDate: plainDate.nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  coordinatesInherited: z.boolean(),
});

export const placeMapClusterSchema = z.object({
  clusterId: z.string(),
  label: z.string(),
  latitude: z.number(),
  longitude: z.number(),
  visitCount: z.number().int().min(0),
  setCount: z.number().int().min(0),
  places: z.array(
    z.object({
      place: outingPlaceRefSchema,
      visitCount: z.number().int().min(0),
      setCount: z.number().int().min(0),
      latitude: z.number(),
      longitude: z.number(),
      coordinatesInherited: z.boolean(),
    }),
  ),
});

export const cityRankingRowSchema = z.object({
  locality: z.string(),
  visitCount: z.number().int().min(0),
  venueCount: z.number().int().min(0),
  setCount: z.number().int().min(0),
});

export const placesReportSchema = z.object({
  summary: z.object({
    mappedPlacesCount: z.number().int().min(0),
    unmappedPlacesCount: z.number().int().min(0),
    clustersCount: z.number().int().min(0),
    citiesCount: z.number().int().min(0),
    totalVisits: z.number().int().min(0),
    repeatVenuesCount: z.number().int().min(0),
  }),
  clusters: z.array(placeMapClusterSchema),
  venues: z.array(placeRankingRowSchema),
  unmappedPlaces: z.array(placeRankingRowSchema),
  cities: z.array(cityRankingRowSchema),
  howCalculated: howCalculatedSchema,
});
export type PlacesReport = z.infer<typeof placesReportSchema>;

// ─── 7. Taste over time ─────────────────────────────────────────────────────

export const ratingDistributionBucketSchema = z.object({
  key: z.string(),
  label: z.string(),
  count: z.number().int().min(0),
  min: z.number().nullable(),
  p25: z.number().nullable(),
  median: z.number().nullable(),
  p75: z.number().nullable(),
  max: z.number().nullable(),
  mean: z.number().nullable(),
  retrospective: z.boolean(),
});

export const votingActivityBucketSchema = z.object({
  period: z.string(),
  comparisonsCount: z.number().int().min(0),
  decisiveCount: z.number().int().min(0),
  drawCount: z.number().int().min(0),
  skipCount: z.number().int().min(0),
  meanTargetAgeDays: z.number().nullable(),
});

export const tasteOverTimeReportSchema = z.object({
  byAttendanceYear: z.array(ratingDistributionBucketSchema),
  bySetType: z.array(ratingDistributionBucketSchema),
  byYearAndSetType: z.array(
    ratingDistributionBucketSchema.extend({
      year: z.string(),
      setType: outingSetTypeSchema,
    }),
  ),
  votingActivity: z.array(votingActivityBucketSchema),
  retrospectiveNotice: z.string(),
  howCalculated: howCalculatedSchema,
});
export type TasteOverTimeReport = z.infer<typeof tasteOverTimeReportSchema>;

// ─── 8. Entertainment spending ──────────────────────────────────────────────

export const entertainmentSpendingMonthSchema = z.object({
  month: z.string(),
  ticketsCents: z.number().int(),
  travelCents: z.number().int(),
  lodgingCents: z.number().int(),
  otherTripCents: z.number().int(),
  totalCents: z.number().int(),
});

export const entertainmentExpenseRowSchema = z.object({
  expenseId: expenseShortcode,
  name: z.string(),
  bucket: entertainmentSpendBucketSchema,
  costCents: z.number().int(),
  purchaseDate: plainDate.nullable(),
  outingDate: plainDate.nullable(),
  effectiveDate: plainDate.nullable(),
  linkSource: z.enum([
    "outing_only",
    "project_only",
    "both_outing_and_project",
  ]),
  outing: outingSummaryRefSchema.nullable(),
  project: z.object({ id: projectShortcode, name: z.string() }).nullable(),
  purchaseId: purchaseShortcode.nullable(),
  spendingCategory: z
    .object({ id: spendingCategoryShortcode, name: z.string() })
    .nullable(),
});

export const entertainmentSpendingReportSchema = z.object({
  dateBasis: spendingDateBasisSchema,
  dateBasisLabel: z.string(),
  summary: z.object({
    totalCents: z.number().int(),
    ticketsCents: z.number().int(),
    travelCents: z.number().int(),
    lodgingCents: z.number().int(),
    otherTripCents: z.number().int(),
    expenseCount: z.number().int().min(0),
    deduplicatedOverlapCount: z.number().int().min(0),
    undatedExcludedCount: z.number().int().min(0),
  }),
  monthly: z.array(entertainmentSpendingMonthSchema),
  rows: z.array(entertainmentExpenseRowSchema),
  howCalculated: howCalculatedSchema,
});
export type EntertainmentSpendingReport = z.infer<
  typeof entertainmentSpendingReportSchema
>;

// ─── 9. Collection overlap ──────────────────────────────────────────────────

export const collectionOverlapStatusSchema = z.enum([
  "both",
  "seen_only",
  "owned_only",
]);
export type CollectionOverlapStatus = z.infer<
  typeof collectionOverlapStatusSchema
>;

export const collectionOverlapProductRefSchema = z.object({
  id: productShortcode,
  name: z.string(),
  categoryName: z.string().nullable(),
  isCompilation: z.boolean(),
  linkedArtistCount: z.number().int().min(1),
  ownedQuantity: z.number(),
});

export const collectionOverlapArtistRowSchema = z.object({
  artist: outingArtistRefSchema,
  status: collectionOverlapStatusSchema,
  seenSetCount: z.number().int().min(0),
  directSeenSetCount: z.number().int().min(0),
  groupCreditSeenSetCount: z.number().int().min(0),
  ownedProductCount: z.number().int().min(0),
  products: z.array(collectionOverlapProductRefSchema),
});

export const collectionOverlapReportSchema = z.object({
  creditConvention: artistCreditConventionSchema,
  summary: z.object({
    bothCount: z.number().int().min(0),
    seenOnlyCount: z.number().int().min(0),
    ownedOnlyCount: z.number().int().min(0),
    overlapRate: z.number().nullable(),
    totalOwnedMediaProducts: z.number().int().min(0),
    compilationProductCount: z.number().int().min(0),
  }),
  rows: z.array(collectionOverlapArtistRowSchema),
  howCalculated: howCalculatedSchema,
});
export type CollectionOverlapReport = z.infer<
  typeof collectionOverlapReportSchema
>;

// ─── Combined PlotOutingsOutput ─────────────────────────────────────────────

export const plotOutingsOutputSchema = z.object({
  report: outingReportIdSchema,
  dateFrom: plainDate,
  dateTo: plainDate,
  member: outingMemberRefSchema.nullable(),
  members: z.array(outingMemberRefSchema),
  warnings: z.array(z.string()),
  yearInMusic: yearInMusicReportSchema.optional(),
  festivalRecap: festivalRecapReportSchema.optional(),
  artistHistory: artistHistoryReportSchema.optional(),
  ourTaste: ourTasteReportSchema.optional(),
  worthIt: worthItReportSchema.optional(),
  places: placesReportSchema.optional(),
  tasteOverTime: tasteOverTimeReportSchema.optional(),
  entertainmentSpending: entertainmentSpendingReportSchema.optional(),
  collectionOverlap: collectionOverlapReportSchema.optional(),
});
export type PlotOutingsOutput = z.infer<typeof plotOutingsOutputSchema>;
