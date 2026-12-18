import {
  rankingComparisonOut,
  rankingConsensusInput,
  rankingConsensusOut,
  rankingLeaderboardInput,
  rankingLeaderboardOut,
  rankingNextMatchInput,
  rankingNextMatchOut,
  rankingRecordComparisonInput,
  rankingUndoComparisonInput,
} from "@cubby/schemas/ranking";

import { defineContract, mutation, query } from "~/contracts/define";

/**
 * A ranking reads votes, the targets they name (OutingSets, Recipes), the
 * attendance and meal intake that decide eligibility, and the member it is
 * for, so any of those changing refreshes it.
 */
const rankingReadTags = [
  ["ranking"],
  ["outing"],
  ["recipe"],
  ["meal"],
  ["ledgerParty"],
] as const;

export const rankingContract = defineContract(
  "ranking",
  {
    nextMatch: query({
      input: rankingNextMatchInput,
      output: rankingNextMatchOut,
      description:
        "Pick the next pair for a member to compare in a ranking scope (`outing_sets:shows` uses OutingSet UUIDs; `recipes` uses Recipe shortcodes). Prefers under-compared targets paired with near-equals and falls back to a recheck of an earlier judgement once every pair has been judged. Defaults to the signed-in member; `recipes` defaults to the member's tried pool (logged or elapsed planned portions).",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    leaderboard: query({
      input: rankingLeaderboardInput,
      output: rankingLeaderboardOut,
      description:
        "Read a member's fitted Bradley-Terry leaderboard for a ranking scope with rank, strength, standard error, head-to-head record, latest-session movement, coverage stats and recent comparisons. Shows also carry concert star calibration and an optional recency adjustment; recipes are ordinal only.",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    consensus: query({
      input: rankingConsensusInput,
      output: rankingConsensusOut,
      description:
        "Read the equal-weight household consensus ranking for a scope across every member with at least one judgement, restricted to targets all participants can rank, with per-member comparison coverage and a sufficiency flag.",
      cache: { tags: rankingReadTags, profile: "live-status" },
    }),
    recordComparison: mutation({
      input: rankingRecordComparisonInput,
      output: rankingComparisonOut,
      invalidates: ["ranking"],
      description:
        "Record one pairwise judgement (`a`, `b`, `draw`, or `skip`) between two live targets in a ranking scope. Idempotent per member and `idempotencyKey`: a retry returns the original comparison.",
    }),
    undoComparison: mutation({
      input: rankingUndoComparisonInput,
      output: rankingComparisonOut,
      invalidates: ["ranking"],
      description:
        "Void one of a member's ranking comparisons: the named `comparisonId`, or else the member's latest active comparison (in `scope` when given). Voided comparisons stop counting toward every fit.",
    }),
  },
  {
    exposure: "capability",
    readPolicy: "strong",
    mcpToolGroup: "ranking",
  },
);
