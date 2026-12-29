import {
  productExperienceOut,
  rankingComparisonOut,
  rankingConsensusInput,
  rankingConsensusOut,
  rankingExperienceChangeOut,
  rankingExperiencesInput,
  rankingExperiencesOut,
  rankingLeaderboardInput,
  rankingLeaderboardOut,
  rankingLogExperienceInput,
  rankingMoveExperiencesInput,
  rankingNextMatchInput,
  rankingNextMatchOut,
  rankingRecordComparisonInput,
  rankingScopesInput,
  rankingScopesOut,
  rankingUndoComparisonInput,
  rankingUpdateExperienceInput,
} from "@cubby/schemas/ranking";

import { defineContract, mutation, query } from "~/contracts/define";

/**
 * A ranking reads votes, the targets they name (OutingSets, Recipes, Products
 * and their category), the attendance, meal intake and experiences that decide
 * eligibility, and the member it is for, so any of those changing refreshes it.
 */
const rankingReadTags = [
  ["ranking"],
  ["outing"],
  ["recipe"],
  ["meal"],
  ["product"],
  ["productCategory"],
  ["place"],
  ["ledgerParty"],
] as const;

export const rankingContract = defineContract(
  "ranking",
  {
    nextMatch: query({
      native: { method: "rankingNextMatch" },
      input: rankingNextMatchInput,
      output: rankingNextMatchOut,
      description:
        "Pick the next pair for a member to compare in a ranking scope (`outing_sets:shows` uses OutingSet UUIDs; `recipes` uses Recipe shortcodes; `products` uses Product shortcodes within one `categoryId`). Prefers under-compared targets paired with near-equals and falls back to a recheck of an earlier judgement once every pair has been judged. Defaults to the signed-in member; `recipes` defaults to the member's tried pool (logged or elapsed planned portions), and `products` holds what the member has tried. Product matches never reveal scores or ranks; read ranking.experiences for the member's notes.",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    leaderboard: query({
      native: { method: "rankingLeaderboard" },
      input: rankingLeaderboardInput,
      output: rankingLeaderboardOut,
      description:
        "Read a member's fitted Bradley-Terry leaderboard for a ranking scope with rank, strength, standard error, head-to-head record, latest-session movement, coverage stats and recent comparisons. Shows also carry concert star calibration and an optional recency adjustment; recipes and products are ordinal only.",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    consensus: query({
      native: { method: "rankingConsensus" },
      input: rankingConsensusInput,
      output: rankingConsensusOut,
      description:
        "Read the equal-weight household consensus ranking for a scope across every member with at least one judgement, restricted to targets all participants can rank, with per-member comparison coverage and a sufficiency flag.",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    recordComparison: mutation({
      native: { method: "rankingRecordComparison" },
      input: rankingRecordComparisonInput,
      output: rankingComparisonOut,
      invalidates: ["ranking"],
      description:
        "Record one pairwise judgement (`a`, `b`, `draw`, or `skip`) between two live targets in a ranking scope. Idempotent per member and `idempotencyKey`: a retry returns the original comparison. `products` accepts only the signed-in member's own vote.",
    }),
    undoComparison: mutation({
      native: { method: "rankingUndoComparison" },
      input: rankingUndoComparisonInput,
      output: rankingComparisonOut,
      invalidates: ["ranking"],
      description:
        "Void one of a member's ranking comparisons: the named `comparisonId`, or else the member's latest active comparison (in `scope` when given). Voided comparisons stop counting toward every fit. Only the voter can void a `products` comparison.",
    }),
    scopes: query({
      native: { method: "rankingScopes" },
      input: rankingScopesInput,
      output: rankingScopesOut,
      description:
        "List the product categories members rate, each with its attributes, wording and shared-rank rule. Pass categoryId to resolve one category that has no experiences yet. A category's `ratingProfile` picks the setup; without one every Product has its own rank.",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    experiences: query({
      native: { method: "rankingExperiences" },
      input: rankingExperiencesInput,
      output: rankingExperiencesOut,
      description:
        "List occasions when members tried a Product, newest first, with date, place, photo and each member's score and note. Filter by category, Product or one experience.",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    logExperience: mutation({
      native: { method: "rankingLogExperience" },
      input: rankingLogExperienceInput,
      output: rankingExperienceChangeOut,
      invalidates: ["ranking", "product"],
      description:
        "Record one occasion when members tried a Product, with optional date, place, photo, scores and notes. Name the Product or give its facts: a clear match is reused, `choose` saves nothing and returns candidates, and a new Product is created otherwise. Give only facts someone stated or that are printed on the item. Never changes stock or purchases. Idempotent by `idempotencyKey`.",
    }),
    updateExperience: mutation({
      native: { method: "rankingUpdateExperience" },
      input: rankingUpdateExperienceInput,
      output: productExperienceOut,
      invalidates: ["ranking"],
      description:
        "Edit one experience's date, place or photo, add or update members' scores and notes, or remove and restore members or the whole experience. Omitted values stay; null clears.",
    }),
    moveExperiences: mutation({
      native: { method: "rankingMoveExperiences" },
      input: rankingMoveExperiencesInput,
      output: rankingExperienceChangeOut,
      invalidates: ["ranking", "product"],
      description:
        "Move some experiences to the Product they really were, for example when one of several turns out to be another year. Comparisons follow; ones that no longer point at a single Product stay in history and stop counting. Swap the two Products to undo. To correct every experience, update the Product's `attributes` instead.",
    }),
  },
  {
    exposure: "capability",
    readPolicy: "strong",
    mcpToolGroup: "ranking",
  },
);
