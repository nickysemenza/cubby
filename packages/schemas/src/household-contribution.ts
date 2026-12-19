import { z } from "zod";
import { plainDate } from "./base-entity";
import {
  financialTransactionShortcode,
  expenseShortcode,
  ledgerPartyShortcode,
  ledgerTransferShortcode,
  projectShortcode,
  purchaseShortcode,
} from "./identifiers";
import { ledgerPartyKind } from "./ledger-party";
import { money } from "./money";

const ledgerReportPartyOut = z.object({
  id: ledgerPartyShortcode,
  kind: ledgerPartyKind,
  name: z.string(),
});

export const householdContributionLedgerInput = z
  .object({
    since: plainDate.optional(),
    asOf: plainDate.optional(),
  })
  .refine((value) => !value.since || !value.asOf || value.since <= value.asOf, {
    message: "Start date must be on or before as-of date.",
    path: ["since"],
  });
export type HouseholdContributionLedgerInput = z.infer<
  typeof householdContributionLedgerInput
>;

const expenseContributionGapCode = z.enum([
  "missing_beneficiaries",
  "missing_funders",
  "partial_beneficiaries",
  "partial_funders",
  "unpriced_expense",
  /**
   * Consumption was defaulted to the household because nothing was recorded.
   * Informational, and deliberately AGGREGATED into one entry carrying a count
   * — emitting one per expense would reproduce the wall of noise this
   * derivation exists to remove.
   */
  "beneficiary_assumed_household",
  /**
   * The payment chain resolved, but every paying account has no owner. The one
   * actionable new code: it names a fixable thing and points at real expenses.
   */
  "funder_account_unowned",
  /**
   * Funder of a future Expense — not due yet, so nobody has paid it. Aggregated
   * like `beneficiary_assumed_household`: it is a status, not a worklist, and
   * enumerating scheduled instalments is the noise this reporting exists to
   * avoid. Only reachable from the project report; the household ledger scopes
   * `includeFuture: false` and never sees these rows.
   */
  "funder_not_yet_paid",
]);
const householdContributionGapCode = z.union([
  expenseContributionGapCode,
  /**
   * Actionable: a transfer has one linked bank leg and an eligible unlinked
   * opposite-side transaction exists in Cubby within the pairing window.
   */
  z.literal("transfer_evidence_one_sided"),
  /**
   * Informational, aggregated like `beneficiary_assumed_household`: transfers
   * recorded from one tracked account with no matching unlinked counterpart in
   * Cubby (for example, direct payroll deposits into a shared account or
   * external brokerages).
   */
  z.literal("transfer_evidence_single_account"),
]);
export type HouseholdContributionGapCode = z.infer<
  typeof householdContributionGapCode
>;

/** Gap codes that report informational fallbacks or statuses rather than missing data. */
const INFORMATIONAL_CONTRIBUTION_GAP_CODES =
  new Set<HouseholdContributionGapCode>([
    "beneficiary_assumed_household",
    "funder_not_yet_paid",
    "transfer_evidence_single_account",
  ]);

export function isInformationalContributionGapCode(
  code: HouseholdContributionGapCode,
): boolean {
  return INFORMATIONAL_CONTRIBUTION_GAP_CODES.has(code);
}

const householdContributionGapOut = z.object({
  code: householdContributionGapCode,
  amount: money.optional(),
  /**
   * How many records the gap covers. Present only on aggregated codes, where
   * `targetIds` is deliberately empty rather than thousands long.
   */
  count: z.number().int().positive().optional(),
  targetIds: z.array(z.union([expenseShortcode, ledgerTransferShortcode])),
  /** The target's Expense or Transfer date; absent on aggregated codes. */
  date: plainDate.optional(),
});
export type HouseholdContributionGapOut = z.infer<
  typeof householdContributionGapOut
>;

/** Project reports contain Expense attribution gaps, never household transfers. */
const projectContributionGapOut = z.object({
  code: expenseContributionGapCode,
  amount: money.optional(),
  count: z.number().int().positive().optional(),
  targetIds: z.array(expenseShortcode),
  /** The target Expense's date; absent on aggregated codes. */
  date: plainDate.optional(),
});

export const householdContributionLedgerOut = z.object({
  since: plainDate.nullable(),
  asOf: plainDate,
  parties: z.array(
    z.object({
      party: ledgerReportPartyOut,
      consumed: money,
      initiallyOutlaid: money,
      transfersSent: money,
      transfersReceived: money,
      /** Ledger Transfers from this party to itself; excluded from sent/received. */
      internalMoves: z.object({
        count: z.number().int().nonnegative(),
        amount: money,
      }),
      netContribution: money,
      position: money,
    }),
  ),
  unattributed: z.object({ consumption: money, funding: money }),
  checks: z.object({
    expenseTotal: money,
    fundedExpenseTotal: money,
    consumedTotal: money,
    fundedTotal: money,
    transferNet: money,
    positionNet: money,
  }),
  gaps: z.array(householdContributionGapOut),
  gapsTruncated: z.boolean(),
});
export type HouseholdContributionLedgerOut = z.infer<
  typeof householdContributionLedgerOut
>;

const householdContributionTerm = z.enum([
  "funded",
  "consumed",
  "transfers_sent",
  "transfers_received",
]);
export type HouseholdContributionTerm = z.infer<
  typeof householdContributionTerm
>;

export const householdContributionAllocationBasis = z.enum([
  "recorded",
  "derived_from_payment",
  "derived_from_purchaser",
  "assumed_solo_purchaser",
  "assumed_household",
  "unowned_account",
  "not_yet_paid",
  "not_charged",
  "unknown",
]);
export type HouseholdContributionAllocationBasis = z.infer<
  typeof householdContributionAllocationBasis
>;

export const householdContributionTermEvidenceInput = z
  .object({
    partyId: ledgerPartyShortcode,
    term: householdContributionTerm,
    since: plainDate.optional(),
    asOf: plainDate.optional(),
    limit: z.number().int().min(1).max(500).default(200),
    offset: z.number().int().min(0).default(0),
  })
  .refine((value) => !value.since || !value.asOf || value.since <= value.asOf, {
    message: "Start date must be on or before as-of date.",
    path: ["since"],
  });
export type HouseholdContributionTermEvidenceInput = z.infer<
  typeof householdContributionTermEvidenceInput
>;

const householdContributionExpenseEvidenceRowOut = z.object({
  kind: z.literal("expense"),
  expenseId: expenseShortcode,
  expenseName: z.string(),
  date: plainDate,
  /** Authoritative allocated integer cents for this party in this role (signed for credits). */
  allocatedCents: z.number().int(),
  allocatedAmount: money,
  /** Full expense cost in integer cents (signed for credits). */
  expenseTotalCents: z.number().int(),
  expenseTotal: money,
  /** True when the expense is split across multiple allocation rows or parties for this role. */
  isSplit: z.boolean(),
  basis: householdContributionAllocationBasis,
  purchaseId: purchaseShortcode.nullable(),
  purchaseLabel: z.string().nullable(),
});
export type HouseholdContributionExpenseEvidenceRowOut = z.infer<
  typeof householdContributionExpenseEvidenceRowOut
>;

const householdContributionTransferEvidenceRowOut = z.object({
  kind: z.literal("transfer"),
  transferId: ledgerTransferShortcode,
  date: plainDate,
  amountCents: z.number().int(),
  amount: money,
  fromParty: ledgerReportPartyOut,
  toParty: ledgerReportPartyOut,
  counterparty: ledgerReportPartyOut,
  notes: z.string().nullable(),
  evidenceCount: z.number().int().nonnegative(),
});
export type HouseholdContributionTransferEvidenceRowOut = z.infer<
  typeof householdContributionTransferEvidenceRowOut
>;

const householdContributionEvidenceRowOut = z.discriminatedUnion("kind", [
  householdContributionExpenseEvidenceRowOut,
  householdContributionTransferEvidenceRowOut,
]);

export const householdContributionTermEvidenceOut = z.object({
  party: ledgerReportPartyOut,
  term: householdContributionTerm,
  since: plainDate.nullable(),
  asOf: plainDate,
  /** Authoritative integer-cent sum across all matching rows in [since, asOf]. */
  totalCents: z.number().int(),
  totalAmount: money,
  rowCount: z.number().int().nonnegative(),
  distinctRecordCount: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  hasMore: z.boolean(),
  rows: z.array(householdContributionEvidenceRowOut),
});
export type HouseholdContributionTermEvidenceOut = z.infer<
  typeof householdContributionTermEvidenceOut
>;

export const projectContributionInput = z.object({
  projectId: projectShortcode,
  includeSubprojects: z.boolean().default(true),
});
export type ProjectContributionInput = z.infer<typeof projectContributionInput>;

export const projectContributionOut = z.object({
  projectId: projectShortcode,
  /**
   * The blended figure — actual + committed − credits. Unchanged, because
   * everything downstream reads it; the three components below are additive.
   */
  wholeGroupCost: money,
  /** cost > 0, already spent. */
  actualSpend: money,
  /** cost > 0 and flagged future — committed but not yet due. */
  committedSpend: money,
  /** Σ|cost| where cost < 0 — credits offsetting spend, positive magnitude. */
  creditsReceived: money,
  householdInitialExposure: money,
  unattributedConsumption: money,
  unattributedInitialFunding: money,
  householdConsumed: money,
  parties: z.array(z.object({ party: ledgerReportPartyOut, consumed: money })),
  funders: z.array(
    z.object({ party: ledgerReportPartyOut, initiallyFunded: money }),
  ),
  gaps: z.array(projectContributionGapOut),
  /** Matches the household ledger: project gaps are capped, not unbounded. */
  gapsTruncated: z.boolean(),
});
export type ProjectContributionOut = z.infer<typeof projectContributionOut>;

/** One reviewed suggestion: the positive (outflow) and negative (inflow) legs. */
export const acceptFinancialTransferPairInput = z.object({
  outflowTransactionId: financialTransactionShortcode,
  inflowTransactionId: financialTransactionShortcode,
});
export type AcceptFinancialTransferPairInput = z.infer<
  typeof acceptFinancialTransferPairInput
>;

/**
 * A refused precondition is data, not an error: MCP clients reject
 * `structuredContent` on `isError`, and the reason names the record to fix.
 */
export const acceptFinancialTransferPairOut = z.discriminatedUnion(
  "canProceed",
  [
    z.object({
      canProceed: z.literal(true),
      transferId: ledgerTransferShortcode,
      fromPartyId: ledgerPartyShortcode,
      toPartyId: ledgerPartyShortcode,
      amount: money,
      date: plainDate,
      /** Same sending and receiving party; reported apart from sent/received. */
      internalMove: z.boolean(),
    }),
    z.object({ canProceed: z.literal(false), reason: z.string() }),
  ],
);
export type AcceptFinancialTransferPairOut = z.infer<
  typeof acceptFinancialTransferPairOut
>;
