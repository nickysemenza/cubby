import { shortcodeSchema } from "@cubby/schemas/values/shortcode";
import { z } from "zod";
import {
  financialAccountShortcode,
  financialTransactionShortcode,
} from "./identifiers";
import { financialTransactionKind } from "./financial-transaction-fields";
import { financialSpendingRequest } from "./financial-booking";

// These values address transaction columns rather than a separate enum vocabulary.
const transactionFields = ["amount", "postedDate", "status"] as const;

export const statementDecisionInput = z.strictObject({
  observationId: shortcodeSchema("sourceTransactionRecord"),
  accountId: financialAccountShortcode.optional(),
  application: z.strictObject({
    transactionId: financialTransactionShortcode.optional(),
    fields: z.array(z.enum(transactionFields)).default([]),
    kindOverride: financialTransactionKind.optional(),
    rejectedCandidateIds: z.array(financialTransactionShortcode).default([]),
    booking: financialSpendingRequest
      .omit({ transactionId: true, source: true, advice: true })
      .optional(),
    action: z.enum(["create", "attach", "supersede", "void", "book", "reject"]),
  }),
});
export type StatementDecisionInput = z.infer<typeof statementDecisionInput>;
export const statementDecisionOut = z.object({
  status: z.enum(["applied", "waiting", "rejected"]),
  transactionId: financialTransactionShortcode.nullable(),
  gaps: z.array(z.string()),
});
export type StatementDecisionOut = z.infer<typeof statementDecisionOut>;

/** Default candidate heads per statement history page (preview and non-AI drain). */
export const STATEMENT_HISTORY_PAGE_SIZE = 100;
/** Candidate heads per synchronous AI-triaged history apply page. */
export const STATEMENT_HISTORY_APPLY_PAGE_SIZE = 25;
/**
 * Heads per AI-assisted drain page: one parallel wave of the page's questions
 * plus the apply finish well inside a Worker invocation.
 */
export const STATEMENT_HISTORY_AI_DRAIN_PAGE_SIZE = 25;
/** Per-run AI spend ceiling for a historical drain: $2.00 of cached fast-tier calls. */
export const DEFAULT_TRIAGE_MAX_COST_MICROS = 2_000_000;

const orderedDates = ({ from, to }: { from?: string; to?: string }) =>
  !from || !to || from <= to;

const historyDates = {
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  preview: z.boolean().optional(),
  after: shortcodeSchema("sourceTransactionRecord").optional(),
};
export const statementHistorySelector = z
  .union([
    z.strictObject({ accountId: financialAccountShortcode, ...historyDates }),
    z.strictObject({ accounts: z.literal("all"), ...historyDates }),
  ])
  .refine(orderedDates, "The start date must precede the end date.");
export const statementHistoryInput = z.strictObject({
  history: statementHistorySelector,
});
export const statementHistoryOut = z.object({
  accepted: z.number().int(),
  /** Of `accepted`, heads attached to an existing transaction. */
  attached: z.number().int().optional(),
  alreadyBooked: z.number().int(),
  skipped: z.record(z.string(), z.number().int()),
  nextAfter: shortcodeSchema("sourceTransactionRecord").nullable(),
  preview: z
    .object({
      accounts: z.record(
        z.string(),
        z.object({
          wouldAccept: z.int(),
          provenCopies: z.int(),
          duplicateHolds: z.int(),
          selectionCollisions: z.int(),
          otherSourceWithin3Days: z.int(),
          otherSourceBeyond3Days: z.int(),
          newBookings: z.int(),
          waitingForEvidence: z.int(),
        }),
      ),
      nextAfter: shortcodeSchema("sourceTransactionRecord").nullable(),
    })
    .optional(),
});

const drainScope = {
  accountId: financialAccountShortcode.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  /** USD micros the drain may spend on AI triage; at most $20. */
  maxCostMicros: z.number().int().nonnegative().max(20_000_000).optional(),
};
export const previewDrainInput = z
  .strictObject(drainScope)
  .refine(orderedDates, "The start date must precede the end date.");
export const previewDrainOut = z.object({
  totalOpenHeads: z.number().int(),
  uniqueKeys: z.number().int(),
  cachedCount: z.number().int(),
  uncachedCount: z.number().int(),
  estimatedCostMicros: z.number().int(),
  maxCostMicros: z.number().int(),
  exceedsBudget: z.boolean(),
});
export const drainStatementHistoryInput = z
  .strictObject({
    ...drainScope,
    /** Ask the AI triage funnel about rows rules cannot settle; off by default. */
    ai: z.boolean().default(false),
  })
  .refine(orderedDates, "The start date must precede the end date.");
export type DrainStatementHistoryInput = z.infer<
  typeof drainStatementHistoryInput
>;
export const drainStatementHistoryOut = z.object({
  runId: shortcodeSchema("run"),
  /** False when an already running drain was returned instead of a new one. */
  started: z.boolean(),
  queued: z.boolean(),
});
