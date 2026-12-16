import {
  clearCoachingDayReviewInputSchema,
  clearCoachingDayReviewOutSchema,
  coachingCheckInOutSchema,
  coachingCheckInPreviewOutSchema,
  coachingHistoryBatchReceiptOutSchema,
  coachingOverviewOutSchema,
  decideCoachingCheckInInputSchema,
  deleteCoachingHistoryBatchInputSchema,
  getCoachingOverviewInputSchema,
  getCoachingProgramInputSchema,
  getCoachingProgramOutSchema,
  listCoachingCheckInsInputSchema,
  listCoachingCheckInsOutSchema,
  listCoachingDayReviewsInputSchema,
  listCoachingDayReviewsOutSchema,
  previewCoachingCheckInInputSchema,
  readCoachingHistoryInputSchema,
  readCoachingHistoryOutSchema,
  readCoachingSummaryInputSchema,
  readCoachingSummaryOutSchema,
  recomputeCoachingInputSchema,
  recomputeCoachingOutSchema,
  saveCoachingDayReviewInputSchema,
  saveCoachingDayReviewOutSchema,
  saveCoachingProgramInputSchema,
  saveCoachingProgramOutSchema,
  upsertCoachingHistoryBatchInputSchema,
} from "@cubby/schemas/coaching";

import { defineContract, mutation, query } from "~/contracts/define";

// Coaching reads Diary nutrition, so catalog edits that change it refetch too.
const COACHING_QUERY_CACHE = {
  tags: [["meal"], ["product"], ["ingredient"], ["recipe"], ["ledgerParty"]],
  profile: "live-status",
} as const;

const COACHING_INVALIDATES = ["meal"] as const;

/**
 * Adaptive nutrition coaching, per-member goals, day completeness reviews,
 * weekly check-in proposals/decisions, and gated historical nutrition MCP
 * batch operations.
 *
 * All queries run with `readPolicy: "strong"` on the authoritative database.
 * UI operations stay `exposure: "view"` (web + native Swift typed methods) and
 * `piRisk: "never"`. MCP capabilities are strictly limited to authorized
 * read-only coaching/history queries and owner-only historical batch replay.
 */
export const coachingContract = defineContract(
  "coaching",
  {
    getOverview: query({
      native: {
        method: "coachingOverview",
        doc: "Load a member's strong-read coaching overview, trend series, active targets, uncertain days, and pending check-in.",
      },
      piRisk: "never",
      input: getCoachingOverviewInputSchema,
      output: coachingOverviewOutSchema,
      cache: COACHING_QUERY_CACHE,
    }),
    getProgram: query({
      native: {
        method: "coachingProgram",
        doc: "Load a member's active coaching program and optional version history.",
      },
      piRisk: "never",
      input: getCoachingProgramInputSchema,
      output: getCoachingProgramOutSchema,
      cache: COACHING_QUERY_CACHE,
    }),
    saveProgram: mutation({
      native: {
        method: "saveCoachingProgram",
        doc: "Create or update the signed-in owner's coaching goal, macro targets, weekday/weekend distribution, and cutover date.",
      },
      note: "Owner-only coaching goal and macro distribution settings; never writable by agents",
      piRisk: "never",
      input: saveCoachingProgramInputSchema,
      output: saveCoachingProgramOutSchema,
      invalidates: COACHING_INVALIDATES,
    }),
    listDayReviews: query({
      native: {
        method: "coachingDayReviews",
        doc: "List inferred day completeness and owner review overrides across a date range.",
      },
      piRisk: "never",
      input: listCoachingDayReviewsInputSchema,
      output: listCoachingDayReviewsOutSchema,
      cache: COACHING_QUERY_CACHE,
    }),
    saveDayReview: mutation({
      native: {
        method: "saveCoachingDayReview",
        doc: "Record the signed-in owner's day completeness status (complete, partial, fasting, or untracked) and recompute causal history.",
      },
      note: "Owner-only day completeness classification; never writable by agents",
      piRisk: "never",
      input: saveCoachingDayReviewInputSchema,
      output: saveCoachingDayReviewOutSchema,
      invalidates: COACHING_INVALIDATES,
    }),
    clearDayReview: mutation({
      native: {
        method: "clearCoachingDayReview",
        doc: "Remove an explicit day completeness override and return the day to inferred completeness.",
      },
      note: "Owner-only revert of a day completeness override; never writable by agents",
      piRisk: "never",
      input: clearCoachingDayReviewInputSchema,
      output: clearCoachingDayReviewOutSchema,
      invalidates: COACHING_INVALIDATES,
    }),
    previewCheckIn: query({
      native: {
        method: "previewCoachingCheckIn",
        doc: "Preview an explained weekly check-in proposal and uncertain days up to the requested check-in date without lookahead.",
      },
      piRisk: "never",
      input: previewCoachingCheckInInputSchema,
      output: coachingCheckInPreviewOutSchema,
      cache: COACHING_QUERY_CACHE,
    }),
    decideCheckIn: mutation({
      native: {
        method: "decideCoachingCheckIn",
        doc: "Accept, edit, or skip a weekly check-in proposal as the member who owns the coaching profile.",
      },
      note: "Owner-only weekly check-in target decision; never writable by agents",
      piRisk: "never",
      input: decideCoachingCheckInInputSchema,
      output: coachingCheckInOutSchema,
      invalidates: COACHING_INVALIDATES,
    }),
    listCheckIns: query({
      native: {
        method: "coachingCheckIns",
        doc: "List persisted weekly coaching check-in proposals and decisions for a member.",
      },
      piRisk: "never",
      input: listCoachingCheckInsInputSchema,
      output: listCoachingCheckInsOutSchema,
      cache: COACHING_QUERY_CACHE,
    }),
    recompute: mutation({
      native: {
        method: "recomputeCoaching",
        doc: "Deterministically rebuild cached causal coaching trend and expenditure rows without altering accepted check-in targets.",
      },
      note: "Owner-only manual recompute of cached coaching projections; never writable by agents",
      piRisk: "never",
      input: recomputeCoachingInputSchema,
      output: recomputeCoachingOutSchema,
      invalidates: COACHING_INVALIDATES,
    }),

    // Gated MCP capabilities: strictly require owner-granted health access (`read` or `history`).
    readSummary: query({
      exposure: "capability",
      piRisk: "never",
      description:
        "Authorized read-only coaching summary for one member: active program, accepted targets, causal trend weight and adaptive expenditure with uncertainty and hold status, separate imported benchmarks, and recent check-ins. Requires an owner-granted health read authorization for the calling client.",
      input: readCoachingSummaryInputSchema,
      output: readCoachingSummaryOutSchema,
      cache: COACHING_QUERY_CACHE,
    }),
    readHistory: query({
      exposure: "capability",
      piRisk: "never",
      description:
        "Authorized read-only listing of historical nutrition intake, food entries, body measurements, target snapshots, and imported trend or expenditure benchmarks for one member, keyed by natural (recordKind, source, externalKey) provenance. Requires an owner-granted health read authorization.",
      input: readCoachingHistoryInputSchema,
      output: readCoachingHistoryOutSchema,
      cache: COACHING_QUERY_CACHE,
    }),
    upsertHistoryBatch: mutation({
      exposure: "capability",
      piRisk: "never",
      description:
        "Authorized owner-only idempotent batch upsert for historical daily intake, granular food entries, body measurements, target snapshots, and imported trend/expenditure benchmarks. Supports dryRun previews, exact batchKey replay, in-place corrections by (recordKind, source, externalKey), tombstone protection against stale resends, exclusion of Health dietary mirrors, and deterministic recomputation without modifying accepted check-in targets. Returns opaque counts only.",
      input: upsertCoachingHistoryBatchInputSchema,
      output: coachingHistoryBatchReceiptOutSchema,
      invalidates: COACHING_INVALIDATES,
    }),
    deleteHistoryBatch: mutation({
      exposure: "capability",
      piRisk: "never",
      destructive: true,
      description:
        "Authorized owner-only idempotent batch tombstone deletion for historical coaching records by explicit (recordKind, externalKey) list or (source, date range). Preserves deletion identities so stale resends cannot resurrect deleted rows, and recomputes affected coaching days without changing accepted targets. Supports dryRun previews and returns opaque counts only.",
      input: deleteCoachingHistoryBatchInputSchema,
      output: coachingHistoryBatchReceiptOutSchema,
      invalidates: COACHING_INVALIDATES,
    }),
  },
  {
    exposure: "view",
    readPolicy: "strong",
    mcpToolGroup: "coaching",
  },
);
