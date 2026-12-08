import { shortcodeSchema } from "@cubby/shared";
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

export const STATEMENT_HISTORY_PASS = "statement.classify-history";
const historyDates = {
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  preview: z.boolean().optional(),
  previewAfter: shortcodeSchema("sourceTransactionRecord").optional(),
};
export const statementHistorySelector = z
  .union([
    z.strictObject({ accountId: financialAccountShortcode, ...historyDates }),
    z.strictObject({ accounts: z.literal("all"), ...historyDates }),
  ])
  .refine(
    ({ from, to }) => !from || !to || from <= to,
    "The start date must precede the end date.",
  )
  .refine(
    (s) => !s.previewAfter || s.preview,
    "A preview cursor requires preview mode.",
  );
export const statementHistoryInput = z.strictObject({
  history: z.union([
    statementHistorySelector,
    z.strictObject({ continuation: z.uuid() }),
  ]),
});
export const statementHistoryOut = z.object({
  accepted: z.number().int(),
  alreadyBooked: z.number().int(),
  skipped: z.record(z.string(), z.number().int()),
  continuation: z.string().nullable(),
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
