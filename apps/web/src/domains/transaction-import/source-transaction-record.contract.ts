import {
  PENDING_POSTED_DRIFT_DAYS,
  PENDING_POSTED_DRIFT_DOLLARS,
  PENDING_POSTED_DRIFT_RATIO,
  STATEMENT_ROW_RECORD_MAX_ROWS,
  findSourceTransactionRecordDriftInput,
  findSourceTransactionRecordDriftOut,
  recordSourceTransactionRecordsInput,
  recordSourceTransactionRecordsOut,
  sourceTransactionRecordSummaryInput,
  sourceTransactionRecordSummaryOut,
} from "@cubby/schemas/source-transaction-record";
import {
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  STATEMENT_HISTORY_AI_DRAIN_PAGE_SIZE,
  STATEMENT_HISTORY_APPLY_PAGE_SIZE,
  STATEMENT_HISTORY_PAGE_SIZE,
  drainStatementHistoryInput,
  drainStatementHistoryOut,
  previewDrainInput,
  previewDrainOut,
  statementDecisionInput,
  statementDecisionOut,
  statementHistoryInput,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

/**
 * A drain request: its scope, AI switch and budget, plus whether every row books at its best hypothesis instead of holding.
 */
const drainHistoryInput = drainStatementHistoryInput.safeExtend({
  /** Book rows no tier settles at proofTier "assumed" instead of holding them. */
  bookAlways: z.boolean().default(true),
});

export const sourceTransactionRecordContract = defineContract(
  "sourceTransactionRecord",
  {
    apply: mutation({
      description: `Apply, attach, book or void the current statement observation by recording decisions. Evidence is retained; ambiguous identity and missing order details remain visible in machinery. Attach names a reviewed live transaction; fields explicitly select the movement, posting date or status to copy. Reconcile an existing split before changing its movement. A Member session can instead submit history with accountId (Financial Account shortcode) or accounts set to all and optional inclusive from/to statement dates. Each call handles one page of up to ${STATEMENT_HISTORY_APPLY_PAGE_SIZE} candidate heads (${STATEMENT_HISTORY_PAGE_SIZE} with history.preview) in occurrence order and returns nextAfter; repeat the same selector with history.after set to nextAfter, summing counts, until nextAfter is null. Apply scans open, ready, unbooked occurrences to book current retained observations for first booking, and also promotes open, ready booked occurrences whose current posted observation matches the accepted transaction's signed amount from expected, observed, or pending to posted; heads the reconciler holds for review, duplicates, amount mismatches, or evidence are counted in skipped by reason and stay unaccepted. Set history.preview to true to inspect per-account counts for would-be acceptances, proven copies, duplicate holds and new bookings without writing; preview also counts already-booked and held occurrences. selectionCollisions counts heads with an equal absolute amount on the same account within three days of another retained occurrence, including occurrences already accepted on that account and occurrences outside the selected dates; otherSourceWithin3Days and otherSourceBeyond3Days flag the same neighbors from a different source within three days and four to seven days away. Each affected head counts once in each applicable category. One routine Pass per selection paces booking and funds classification, merchant identity, merchant support and loan escrow from the household plan and paid budgets.`,
      input: z.union([statementDecisionInput, statementHistoryInput]),
      output: z.union([statementDecisionOut, statementHistoryOut]),
      invalidates: [
        "sourceTransactionRecord",
        "financialTransaction",
        "purchase",
        "expense",
      ],
    }),
    record: mutation({
      description: `Record normalized financial evidence from an MCP source or client-parsed export; never submit file contents or paths. At most ${STATEMENT_ROW_RECORD_MAX_ROWS} observations per call. Resume a collection with identical source, fingerprint, observedAt, declared count and coverage. Scoped provider IDs identify revisions; retain providerAccountId, providerTransactionId, original descriptions and providerData. For ID-less exports preserve physical rowPosition. providerAmount is charges-negative; Cubby derives its outflow-positive amount. Zero records are retained without spending. An ID-backed Monarch row takes its description from providerData original_description/originalStatement first, falling back to providerData.transaction.cleansed_description only when original is absent and rawDescription is non-empty and not an authorization hold, when that payload names the same transaction and account. conflicts lists every touched event whose stored review state holds it, new or existing, including on unchanged replays; a dryRun reports the same conflicts with null IDs for records it would create. Always pass observedAt, the actual collection time: without it, on a new collection or a resumed one, rows can create events and repeat stored evidence but never refresh, settle, reorder, reappear or withdraw an existing event, and changed facts open review. A later rewording replaces the current observation only on a resolved non-loan account and when it cannot change how the charge books; otherwise it opens review. Unknown providerStatus remains null; pending/unknown status does not prevent otherwise supported booking. Complete only an exhaustively enumerated account/window whose retained count equals its declaration. A visible-only query cannot prove withdrawal; confirmedWithdrawals additionally requires complete all-visibility coverage and source rechecking. Evidence and kernel discovery commit atomically. Reconciliation derives bank events and statement spending; ambiguous identity, held baselines and missing order details remain visible as machinery gaps or drift. Historical observations and settlement references are retained.`,
      input: recordSourceTransactionRecordsInput,
      output: recordSourceTransactionRecordsOut,
      invalidates: ["sourceTransactionRecord"],
    }),
    summary: query({
      description:
        "Count and total source transaction records by match state for a filter — total, matched, unmatched, ignored, superseded, the dollar amount in total and per match state, and unmatchedCharges (distinct charges behind the unmatched observations). Size the remaining drift before working it, or confirm a bulk disposition landed.",
      input: sourceTransactionRecordSummaryInput,
      output: sourceTransactionRecordSummaryOut,
    }),
    previewDrain: query({
      description: `Dry-run price of draining open statement history through AI triage, before any paid call. Counts open, ready, unbooked statement heads (optionally one accountId Financial Account shortcode and inclusive from/to statement dates), the distinct classifier questions they collapse to, how many already have a stored answer, and the estimated spend in USD micros for the rest against maxCostMicros (default $${DEFAULT_TRIAGE_MAX_COST_MICROS / 1_000_000}). Places no model call and writes nothing.`,
      input: previewDrainInput,
      output: previewDrainOut,
    }),
    drainHistory: mutation({
      description: `Start a background drain of open statement history in a Member session: pages of ${STATEMENT_HISTORY_PAGE_SIZE} heads (${STATEMENT_HISTORY_AI_DRAIN_PAGE_SIZE} with ai) are accepted in order under the money lock; identical charges pair deterministically across sources, and with ai true the fast-tier cached triage funnel classifies held rows on one budget capped at maxCostMicros (default $${DEFAULT_TRIAGE_MAX_COST_MICROS / 1_000_000}). With bookAlways (default true) every row still unsettled books at proof tier assumed with its safest kind, raising one alert for a large assumed charge or a quiet missing fact for a material one; once the budget is spent, remaining pages keep booking without AI instead of stopping. Returns the Run shortcode; the Run's progress holds accepted, attached, ignored and held counts, bookings by proof tier, alerts and missing facts opened, AI spend, the live Expense ledger delta and the next cursor. A drain already running is returned instead of starting another. The drain stops for review when a page would change any pre-existing member-pinned or proven Expense, which it rolls back; the last page closes stale statement cards and settles legacy duplicate cards. Preview the AI cost with previewDrain first.`,
      input: drainHistoryInput,
      output: drainStatementHistoryOut,
      invalidates: ["runOnly", "sourceTransactionRecord"],
    }),
    /** Advisory overlap candidates; equal fields do not establish charge identity. */
    drift: query({
      description: `Find possible source-evidence overlap for review, not proven duplicate transactions. kind descriptorFirmUp groups live, unsuperseded observations sharing source, accountDescriptor, statementDate and providerAmount when distinct charge keys exist; kind pendingPosted pairs a pending observation with posted observations of the same account and merchant dated up to ${PENDING_POSTED_DRIFT_DAYS} days later whose amount differs by at most the larger of ${Math.round(PENDING_POSTED_DRIFT_RATIO * 100)}% or $${PENDING_POSTED_DRIFT_DOLLARS}. These fields can also describe genuine identical purchases; neither equality nor creation order establishes predecessor/successor identity. By default a firm-up group must contain a pair, and a pending/posted pair must itself be a pair, with no shared collection membership; includeSameBatch also admits groups whose pairs share collections. Historical membership can mix legacy and positioned evidence, so this filter does not prove occurrence identity or completeness. Read retained observations, collection memberships, provider identities/revisions and accepted settlement references before deciding. Preserve genuine occurrences and member decisions; use only a supported guarded reconciliation command after explicit source proof. This read performs no repair, creates no financial records and does not authorize bulk supersession. Truncated results are incomplete.`,
      input: findSourceTransactionRecordDriftInput,
      output: findSourceTransactionRecordDriftOut,
    }),
  },
  { exposure: "capability", mcpToolGroup: "finance" },
);
