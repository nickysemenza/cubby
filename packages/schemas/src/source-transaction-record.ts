import { z } from "zod";
import { dateTime } from "./codec";
import { externalIdSource } from "./external-id";
import { money, settledMoney } from "./money";
import {
  financialAccountShortcode,
  financialTransactionShortcode,
  runShortcode,
  transactionImportShortcode,
} from "./identifiers";
import { shortcodeSchema } from "./identifier-fields";
import { sourceOccurrenceReviewState } from "./source-occurrence-fields";
import { numericRangeFields, plainDate } from "./base-entity";

/**
 * The provider-statement ledger: what the card statements said, stored verbatim
 * so "which statement rows have no Cubby counterpart?" is a query rather than a
 * pipeline rebuilt from scratch each session.
 *
 * These are evidence, not decisions. Nothing here resolves an account, links a
 * Purchase, creates a transaction, or declares two rows the same charge — an
 * agent makes every one of those judgments, and only the judgment fields are
 * writable after ingest.
 */

export * from "./source-transaction-record-fields";
import {
  statementDateKind,
  sourceTransactionRecordDisposition,
  sourceTransactionRecordDispositionReason,
  sourceTransactionRecordProviderStatus,
  sourceTransactionRecordMatchState,
} from "./source-transaction-record-fields";

export { sourceTransactionRecordFiltersSchema as sourceTransactionRecordFilters } from "@cubby/schemas/entities/sourceTransactionRecord";

const sourceTransactionRecordLegacyFilters = z.object({
  source: z.string().optional(),
  importFingerprint: z.string().optional(),
  accountId: financialAccountShortcode.optional(),
  matchState: sourceTransactionRecordMatchState.optional(),
  disposition: sourceTransactionRecordDisposition.optional(),
  dispositionReason: sourceTransactionRecordDispositionReason.optional(),
  /**
   * The provider's own category, verbatim. The provider already classified
   * every row, so a bulk pass over "every Restaurants row" is one filtered
   * write rather than thousands of ids.
   */
  sourceCategory: z.string().optional(),
  // Plain days, not relative tokens: these filters also select the rows a
  // source_transaction_records mutation writes, and mutations resolve no filter tokens.
  dateFrom: plainDate.optional(),
  dateTo: plainDate.optional(),
  ...numericRangeFields("amount", { coerce: false }),
  search: z.string().optional(),
});
export type SourceTransactionRecordLegacyFilters = z.infer<
  typeof sourceTransactionRecordLegacyFilters
>;

const STATEMENT_ROW_RECORD_MAX_ROWS = 500;

const transactionImportInput = z.strictObject({
  source: externalIdSource,
  label: z.string().min(1),
  fingerprint: z.string().min(1),
  dateKind: statementDateKind.default("unknown"),
  rowCountDeclared: z.number().int().nonnegative().nullable().default(null),
  observedAt: z.iso.datetime().optional(),
  coverage: z
    .strictObject({
      account: z.string().min(1),
      from: plainDate,
      to: plainDate,
      visibility: z.enum(["all", "visible"]),
    })
    .refine((value) => value.from <= value.to, "Coverage dates are reversed")
    .optional(),
  notes: z.string().nullable().default(null),
});
export type TransactionImportInput = z.infer<typeof transactionImportInput>;

/**
 * A provider row as the client parsed it. `externalId` is absent by design —
 * the server derives it, so a client cannot mint an identity that disagrees
 * with the one `sourceRefs` matching depends on.
 */
const sourceTransactionRecordInput = z.strictObject({
  rowPosition: z.number().int().positive().optional(),
  providerTransactionId: z.string().min(1).nullable().optional(),
  providerAccountId: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Opaque upstream account ID scoped to the provider; not a Cubby FinancialAccount shortcode.",
    ),
  providerData: z.json().nullable().optional(),
  accountDescriptor: z.string().min(1),
  statementDate: plainDate,
  /**
   * The provider amount, normalized to CHARGES-NEGATIVE. Zero-value occurrences
   * are retained as evidence and never become FinancialTransactions.
   *
   * Providers disagree — Monarch signs charges negative, Copilot signs them
   * positive, Mint leaves them unsigned with the sign in a separate column, and
   * Apple Card signs them positive — so the client must normalize before
   * submitting. This is load-bearing rather than cosmetic: the legacy identity
   * hash is computed over this value, so submitting an un-normalized export
   * does not merely flip a sign, it mints a SECOND identity for a charge
   * already recorded and the row can never match.
   */
  providerAmount: settledMoney,
  merchant: z.string().nullable().default(null),
  rawDescription: z.string(),
  sourceCategory: z.string().nullable().default(null),
  providerStatus: sourceTransactionRecordProviderStatus
    .nullable()
    .default(null),
  providerNotes: z.string().nullable().default(null),
});
export type SourceTransactionRecordInput = z.infer<
  typeof sourceTransactionRecordInput
>;

export const recordSourceTransactionRecordsInput = z.strictObject({
  import: transactionImportInput,
  memberSession: z
    .strictObject({
      run: runShortcode,
      target: financialTransactionShortcode,
    })
    .optional(),
  rows: z
    .array(sourceTransactionRecordInput)
    .max(STATEMENT_ROW_RECORD_MAX_ROWS)
    .refine((rows) => {
      const positions = rows.flatMap((row) =>
        row.rowPosition === undefined ? [] : [row.rowPosition],
      );
      return new Set(positions).size === positions.length;
    }, "Physical row positions must be unique within a batch"),
  /**
   * Derive every identity and report what a real call would do, then write
   * nothing — no batch, no rows.
   *
   * The server owns the hash, so before this the only way to learn whether a
   * chunk was already recorded was to reproduce `sourceTransactionRecordExternalId`
   * offline and query for the results. Ask the server instead.
   */
  dryRun: z.boolean().default(false),
  complete: z.boolean().default(false),
  confirmedWithdrawals: z
    .array(z.string().min(1))
    .max(STATEMENT_ROW_RECORD_MAX_ROWS)
    .default([]),
});
export type RecordSourceTransactionRecordsInput = z.infer<
  typeof recordSourceTransactionRecordsInput
>;

/**
 * An event this request touched whose stored review state holds it. Reads can
 * also show `ownership_conflict` for unresolved transaction links; that state
 * is derived, not stored, so a receipt does not report it.
 */
const sourceTransactionRecordConflict = z.object({
  /** Null in a dry run whose event does not exist yet. */
  eventId: shortcodeSchema("sourceTransactionRecord").nullable(),
  /**
   * The observation this request matched or added. Null in a dry run that would
   * add it. A withdrawn event reports its current observation, if any.
   */
  observationId: shortcodeSchema("sourceTransactionRecord").nullable(),
  providerTransactionId: z.string().nullable(),
  /** The event's stored review state after this request. */
  reason: sourceOccurrenceReviewState.exclude(["ready"]),
  /** `new` when this request causes the hold; `existing` when it was already stored. */
  status: z.enum(["new", "existing"]),
});
export type SourceTransactionRecordConflict = z.infer<
  typeof sourceTransactionRecordConflict
>;

export const recordSourceTransactionRecordsOut = z.object({
  batchId: transactionImportShortcode.nullable(),
  batchCreated: z.boolean(),
  /** Echoes the request, so a caller cannot mistake a preview for a write. */
  dryRun: z.boolean(),
  inserted: z.number().int(),
  unchanged: z.number().int(),
  alreadyInThisBatch: z.number().int(),
  alreadyInAnotherBatch: z.number().int(),
  rowCountStored: z.number().int(),
  completed: z.boolean(),
  revised: z.number().int(),
  refreshed: z.number().int(),
  withdrawn: z.number().int(),
  /**
   * Set when the batch looks un-normalized — the signature of a Copilot or
   * Apple Card export submitted verbatim.
   *
   * Advisory, never fatal: a payroll or refund batch is legitimately
   * all-positive, so rejecting on sign would block correct imports. The rows
   * are already written by the time this is read, which is the point — it tells
   * you to check before submitting the next 30 chunks, when the damage is 500
   * mis-identified rows rather than 15,000.
   */
  signWarning: z.string().nullable().default(null),
  /** One entry per touched event left in review, including on an unchanged replay. */
  conflicts: z.array(sourceTransactionRecordConflict),
});

/**
 * Which rows a bulk write addresses.
 *
 * Two shapes because triage has two scales. Naming ids is right for a handful
 * of judged rows; a filter is the only workable shape for the bulk of the
 * backlog, where roughly 9,000 of 15,386 rows are consumer spend that will
 * never match and dispositioning them one id at a time is not practical.
 *
 * `filter` deliberately reuses the list filters, so what you select is exactly
 * what you were just looking at. An empty filter is refused rather than treated
 * as "everything" — the one case where "unrestricted" is the wrong default,
 * since here it would silently rewrite the whole ledger's judgments.
 */
type SourceTransactionRecordFilterValue =
  SourceTransactionRecordLegacyFilters[keyof SourceTransactionRecordLegacyFilters];
const hasSourceTransactionRecordFilterValue = (
  value: SourceTransactionRecordFilterValue,
): boolean => value !== undefined && value !== "";

const sourceTransactionRecordSelector = z.union([
  z.strictObject({
    source: externalIdSource,
    externalIds: z.array(z.string()).min(1).max(500),
  }),
  z.strictObject({
    filter: sourceTransactionRecordLegacyFilters.refine(
      (value) =>
        Object.values(value).some(hasSourceTransactionRecordFilterValue),
      "filter must restrict something; an empty filter would address every row",
    ),
  }),
]);
export type SourceTransactionRecordSelector = z.infer<
  typeof sourceTransactionRecordSelector
>;

/**
 * Only the judgment fields. Provider evidence is immutable after ingest, which
 * is enforced by this schema's shape rather than by convention.
 */

const sourceTransactionRecordLegacyUpdateData = z.strictObject({
  accountId: financialAccountShortcode.nullable().optional(),
  disposition: sourceTransactionRecordDisposition.optional(),
  dispositionReason: sourceTransactionRecordDispositionReason
    .nullable()
    .optional(),
  dispositionNote: z.string().nullable().optional(),
  supersededByExternalId: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

const updateSourceTransactionRecordsInput = z.strictObject({
  selector: sourceTransactionRecordSelector,
  data: sourceTransactionRecordLegacyUpdateData,
});
export type UpdateSourceTransactionRecordsInput = z.infer<
  typeof updateSourceTransactionRecordsInput
>;

/**
 * Possible duplicate source evidence. Similar amount/date/description is a review
 * hint only; accepted ownership is the occurrence FK. A member may explicitly
 * retain a replacement edge, without declaring the two identities equivalent.
 */
const sourceTransactionRecordDriftCandidate = z.object({
  /**
   * `descriptorFirmUp` groups rows sharing source, account, date and amount.
   * `pendingPosted` pairs one pending row with posted rows of the same account
   * and merchant dated up to 7 days later whose amount differs by at most the
   * larger of 25% or $20 (a tip or final total); the group's date and amount
   * are the pending row's.
   */
  kind: z.enum(["descriptorFirmUp", "pendingPosted"]),
  source: z.string(),
  accountDescriptor: z.string(),
  statementDate: plainDate,
  providerAmount: z.number(),
  /**
   * The rows came from different exports — the signature of descriptor drift,
   * since one export speaks one descriptor vocabulary. On the full 33,681-row
   * ledger this separates the two findings exactly: all 9 known drift pairs are
   * cross-batch, and all 240 same-batch groups are genuine same-day same-amount
   * coincidences (two payroll deposits, a repeated coffee).
   */
  crossBatch: z.boolean(),
  rows: z.array(
    z.object({
      externalId: z.string(),
      statementDate: plainDate,
      providerAmount: z.number(),
      rawDescription: z.string(),
      merchant: z.string().nullable(),
      providerStatus: sourceTransactionRecordProviderStatus.nullable(),
      disposition: sourceTransactionRecordDisposition,
      importFingerprint: z.string(),
      createdAt: dateTime,
    }),
  ),
});
export type SourceTransactionRecordDriftCandidate = z.infer<
  typeof sourceTransactionRecordDriftCandidate
>;

export const findSourceTransactionRecordDriftInput = z.object({
  source: z.string().optional(),
  dateFrom: plainDate.optional(),
  dateTo: plainDate.optional(),
  importFingerprint: z.string().optional(),
  /**
   * Also report groups whose rows all came from ONE export.
   *
   * Off by default: a single export speaks one descriptor vocabulary, so two of
   * its rows differing only in description are two real charges, not one charge
   * seen twice. On the production ledger that is 240 groups of noise against 0
   * real findings — enough to bury the drift the sweep exists to surface.
   */
  includeSameBatch: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(50),
});
export type FindSourceTransactionRecordDriftInput = z.infer<
  typeof findSourceTransactionRecordDriftInput
>;

export const findSourceTransactionRecordDriftOut = z.object({
  candidates: z.array(sourceTransactionRecordDriftCandidate),
  /**
   * True when `limit` cut the list. A bounded sweep that says nothing about
   * what it dropped reads as "no more drift", which is the opposite of true.
   */
  truncated: z.boolean(),
});

export const sourceTransactionRecordSummaryInput = z.object({
  filters: sourceTransactionRecordLegacyFilters.optional(),
});

export const sourceTransactionRecordSummaryOut = z.object({
  total: z.number().int(),
  matched: z.number().int(),
  held: z.number().int(),
  heldHistorical: z.number().int(),
  heldWithoutHistoricalLinks: z.number().int(),
  unmatched: z.number().int(),
  ignored: z.number().int(),
  superseded: z.number().int(),
  amountTotal: money,
  /** `amountTotal` split by match state; every state contributes to the total. */
  matchedAmount: money,
  heldAmount: money,
  unmatchedAmount: money,
  ignoredAmount: money,
  supersededAmount: money,
  /** Distinct provider charges behind the unmatched observations. */
  unmatchedCharges: z.number().int(),
});
