import {
  findSourceTransactionRecordDriftInput,
  findSourceTransactionRecordDriftOut,
  recordSourceTransactionRecordsInput,
  recordSourceTransactionRecordsOut,
  sourceTransactionRecordSummaryInput,
  sourceTransactionRecordSummaryOut,
} from "@cubby/schemas/source-transaction-record";
import {
  statementDecisionInput,
  statementDecisionOut,
  statementHistoryInput,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

export const sourceTransactionRecordContract = defineContract(
  "sourceTransactionRecord",
  {
    apply: mutation({
      description:
        "Apply, attach, book or void the current statement observation by recording decisions. Evidence is retained; ambiguous identity and missing order details remain visible in machinery. Attach names a reviewed live transaction; fields explicitly select the movement, posting date or status to copy. Reconcile an existing split before changing its movement. A Member session can instead submit history with accountId (Financial Account shortcode) or accounts set to all and optional inclusive from/to statement dates. It accepts current retained observations for first booking. Counts cover the scanned pages. A routine Pass accepts remaining pages. Submit history.continuation to read cumulative counts until continuation is null. Set history.preview to true to inspect per-account counts for would-be acceptances, proven copies, duplicate holds and new bookings without writing. selectionCollisions counts heads with an equal absolute amount on the same account within three days across the selection and heads already accepted on that account; otherSourceWithin3Days and otherSourceBeyond3Days flag cross-source neighbors within three days and four to seven days away, including booked transactions owned by a different source for the four-to-seven-day count. Each affected head counts once in each applicable category. For additional preview pages repeat the same selector with previewAfter set to preview.nextAfter. One routine Pass per selection paces booking and funds classification, merchant identity, merchant support and loan escrow from the household plan and paid budgets.",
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
      description:
        "Record normalized financial evidence from an MCP source or client-parsed export; never submit file contents or paths. At most 500 observations per call. Resume a collection with identical source, fingerprint, observedAt, declared count and coverage. Scoped provider IDs identify revisions; retain providerAccountId, providerTransactionId, original descriptions and providerData. For ID-less exports preserve physical rowPosition. providerAmount is charges-negative; Cubby derives its outflow-positive amount. Zero records are retained without spending. Unknown providerStatus remains null; pending/unknown status does not prevent otherwise supported booking. Complete only an exhaustively enumerated account/window whose retained count equals its declaration. A visible-only query cannot prove withdrawal; confirmedWithdrawals additionally requires complete all-visibility coverage and source rechecking. Evidence and kernel discovery commit atomically. Reconciliation derives bank events and statement spending; ambiguous identity, held baselines and missing order details remain visible as machinery gaps or drift. Historical observations and settlement references are retained.",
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
    /** Advisory overlap candidates; equal fields do not establish charge identity. */
    drift: query({
      description:
        "Find possible source-evidence overlap for review, not proven duplicate transactions. kind descriptorFirmUp groups live, unsuperseded observations sharing source, accountDescriptor, statementDate and providerAmount when distinct charge keys exist; kind pendingPosted pairs a pending observation with posted observations of the same account and merchant dated up to 7 days later whose amount differs by at most the larger of 25% or $20. These fields can also describe genuine identical purchases; neither equality nor creation order establishes predecessor/successor identity. By default a firm-up group must contain a pair, and a pending/posted pair must itself be a pair, with no shared collection membership; includeSameBatch also admits groups whose pairs share collections. Historical membership can mix legacy and positioned evidence, so this filter does not prove occurrence identity or completeness. Read retained observations, collection memberships, provider identities/revisions and accepted settlement references before deciding. Preserve genuine occurrences and member decisions; use only a supported guarded reconciliation command after explicit source proof. This read performs no repair, creates no financial records and does not authorize bulk supersession. Truncated results are incomplete.",
      input: findSourceTransactionRecordDriftInput,
      output: findSourceTransactionRecordDriftOut,
    }),
  },
  { exposure: "capability", mcpToolGroup: "finance", readPolicy: "strong" },
);
