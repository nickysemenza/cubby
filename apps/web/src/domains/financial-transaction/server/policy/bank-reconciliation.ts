import type { FinancialAccountIdentity } from "@cubby/schemas/financial-account-fields";
import {
  financialTransactionKind,
  financialTransactionSettlementViolation,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  PROOF_TIER_RANK,
  type FinancialTransactionProofTier,
  type FinancialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import type {
  SourceTransactionRecordDispositionReason,
  statementDateKind,
} from "@cubby/schemas/source-transaction-record-fields";
import type {
  FinanceRuleOutcome,
  StandingRuleRecord,
} from "@cubby/schemas/standing-rule";
import { z } from "zod";

import {
  evaluateBankRecordCurrentGuard,
  resolveDeterministicBankAccount,
  type BankAccountCandidate,
  type BankAttachmentRule,
  type BankDedupCandidate,
  type BankDedupPeer,
  type BankRecordGuardOwner,
  type BankRecordGuardRecord,
  type StatementAccountRow,
  type evaluateBankDedup,
} from "~/domains/financial-transaction/server/policy/bank-identity";
import {
  promoteBankStatus,
  resolveBankPostedDate,
} from "~/domains/financial-transaction/server/policy/bank-status";
import { isZeroAmountStatementRow } from "~/domains/financial-transaction/server/policy/bipartite-dedup";
import {
  canSupersedeAutomatedBooking,
  fungibleMerchantKey,
  isDuplicateAttachAllowed,
  pickFungibleAttachCandidate,
  sourceAuthorityTier,
  type FungibleExistingTx,
  type SourceAuthorityTier,
} from "~/domains/financial-transaction/server/policy/fungible-dedup";
import {
  isStoredValueP2pAccount,
  matchHouseholdMemberP2p,
  paymentAppVendorName,
  planP2pBooking,
  type P2pClassification,
  type PaymentAppVendorName,
} from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/domains/financial-transaction/server/policy/settlement-window";
import { financeClusterKey } from "~/domains/standing-rules/server/policy/match-standing-rule";
import type { StatementEffectiveMovement } from "~/domains/transaction-import/server/policy/statement-effective-movement";
import {
  decideStatementKind,
  ownAccountNamed,
  statementTransactionKind,
  type OwnAccount,
} from "~/domains/transaction-import/server/policy/statement-transaction-kind";
import { plainDateDaysBetween } from "~/lib/household-date";
import {
  isAutoApplyEligible,
  type TriageStatementKind,
} from "~/server/ai/policy/triage-features";

type StatementDateKind = z.infer<typeof statementDateKind>;

export type BankDecisionRecord = {
  channel: string;
  slot: string;
  kind: string;
  field: string | null;
  other: string | null;
  subject: string;
  value: unknown;
};

/**
 * Every subject whose decisions steer booking one statement record. The newest
 * decision wins whichever subject holds it. A choice on the record itself is
 * read only while that record is the event's current observation.
 */
export const bankDecisionSubjects = (event: {
  ownerId: string;
  /** Null for an observation not stored yet, which no decision can name. */
  recordId: string | null;
  acceptedTransactionId: string | null;
}): string[] => [
  ...new Set([
    `bank:${event.ownerId}`,
    `sourceTransactionRecord:${event.ownerId}`,
    ...(event.recordId ? [`sourceTransactionRecord:${event.recordId}`] : []),
    ...(event.acceptedTransactionId
      ? [`financialTransaction:${event.acceptedTransactionId}`]
      : []),
  ]),
];

export type BankAccountPolicyInfo = BankAccountCandidate & {
  ledgerPartyId: string | null;
  ledgerParty: { id: string; kind: string; name: string } | null;
  ledgerPartyFullName?: string | null;
  vendorName: string | null;
  vendorAliases: string[] | null;
  institutions: string[];
};

function latestDecision<T extends BankDecisionRecord>(
  rows: readonly T[],
  channel: string,
  slot: string,
): T | undefined {
  return rows.find((d) => d.channel === channel && d.slot === slot);
}

/**
 * Evaluates pre-accepted admission guards on a statement observation and its
 * owning event: the strict current-row guard with any `disposition` decision,
 * rejection decisions, and `reviewState === "ready"`. The event row alone names
 * the current observation; a member's earlier choice is history once intake
 * moves past it.
 */
export function evaluateBankRecordAdmission(input: {
  record: BankRecordGuardRecord | null;
  owner: (BankRecordGuardOwner & { reviewState: string }) | null;
  decisions: readonly BankDecisionRecord[];
}):
  | { kind: "admitted" }
  | {
      kind: "skip";
      reason: "not_current" | "rejected" | "review_state_not_ready";
    } {
  const { record, owner, decisions } = input;
  if (!record || !owner) {
    return { kind: "skip", reason: "not_current" };
  }

  const dispositionChoice = latestDecision(
    decisions,
    "assignment",
    "disposition",
  );
  const effectiveDisposition =
    dispositionChoice?.kind === "set" &&
    typeof dispositionChoice.value === "string"
      ? dispositionChoice.value
      : owner.disposition;

  const guard = evaluateBankRecordCurrentGuard({
    record,
    owner,
    effectiveCurrentObservationId: owner.currentObservationId,
    effectiveDisposition,
  });
  if (!guard.current) {
    return { kind: "skip", reason: "not_current" };
  }

  if (decisions.some((d) => d.channel === "rejection" && d.kind === "reject")) {
    return { kind: "skip", reason: "rejected" };
  }

  if (owner.reviewState !== "ready") {
    return { kind: "skip", reason: "review_state_not_ready" };
  }

  return { kind: "admitted" };
}

/**
 * Evaluates post-accepted admission guards before account lookup:
 * 1. An event whose `acceptedTransactionId` points to a missing, soft-deleted,
 *    or void transaction skips as `accepted_transaction_inactive` so money is
 *    never recreated.
 * 2. An unbooked `$0.00` statement row is ignored unless a member chose to
 *    book it (`kindHint`, `allowSignKind`, or an `assignment:kind` decision).
 */
export function evaluateBankAcceptedAdmission(input: {
  ownerAcceptedTransactionId: string | null;
  acceptedTx: { deletedAt: Date | null; status: string } | null | undefined;
  providerAmount: bigint;
  decisions: readonly BankDecisionRecord[];
  kindHint?: FinancialTransactionKind | null;
  allowSignKind?: boolean;
}):
  | { kind: "continue" }
  | { kind: "skip"; reason: "accepted_transaction_inactive" }
  | { kind: "ignore_zero_amount" } {
  if (
    input.ownerAcceptedTransactionId &&
    (!input.acceptedTx ||
      input.acceptedTx.deletedAt !== null ||
      input.acceptedTx.status === "void")
  ) {
    return { kind: "skip", reason: "accepted_transaction_inactive" };
  }

  if (
    !input.acceptedTx &&
    isZeroAmountStatementRow(input.providerAmount) &&
    !input.kindHint &&
    !input.allowSignKind &&
    !latestDecision(input.decisions, "assignment", "kind")
  ) {
    return { kind: "ignore_zero_amount" };
  }

  return { kind: "continue" };
}

/**
 * Resolves a statement observation's deterministic FinancialAccount using the
 * latest `assignment:accountId` Decision, existing transaction account,
 * source aliases, stored owner account, and card last-4s.
 */
export function resolveBankAccountWithDecisions<
  A extends BankAccountCandidate,
>(input: {
  decisions: readonly BankDecisionRecord[];
  existingTransactionAccountId: string | null;
  ownerAccountId: string | null;
  statementRow: StatementAccountRow;
  accounts: readonly A[];
}):
  | {
      kind: "resolved";
      account: A;
      source:
        | "decision"
        | "existing_transaction"
        | "account_alias"
        | "owner_account"
        | "card_last_four";
    }
  | { kind: "unmapped"; ambiguousCandidates: A[] } {
  const accountDecision = latestDecision(
    input.decisions,
    "assignment",
    "accountId",
  );
  return resolveDeterministicBankAccount({
    decidedAccountIdOrCode:
      accountDecision?.kind === "set" &&
      typeof accountDecision.value === "string"
        ? accountDecision.value
        : null,
    decisionCleared: accountDecision?.kind === "none",
    existingTransactionAccountId: input.existingTransactionAccountId,
    ownerAccountId: input.ownerAccountId,
    statementRow: input.statementRow,
    accounts: input.accounts,
  });
}

/**
 * Evaluates effective movement admission after `statementEffectiveMovement`:
 * a movement review hold takes precedence over zero-amount skip, and a
 * post-movement `0n` amount skips without altering record disposition.
 */
export function evaluateBankMovementAdmission(
  movement: Pick<
    StatementEffectiveMovement,
    "effectiveAmountMinor" | "movementClass" | "reviewReason"
  >,
):
  | { kind: "needs_review"; reason: string }
  | { kind: "skip"; reason: "zero_amount" }
  | {
      kind: "admitted";
      effectiveAmount: bigint;
      movementClass: StatementEffectiveMovement["movementClass"];
    } {
  if (movement.reviewReason) {
    return { kind: "needs_review", reason: movement.reviewReason };
  }
  if (movement.effectiveAmountMinor === 0n) {
    return { kind: "skip", reason: "zero_amount" };
  }
  return {
    kind: "admitted",
    effectiveAmount: movement.effectiveAmountMinor,
    movementClass: movement.movementClass,
  };
}

/**
 * Extracts latest-first member identity (`same` / `distinct`) decisions
 * targeting `financialTransaction:<id>` from `decisions`. Because `decisions`
 * are ordered newest-first, only the first decision per target transaction ID
 * applies.
 */
export function extractBankIdentityDecisions(
  decisions: readonly BankDecisionRecord[],
): {
  sameDecisionTxIds: Set<string>;
  distinctDecisionTxIds: Set<string>;
} {
  const sameDecisionTxIds = new Set<string>();
  const distinctDecisionTxIds = new Set<string>();
  const seenIdentityTargets = new Set<string>();
  for (const rowDecision of decisions) {
    if (rowDecision.channel !== "identity") continue;
    const peer = rowDecision.field?.startsWith("financialTransaction:")
      ? rowDecision.field
      : rowDecision.other?.startsWith("financialTransaction:")
        ? rowDecision.other
        : rowDecision.subject.startsWith("financialTransaction:")
          ? rowDecision.subject
          : null;
    if (!peer) continue;
    const targetId = peer.slice("financialTransaction:".length);
    if (seenIdentityTargets.has(targetId)) continue;
    seenIdentityTargets.add(targetId);
    if (rowDecision.kind === "same") sameDecisionTxIds.add(targetId);
    else if (rowDecision.kind === "distinct") {
      distinctDecisionTxIds.add(targetId);
    }
  }
  return { sameDecisionTxIds, distinctDecisionTxIds };
}

/**
 * Filters candidate transactions to those whose effective date
 * (`transactionDate ?? postedDate`) falls within the posting date window of
 * `statementDate`, and reports any member `"same"` target IDs missing from
 * that window so the repo can load out-of-window or merged-redirect targets.
 */
export function filterWindowDedupCandidates<
  T extends {
    id: string;
    transactionDate: string | null;
    postedDate: string | null;
  },
>(input: {
  candidates: readonly T[];
  statementDate: string;
  sameDecisionTxIds: ReadonlySet<string>;
}): {
  inWindow: T[];
  missingSameTargetIds: string[];
} {
  const inWindow = input.candidates.filter((row) => {
    const d = row.transactionDate ?? row.postedDate;
    return d !== null && withinPostingDateWindow(input.statementDate, d);
  });
  const inWindowIds = new Set(inWindow.map((row) => row.id));
  const missingSameTargetIds = [...input.sameDecisionTxIds].filter(
    (id) => !inWindowIds.has(id),
  );
  return { inWindow, missingSameTargetIds };
}

const hasKindSignViolation = (
  kind: FinancialTransactionKind,
  amountMinor: bigint,
): boolean =>
  financialTransactionSettlementViolation({
    linked: false,
    kind,
    amount: amountMinor < 0n ? -1 : amountMinor > 0n ? 1 : 0,
  }) !== null;

/**
 * Plans the idempotent field refresh for an already-accepted bank transaction
 * on replay: promotes settlement status and posted date without downgrading,
 * updates `transactionDate` only for `transaction`-dated imports, applies any
 * member `assignment:kind` Decision as `member_pinned`, and fills only missing
 * descriptive metadata.
 */
export function planAcceptedTransactionRefresh(input: {
  acceptedTx: {
    amount: bigint;
    kind: FinancialTransactionKind;
    proofTier: FinancialTransactionProofTier;
    status: FinancialTransactionStatus;
    transactionDate: string | null;
    postedDate: string | null;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  };
  record: {
    providerStatus: FinancialTransactionStatus | null;
    statementDate: string;
    merchant: string | null;
    sourceCategory: string | null;
  };
  effectiveAmount: bigint;
  observationDescription: string;
  dateKind: StatementDateKind;
  decisions: readonly BankDecisionRecord[];
}): {
  patchValues: {
    kind: FinancialTransactionKind;
    proofTier: FinancialTransactionProofTier;
    status: FinancialTransactionStatus;
    transactionDate: string | null;
    postedDate: string | null;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  };
  promotedToPosted: boolean;
  amountMismatch: boolean;
} {
  const {
    acceptedTx,
    record,
    effectiveAmount,
    observationDescription,
    dateKind,
    decisions,
  } = input;
  const amountMismatch = effectiveAmount !== acceptedTx.amount;
  const nextStatus = amountMismatch
    ? acceptedTx.status
    : promoteBankStatus(acceptedTx.status, record.providerStatus);
  const nextPostedDate = amountMismatch
    ? acceptedTx.postedDate
    : resolveBankPostedDate({
        currentStatus: acceptedTx.status,
        incomingStatus: record.providerStatus,
        currentPostedDate: acceptedTx.postedDate,
        incomingPostedDate: dateKind === "posted" ? record.statementDate : null,
      });
  const nextTransactionDate =
    !amountMismatch && dateKind === "transaction"
      ? record.statementDate
      : acceptedTx.transactionDate;
  const kindDecision = latestDecision(decisions, "assignment", "kind");
  const parsedKindDecision =
    kindDecision?.kind === "set"
      ? financialTransactionKind.safeParse(kindDecision.value)
      : null;
  const memberKind = parsedKindDecision?.success
    ? parsedKindDecision.data
    : null;
  // The caller checks this kind against the booking's sign and allocations.
  const next = memberKind
    ? { kind: memberKind, proofTier: "member_pinned" as const }
    : { kind: acceptedTx.kind, proofTier: acceptedTx.proofTier };

  return {
    patchValues: {
      kind: next.kind,
      proofTier: next.proofTier,
      status: nextStatus,
      transactionDate: nextTransactionDate,
      postedDate: nextPostedDate,
      merchant: acceptedTx.merchant ?? record.merchant ?? null,
      rawDescription:
        acceptedTx.rawDescription ?? (observationDescription || null),
      sourceCategory:
        acceptedTx.sourceCategory ?? record.sourceCategory ?? null,
    },
    promotedToPosted:
      !amountMismatch &&
      acceptedTx.status !== "posted" &&
      nextStatus === "posted",
    amountMismatch,
  };
}

/**
 * Whether an attached booking may receive automated descriptive field upgrades
 * (never when `member_pinned` or carrying a member kind/merchant Decision).
 */
export function canUpgradeAttachedBookingDescriptions(target: {
  proofTier: FinancialTransactionProofTier;
  memberDecided: boolean;
}): boolean {
  return target.proofTier !== "member_pinned" && !target.memberDecided;
}

/**
 * Plans settlement and authority-tier descriptive upgrades when a new
 * statement observation attaches to an existing transaction. Settlement
 * promotion always runs; descriptive fields upgrade only when the booking is
 * neither `member_pinned` nor `memberDecided` and the incoming source strictly
 * outranks the existing booked sources. Payment-app accounts never overwrite
 * `merchant` so a person name never replaces the payment-app Vendor.
 */
export function planAttachedBookingUpgrade(input: {
  target: {
    status: FinancialTransactionStatus;
    postedDate: string | null;
    proofTier: FinancialTransactionProofTier;
    memberDecided: boolean;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  };
  record: {
    source: string;
    providerStatus: FinancialTransactionStatus | null;
    statementDate: string;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  };
  observationDescription?: string;
  dateKind: StatementDateKind;
  isLiveSync?: boolean;
  existingSourceTier?: SourceAuthorityTier;
  isPaymentApp: boolean;
}): {
  patch: Partial<{
    status: FinancialTransactionStatus;
    postedDate: string | null;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  }>;
  promotedToPosted: boolean;
} {
  const { target, record } = input;
  const status = promoteBankStatus(target.status, record.providerStatus);
  const postedDate = resolveBankPostedDate({
    currentStatus: target.status,
    incomingStatus: record.providerStatus,
    currentPostedDate: target.postedDate,
    incomingPostedDate:
      input.dateKind === "posted" ? record.statementDate : null,
  });
  const patch: Partial<{
    status: FinancialTransactionStatus;
    postedDate: string | null;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  }> = {};
  if (status !== target.status) patch.status = status;
  if (postedDate !== target.postedDate) patch.postedDate = postedDate;

  if (canUpgradeAttachedBookingDescriptions(target)) {
    const incomingSourceTier = sourceAuthorityTier({
      source: record.source,
      isLiveSync: input.isLiveSync === true,
    });
    if (
      canSupersedeAutomatedBooking({
        existingProofTier: target.proofTier,
        incomingProofTier: target.proofTier,
        existingSourceTier: input.existingSourceTier,
        incomingSourceTier,
      })
    ) {
      const description = input.observationDescription || record.rawDescription;
      if (
        !input.isPaymentApp &&
        record.merchant &&
        record.merchant !== target.merchant
      ) {
        patch.merchant = record.merchant;
      }
      if (description && description !== target.rawDescription) {
        patch.rawDescription = description;
      }
      if (
        record.sourceCategory &&
        record.sourceCategory !== target.sourceCategory
      ) {
        patch.sourceCategory = record.sourceCategory;
      }
    }
  }

  return {
    patch,
    promotedToPosted: target.status !== "posted" && status === "posted",
  };
}

/**
 * Plans settlement carry-forward and missing metadata enrichment on the keeper
 * during a twin FinancialTransaction merge (`preferCurrentOnEqual: true` keeps
 * the keeper's posted date on equal status).
 */
export function planTwinMergeKeeperEnrichment(input: {
  keeper: {
    status: FinancialTransactionStatus;
    transactionDate: string | null;
    postedDate: string | null;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  };
  loser: {
    status: FinancialTransactionStatus;
    transactionDate: string | null;
    postedDate: string | null;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  };
}): {
  enrichedKeeper: {
    status: FinancialTransactionStatus;
    transactionDate: string | null;
    postedDate: string | null;
    merchant: string | null;
    rawDescription: string | null;
    sourceCategory: string | null;
  };
  promotedToPosted: boolean;
} {
  const { keeper, loser } = input;
  const status = promoteBankStatus(keeper.status, loser.status);
  return {
    enrichedKeeper: {
      status,
      transactionDate: keeper.transactionDate ?? loser.transactionDate,
      postedDate: resolveBankPostedDate({
        currentStatus: keeper.status,
        incomingStatus: loser.status,
        currentPostedDate: keeper.postedDate,
        incomingPostedDate: loser.postedDate,
        preferCurrentOnEqual: true,
      }),
      merchant: keeper.merchant ?? loser.merchant,
      rawDescription: keeper.rawDescription ?? loser.rawDescription,
      sourceCategory: keeper.sourceCategory ?? loser.sourceCategory,
    },
    promotedToPosted: keeper.status !== "posted" && status === "posted",
  };
}

/** Every name a payment-app account goes by: its own, its issuer's and its export aliases. */
export function bankAccountNames(
  account: Pick<
    BankAccountPolicyInfo,
    "name" | "institutions" | "sourceAliases"
  >,
): string[] {
  return [
    account.name,
    ...account.institutions,
    ...account.sourceAliases.map((alias) => alias.alias),
  ];
}

/** Other household members' full and short names visible from the account roster. */
export function otherHouseholdMemberNames(
  accounts: readonly Pick<
    BankAccountPolicyInfo,
    "ledgerParty" | "ledgerPartyFullName"
  >[],
  resolvedAccount: Pick<BankAccountPolicyInfo, "ledgerPartyId">,
): { fullNames: string[]; shortNames: string[]; allNames: string[] } {
  const fullNames = new Set<string>();
  const shortNames = new Set<string>();
  for (const acc of accounts) {
    const party = acc.ledgerParty;
    if (!party || party.kind !== "member") continue;
    if (
      resolvedAccount.ledgerPartyId &&
      party.id === resolvedAccount.ledgerPartyId
    ) {
      continue;
    }
    const full = acc.ledgerPartyFullName?.trim();
    const short = party.name.trim();
    if (full) fullNames.add(full);
    if (short) shortNames.add(short);
  }
  const allNames = [...new Set([...fullNames, ...shortNames])].sort((a, b) =>
    a.localeCompare(b),
  );
  return {
    fullNames: [...fullNames].sort((a, b) => a.localeCompare(b)),
    shortNames: [...shortNames].sort((a, b) => a.localeCompare(b)),
    allNames,
  };
}

/**
 * Computes the automatic triage gate, movement direction, cluster key, and
 * stored-value payment app for a statement row. Nothing automatic runs past a
 * valid member kind Decision, caller kind/sign-kind option, historical
 * attach-only pass, or non-standard loan movement class.
 */
export function evaluateBankTriageGate(input: {
  decisions: readonly BankDecisionRecord[];
  resolvedAccount: Pick<
    BankAccountPolicyInfo,
    "shortcode" | "name" | "identity" | "institutions" | "sourceAliases"
  >;
  merchant: string | null;
  observationDescription: string;
  effectiveAmount: bigint;
  movementClass: StatementEffectiveMovement["movementClass"];
  kindHint?: FinancialTransactionKind | null;
  allowSignKind?: boolean;
  requireHistoricalAttach?: boolean;
}): {
  direction: "inflow" | "outflow";
  automatic: boolean;
  clusterKey: string;
  p2pApp: PaymentAppVendorName | null;
} {
  const kindDecision = latestDecision(input.decisions, "assignment", "kind");
  const automatic =
    !(
      kindDecision?.kind === "set" &&
      financialTransactionKind.safeParse(kindDecision.value).success
    ) &&
    !input.kindHint &&
    !input.allowSignKind &&
    !input.requireHistoricalAttach &&
    input.movementClass === "standard";
  const direction = input.effectiveAmount > 0n ? "outflow" : "inflow";
  const names = bankAccountNames(input.resolvedAccount);
  return {
    direction,
    automatic,
    clusterKey: financeClusterKey({
      accountShortcode: input.resolvedAccount.shortcode,
      descriptor: input.merchant ?? input.observationDescription,
      direction,
    }),
    p2pApp:
      automatic &&
      isStoredValueP2pAccount({
        kind: input.resolvedAccount.identity.kind,
        names,
      })
        ? paymentAppVendorName(names)
        : null,
  };
}

/**
 * Extracts an ignore-disposition outcome from a matched finance StandingRule,
 * or null when the rule does not ignore the row.
 */
export function standingRuleIgnoreOutcome(rule: StandingRuleRecord | null): {
  rule: StandingRuleRecord;
  reason: SourceTransactionRecordDispositionReason;
} | null {
  if (rule?.outcome.domain === "finance" && rule.outcome.disposition) {
    return {
      rule,
      reason: rule.outcome.dispositionReason ?? "not_a_purchase",
    };
  }
  return null;
}

/**
 * A statement row's snapshot: `source:legacy:<batchId>` for unpositioned
 * legacy rows, else `source:<physicalImportId ?? batchId ?? source>`.
 */
const snapshotKeyOf = (row: {
  source: string;
  identityKind?: string | null;
  physicalImportId: string | null;
  batchId: string | null;
}) =>
  row.identityKind === "legacy"
    ? `${row.source}:legacy:${row.batchId ?? row.physicalImportId ?? row.source}`
    : `${row.source}:${row.physicalImportId ?? row.batchId ?? row.source}`;

/** The statement row a Tier 1 fungible match reads. */
export type FungibleDuplicateRow = {
  id: string;
  source: string;
  identityKind?: string | null;
  batchId: string;
  physicalImportId: string | null;
  statementDate: string;
  providerAmount: bigint;
  merchant: string | null;
  rawDescription: string | null;
};

/**
 * Tier 1 for an ambiguous duplicate. When the row and every candidate share
 * one fungible class (same account and amount by construction, same
 * normalized merchant), `pickFungibleAttachCandidate` settles it: attach to
 * the closest-dated twin this snapshot has not booked, or book a distinct
 * charge when this snapshot already booked them all. `ask` sends anything
 * else (another merchant, an undated candidate, or open same-snapshot peers
 * across several dates) on to the duplicate judge.
 */
export function settleFungibleDuplicate(input: {
  row: FungibleDuplicateRow;
  ownerId: string;
  candidates: readonly BankDedupCandidate[];
  peers: readonly BankDedupPeer[];
}):
  | { kind: "attach"; candidate: BankDedupCandidate }
  | { kind: "create_distinct" }
  | { kind: "ask" } {
  const { row } = input;
  const merchantKey = fungibleMerchantKey(row.merchant, row.rawDescription);
  if (!merchantKey || input.candidates.length === 0) return { kind: "ask" };
  const existing: FungibleExistingTx[] = [];
  for (const candidate of input.candidates) {
    const date = candidate.transactionDate ?? candidate.postedDate;
    if (
      !date ||
      fungibleMerchantKey(candidate.merchant, candidate.rawDescription) !==
        merchantKey
    ) {
      return { kind: "ask" };
    }
    existing.push({
      id: candidate.id,
      date,
      bookedBySnapshots: candidate.owners.map(snapshotKeyOf),
      bookedBySources: candidate.owners.map((owner) => owner.source),
    });
  }
  const rowSnapshot = snapshotKeyOf(row);
  const sameSnapshotPeerCount = input.peers.filter(
    (peer) =>
      peer.occurrenceId !== input.ownerId &&
      peer.transactionId === null &&
      peer.disposition === "open" &&
      peer.reviewState === "ready" &&
      peer.onSameAccount &&
      snapshotKeyOf({
        source: peer.source,
        identityKind: peer.identityKind,
        batchId: peer.batchId,
        physicalImportId: peer.physicalImportId ?? null,
      }) === rowSnapshot &&
      peer.providerAmount === row.providerAmount &&
      fungibleMerchantKey(peer.merchant, peer.rawDescription) === merchantKey,
  ).length;
  const pick = pickFungibleAttachCandidate({
    incoming: {
      id: row.id,
      date: row.statementDate,
      snapshotKey: snapshotKeyOf(row),
      source: row.source,
    },
    candidates: existing,
    windowDays: POSTING_WINDOW_DAYS,
    sameSnapshotPeerCount,
  });
  if (pick.kind === "ambiguous") return { kind: "ask" };
  if (pick.kind === "create_distinct") return pick;
  return {
    kind: "attach",
    candidate: input.candidates.find(
      (candidate) => candidate.id === pick.existingTxId,
    )!,
  };
}

/**
 * The book-always fallback for a duplicate no tier settled: the closest-dated
 * candidate (then earliest, then lowest id) at the row's normalized merchant
 * that neither the row's snapshot nor its source already books, or null to
 * book the row as its own assumed charge.
 */
export function closestFungibleCandidate(
  row: FungibleDuplicateRow,
  candidates: readonly BankDedupCandidate[],
): BankDedupCandidate | null {
  const merchantKey = fungibleMerchantKey(row.merchant, row.rawDescription);
  if (!merchantKey) return null;
  const snapshot = snapshotKeyOf(row);
  const ranked = candidates.flatMap((candidate) => {
    const date = candidate.transactionDate ?? candidate.postedDate;
    if (
      !date ||
      fungibleMerchantKey(candidate.merchant, candidate.rawDescription) !==
        merchantKey ||
      candidate.owners.some(
        (owner) =>
          snapshotKeyOf(owner) === snapshot || owner.source === row.source,
      )
    ) {
      return [];
    }
    return [
      {
        candidate,
        date,
        distance: Math.abs(plainDateDaysBetween(row.statementDate, date)),
      },
    ];
  });
  ranked.sort(
    (left, right) =>
      left.distance - right.distance ||
      (left.date < right.date ? -1 : left.date > right.date ? 1 : 0) ||
      (left.candidate.id < right.candidate.id
        ? -1
        : left.candidate.id > right.candidate.id
          ? 1
          : 0),
  );
  return ranked[0]?.candidate ?? null;
}

export type BankDedupRoute =
  | { route: "ownership_conflict" }
  | {
      route: "attach";
      candidate: BankDedupCandidate;
      rule: BankAttachmentRule;
    }
  | {
      route: "continue";
      ambiguous: readonly BankDedupCandidate[] | null;
    };

/**
 * Resolves the post-dedup routing decision: enforces `requireHistoricalAttach`
 * (blocking non-attach or unresolved historical bindings as
 * `ownership_conflict`), applies proven 1:1 attaches, and runs Tier 1 fungible
 * duplicate settlement on ambiguous sets.
 */
export function resolveBankDedupRoute(input: {
  dedup: ReturnType<typeof evaluateBankDedup>;
  requireHistoricalAttach?: boolean;
  hasUnresolvedHistory?: boolean;
  fungibleRow: FungibleDuplicateRow;
  ownerId: string;
  peers: readonly BankDedupPeer[];
}): BankDedupRoute {
  if (input.requireHistoricalAttach) {
    if (input.dedup.kind !== "attach" || input.hasUnresolvedHistory) {
      return { route: "ownership_conflict" };
    }
  }

  if (input.dedup.kind === "attach") {
    return {
      route: "attach",
      candidate: input.dedup.candidate,
      rule: input.dedup.rule,
    };
  }

  let ambiguous =
    input.dedup.kind === "ambiguous" ? input.dedup.candidates : null;
  if (ambiguous) {
    const fungible = settleFungibleDuplicate({
      row: input.fungibleRow,
      ownerId: input.ownerId,
      candidates: ambiguous,
      peers: input.peers,
    });
    if (fungible.kind === "attach") {
      return {
        route: "attach",
        candidate: fungible.candidate,
        rule: "fungible_snapshot_match",
      };
    }
    if (fungible.kind === "create_distinct") ambiguous = null;
  }

  return { route: "continue", ambiguous };
}

export type DuplicateJudgeVerdict = {
  verdict: "attach" | "distinct" | "uncertain";
  targetTransactionId: string | null;
  confidence: number;
  rationale: string;
};

/** The stored AI recommendation on a NeedsYou card. */
export type BankCardSuggestion = {
  actionId: string;
  confidence: number;
  rationale: string;
  proposedRule?: unknown;
};

export type AmbiguousDuplicateDecision =
  | {
      kind: "attach";
      candidate: BankDedupCandidate;
      rule: "ai_duplicate_judge" | "book_always_fallback";
    }
  | {
      kind: "create";
      existenceTier: FinancialTransactionProofTier;
    }
  | {
      kind: "ask";
      suggestion: BankCardSuggestion | null;
    };

/** Finds the candidate targeted by an `"attach"` duplicate judge verdict. */
export function findDuplicateAttachTarget(
  verdict: DuplicateJudgeVerdict | null,
  candidates: readonly BankDedupCandidate[],
): BankDedupCandidate | undefined {
  return verdict?.verdict === "attach"
    ? candidates.find(
        (candidate) => candidate.id === verdict.targetTransactionId,
      )
    : undefined;
}

/**
 * Settles an ambiguous duplicate after Tier 1 fungible matching did not decide:
 * 1. An `"attach"` verdict admitted by `isDuplicateAttachAllowed` links as
 *    `ai_duplicate_judge`.
 * 2. A confident `"distinct"` verdict under the spending cap books at
 *    `existenceTier: "inferred"`.
 * 3. Under `bookAlways`, attaches only to a cross-source fungible twin (never
 *    collapsing same-source rows); otherwise books as `inferred` when all
 *    candidates are owned exclusively by the row's own source, or `assumed`
 *    when an unmatched cross-source or unowned candidate remains.
 * 4. Otherwise opens the record's duplicate card with any actionable model
 *    suggestion.
 */
export function decideAmbiguousDuplicateSettlement(input: {
  row: FungibleDuplicateRow;
  effectiveAmount: bigint;
  candidates: readonly BankDedupCandidate[];
  verdict: DuplicateJudgeVerdict | null;
  sameAmountCountOnAccountIn30d?: number;
  bookAlways: boolean;
}): AmbiguousDuplicateDecision {
  const { row, effectiveAmount, candidates, verdict } = input;
  const target = findDuplicateAttachTarget(verdict, candidates);
  if (
    target &&
    verdict &&
    input.sameAmountCountOnAccountIn30d !== undefined &&
    isDuplicateAttachAllowed({
      confidence: verdict.confidence,
      sameAmountCountOnAccountIn30d: input.sameAmountCountOnAccountIn30d,
      sameMerchantAndAmount:
        fungibleMerchantKey(row.merchant, row.rawDescription) ===
        fungibleMerchantKey(target.merchant, target.rawDescription),
      crossSource: !target.owners.some((owner) => owner.source === row.source),
    })
  ) {
    return { kind: "attach", candidate: target, rule: "ai_duplicate_judge" };
  }
  if (
    verdict?.verdict === "distinct" &&
    isAutoApplyEligible({
      confidence: verdict.confidence,
      absAmountMinor: effectiveAmount,
      kind: "duplicate_distinct",
    })
  ) {
    return { kind: "create", existenceTier: "inferred" };
  }
  if (input.bookAlways) {
    // Only a cross-source twin may absorb the row: two same-source rows are
    // two real charges until a gate-admitted verdict or a member says not.
    const closest = closestFungibleCandidate(row, candidates);
    if (closest && !closest.owners.some((o) => o.source === row.source)) {
      return {
        kind: "attach",
        candidate: closest,
        rule: "book_always_fallback",
      };
    }
    // Same-source twins alone are separate charges in one export (two
    // transit taps): the row keeps its kind's tier. An unmatched cross-source
    // candidate leaves its existence a guess.
    const sameSourceOnly = candidates.every(
      (candidate) =>
        candidate.owners.length > 0 &&
        candidate.owners.every((owner) => owner.source === row.source),
    );
    return {
      kind: "create",
      existenceTier: sameSourceOnly ? "inferred" : "assumed",
    };
  }
  return {
    kind: "ask",
    suggestion:
      verdict && (target || verdict.verdict === "distinct")
        ? {
            actionId: target ? `same:${target.id}` : "distinct",
            confidence: verdict.confidence,
            rationale: verdict.rationale,
          }
        : null,
  };
}

export type BankCreateKind =
  | { kind: "create"; transactionKind: FinancialTransactionKind }
  | { kind: "hold"; reason: "unclassified_statement_kind" };

export type BankCreatePlan = {
  createKind: BankCreateKind;
  /** How firmly the kind is known; the booking is stamped with it. */
  proofTier: FinancialTransactionProofTier;
  /** Who chose the kind when it was not a member or the category rules. */
  kindSource: string | null;
  notes: string | null;
  /** Payment-app Vendor override for person P2P rows so a person never becomes a Vendor. */
  merchantOverride?: string | null;
  /** Optional spending category UUID from a matching StandingRule. */
  spendingCategoryId?: string | null;
};

/** The weaker of two proof tiers. */
export function weakerProofTier(
  left: FinancialTransactionProofTier,
  right: FinancialTransactionProofTier,
): FinancialTransactionProofTier {
  return PROOF_TIER_RANK[left] <= PROOF_TIER_RANK[right] ? left : right;
}

/**
 * The kind a new bank transaction is created with, or a hold when only the
 * amount's sign spoke to it and no member chose or allowed a kind.
 */
export function decideBankCreateKind(input: {
  /** A member's `kind` Decision for this row. */
  explicitKind: FinancialTransactionKind | null;
  /** Cubby convention: positive is money out of the account. */
  amountMinor: bigint;
  sourceCategory: string | null;
  rawDescription: string;
  merchant: string | null;
  accountKind: FinancialAccountIdentity["kind"];
  movementClass: StatementEffectiveMovement["movementClass"];
  historyKind: FinancialTransactionKind | "mixed" | null;
  transfer: ReturnType<typeof ownAccountNamed>;
  options?: {
    kindHint?: FinancialTransactionKind | null;
    counterpartyHint?: "person" | "business" | null;
    allowSignKind?: boolean;
  };
}): BankCreateKind {
  if (input.explicitKind) {
    return { kind: "create", transactionKind: input.explicitKind };
  }
  const ruleResult = statementTransactionKind({
    amountMinor: input.amountMinor,
    sourceCategory: input.sourceCategory,
    rawDescription: input.rawDescription,
    merchant: input.merchant,
    accountKind: input.accountKind,
    movementClass: input.movementClass,
  });
  const kindOutcome = decideStatementKind({
    amountMinor: input.amountMinor,
    votes: {
      rule: ruleResult.kindSource === "rule" ? ruleResult.kind : null,
      label: input.options?.kindHint ?? null,
      history: input.historyKind,
    },
    counterparty: {
      label: input.options?.counterpartyHint ?? null,
      history: null,
      storedValue: input.accountKind === "stored_value",
    },
    transfer: input.transfer,
    descriptor: {
      rawDescription: input.rawDescription,
      merchant: input.merchant,
    },
  });
  if (
    kindOutcome.kindSource === "sign" &&
    !input.options?.kindHint &&
    !input.options?.allowSignKind
  ) {
    return { kind: "hold", reason: "unclassified_statement_kind" };
  }
  return { kind: "create", transactionKind: kindOutcome.kind };
}

/**
 * Evaluates high-precedence base create plans that settle without reading
 * merchant history:
 * 1. Explicit member `assignment:kind` Decision (`member_pinned`)
 * 2. Matched active finance `StandingRule` with `outcome.kind` (`inferred`,
 *    returning any `spendingCategoryShortcode` for the repo to resolve)
 * 3. Automatic stored-value payment-app counterparty matching another
 *    household member (`account_transfer`, `proven`, keeping `merchantOverride`
 *    on the payment app)
 * Returns null when classification must proceed to transfer/category/history
 * rules.
 */
export function resolvePriorityBankCreatePlan(input: {
  decisions: readonly BankDecisionRecord[];
  rule: StandingRuleRecord | null;
  record: { merchant: string | null };
  observationDescription: string;
  effectiveAmount: bigint;
  resolvedAccount: BankAccountPolicyInfo;
  accounts: readonly BankAccountPolicyInfo[];
  movementClass: StatementEffectiveMovement["movementClass"];
  kindHint?: FinancialTransactionKind | null;
  allowSignKind?: boolean;
}):
  | (BankCreatePlan & {
      createKind: { kind: "create"; transactionKind: FinancialTransactionKind };
      spendingCategoryShortcode?: FinanceRuleOutcome["spendingCategoryId"];
    })
  | null {
  const kindDecision = latestDecision(input.decisions, "assignment", "kind");
  const explicitKind =
    kindDecision?.kind === "set"
      ? financialTransactionKind.safeParse(kindDecision.value)
      : null;
  if (
    explicitKind?.success &&
    !hasKindSignViolation(explicitKind.data, input.effectiveAmount)
  ) {
    return {
      createKind: { kind: "create", transactionKind: explicitKind.data },
      proofTier: "member_pinned",
      kindSource: null,
      notes: null,
    };
  }

  const ruleOutcome =
    input.rule?.outcome.domain === "finance" ? input.rule.outcome : null;
  const ruleKind = ruleOutcome?.kind ?? null;
  if (
    input.rule &&
    ruleKind &&
    !hasKindSignViolation(ruleKind, input.effectiveAmount)
  ) {
    return {
      createKind: { kind: "create", transactionKind: ruleKind },
      proofTier: "inferred",
      kindSource: `standing_rule:${input.rule.shortcode}`,
      notes: null,
      spendingCategoryShortcode: ruleOutcome?.spendingCategoryId ?? null,
    };
  }

  if (
    !input.kindHint &&
    !input.allowSignKind &&
    input.movementClass === "standard"
  ) {
    const names = bankAccountNames(input.resolvedAccount);
    const p2pApp = isStoredValueP2pAccount({
      kind: input.resolvedAccount.identity.kind,
      names,
    })
      ? paymentAppVendorName(names)
      : null;
    if (p2pApp) {
      const members = otherHouseholdMemberNames(
        input.accounts,
        input.resolvedAccount,
      );
      const memberMatch = matchHouseholdMemberP2p({
        merchant: input.record.merchant,
        rawDescription: input.observationDescription,
        memberFullNames: members.fullNames,
        memberShortNames: members.shortNames,
      });
      if (memberMatch) {
        return {
          createKind: { kind: "create", transactionKind: "account_transfer" },
          proofTier: "proven",
          kindSource: "p2p_member_match",
          notes: memberMatch.memo
            ? `${memberMatch.memberName} — ${memberMatch.memo}`
            : null,
          merchantOverride: p2pApp,
        };
      }
    }
  }

  return null;
}

/**
 * Evaluates the base create plan using own-account transfer detection,
 * statement category/descriptor rules, and merchant history.
 */
export function resolveCategoryBankCreatePlan(input: {
  record: { merchant: string | null; sourceCategory: string | null };
  observationDescription: string;
  effectiveAmount: bigint;
  movementClass: StatementEffectiveMovement["movementClass"];
  resolvedAccount: BankAccountPolicyInfo;
  accounts: readonly BankAccountPolicyInfo[];
  historyKind: FinancialTransactionKind | "mixed" | null;
  options?: {
    kindHint?: FinancialTransactionKind | null;
    counterpartyHint?: "person" | "business" | null;
    allowSignKind?: boolean;
  };
}): BankCreatePlan {
  const { record, resolvedAccount, accounts, observationDescription } = input;
  const ownAccounts: OwnAccount[] = accounts.map((acc) => ({
    id: acc.id,
    kind: acc.identity.kind,
    names: [
      acc.name,
      acc.vendorName ?? "",
      ...(acc.vendorAliases ?? []),
      ...acc.sourceAliases.map((a) => a.alias),
    ],
    ledgerPartyId: acc.ledgerPartyId,
  }));
  const selfOwn = ownAccounts.find((a) => a.id === resolvedAccount.id);
  const transferMove = selfOwn
    ? ownAccountNamed(
        `${observationDescription} ${record.merchant ?? ""}`,
        selfOwn,
        ownAccounts,
      )
    : null;
  return {
    createKind: decideBankCreateKind({
      explicitKind: null,
      amountMinor: input.effectiveAmount,
      sourceCategory: record.sourceCategory,
      rawDescription: observationDescription,
      merchant: record.merchant,
      accountKind: resolvedAccount.identity.kind,
      movementClass: input.movementClass,
      historyKind: input.historyKind,
      transfer: transferMove,
      options: input.options,
    }),
    // A caller's kind or a member's go-ahead pins it; otherwise the category
    // rules, loan movement or unanimous merchant history proved it.
    proofTier:
      input.options?.kindHint || input.options?.allowSignKind
        ? "member_pinned"
        : "proven",
    kindSource: null,
    notes: null,
  };
}

/** The StandingRule a confident kind answer proposes for its descriptor. */
function proposedKindRule(
  answer: TriageStatementKind,
  input: {
    accountId: string;
    direction: "inflow" | "outflow";
    kind: FinancialTransactionKind;
  },
) {
  const pattern = answer.suggestedRulePattern?.trim().slice(0, 200);
  return pattern
    ? {
        label: `${pattern} → ${input.kind.replaceAll("_", " ")}`.slice(0, 200),
        match: {
          domain: "finance" as const,
          accountId: input.accountId,
          direction: input.direction,
          field: "descriptor" as const,
          patternKind: "contains" as const,
          pattern,
        },
        outcome: { domain: "finance" as const, kind: input.kind },
      }
    : null;
}

export type BankTriageOutcome =
  | { kind: "no_answer" }
  | { kind: "plan"; plan: BankCreatePlan }
  | {
      kind: "hold";
      suggestedKind: FinancialTransactionKind | null;
      suggestion: Omit<BankCardSuggestion, "actionId">;
      metadata?: Record<string, unknown>;
    };

/**
 * Translates a payment-app counterparty classification into a booking plan or
 * triage hold, preserving the payment-app Vendor override on person rows.
 */
export function resolveP2pTriageOutcome(input: {
  amountMinor: bigint;
  p2pApp: PaymentAppVendorName;
  classification: (P2pClassification & { rationale: string }) | null;
}): BankTriageOutcome {
  const { classification } = input;
  if (!classification) return { kind: "no_answer" };
  const plan = planP2pBooking({
    amountMinor: input.amountMinor,
    vendorName: input.p2pApp,
    passThrough: false,
    classification,
  });
  if (plan.kind === "hold_for_review") {
    return {
      kind: "hold",
      suggestedKind: plan.recommendation?.transactionKind ?? null,
      suggestion: {
        confidence: classification.confidence,
        rationale: classification.rationale,
      },
      metadata: { p2pPlan: plan },
    };
  }
  if (plan.kind === "pass_through_ignore") return { kind: "no_answer" };
  return {
    kind: "plan",
    plan: {
      createKind: { kind: "create", transactionKind: plan.transactionKind },
      proofTier: "inferred",
      kindSource: `p2p_triage:${plan.kind}`,
      notes:
        plan.kind === "person_settle_up_expense"
          ? plan.expenseName
          : plan.kind === "person_reimbursement_credit"
            ? plan.name
            : null,
      merchantOverride:
        plan.kind === "person_settle_up_expense"
          ? plan.vendorName
          : plan.kind === "person_reimbursement_credit"
            ? plan.settleUpVendorName
            : null,
    },
  };
}

/**
 * Translates a model statement-kind answer into an auto-applied `inferred`
 * booking plan or a triage hold carrying the suggestion and proposed rule.
 */
export function resolveStatementKindTriageOutcome(input: {
  answer: TriageStatementKind | null;
  effectiveAmount: bigint;
  bookAlways: boolean;
  accountShortcode: string;
  direction: "inflow" | "outflow";
}): BankTriageOutcome {
  const { answer } = input;
  if (!answer) return { kind: "no_answer" };
  const rawKind = answer.kind === "uncertain" ? null : answer.kind;
  const suggestedKind =
    rawKind && !hasKindSignViolation(rawKind, input.effectiveAmount)
      ? rawKind
      : null;
  if (
    suggestedKind &&
    isAutoApplyEligible({
      confidence: answer.confidence,
      absAmountMinor: input.effectiveAmount,
      kind: suggestedKind,
      // Book-always books a confident answer at any size; the amount cap
      // only decides whether a member must look first.
      allowAnyAmount: input.bookAlways,
    })
  ) {
    return {
      kind: "plan",
      plan: {
        createKind: { kind: "create", transactionKind: suggestedKind },
        proofTier: "inferred",
        kindSource: "ai_triage",
        notes: null,
      },
    };
  }
  return {
    kind: "hold",
    suggestedKind,
    suggestion: {
      confidence: answer.confidence,
      rationale: answer.rationale,
      ...(suggestedKind && {
        proposedRule: proposedKindRule(answer, {
          accountId: input.accountShortcode,
          direction: input.direction,
          kind: suggestedKind,
        }),
      }),
    },
  };
}

/** Account kinds whose unexplained outflows book as spending. */
const ASSUMED_SPENDING_ACCOUNT_KINDS = new Set<
  FinancialAccountIdentity["kind"]
>(["credit_card", "bank_account", "stored_value", "cash"]);

/**
 * The safest kind for a row nothing could classify: `other` for a loan
 * movement (never spending) or on a payment app (its merchant stays the app,
 * never a person); spending for an outflow on a spending account so totals
 * never under-count, else `other`; a refund for a card inflow at a merchant
 * it bought from, else `other`.
 */
export function assumedFallbackKind(input: {
  p2pApp: PaymentAppVendorName | null;
  /** Cubby convention: positive is money out of the account. */
  effectiveAmount: bigint;
  accountKind: FinancialAccountIdentity["kind"];
  /** The row moves a loan balance (escrow, principal, payoff). */
  loanMovement: boolean;
  /** An earlier purchase at the row's merchant that this inflow could refund. */
  hasPriorMerchantPurchase: boolean;
}): FinancialTransactionKind {
  if (input.loanMovement || input.p2pApp) return "other";
  if (input.effectiveAmount > 0n) {
    return ASSUMED_SPENDING_ACCOUNT_KINDS.has(input.accountKind)
      ? "purchase"
      : "other";
  }
  return input.accountKind === "credit_card" && input.hasPriorMerchantPurchase
    ? "refund"
    : "other";
}

/**
 * Whether book-always fallback must check for a prior purchase at the merchant
 * (only non-loan, non-P2P credit-card inflows can fall back to `refund`).
 */
export function needsPriorMerchantPurchaseForFallback(input: {
  effectiveAmount: bigint;
  accountKind: FinancialAccountIdentity["kind"];
  movementClass: StatementEffectiveMovement["movementClass"];
  p2pApp: PaymentAppVendorName | null;
}): boolean {
  return (
    input.effectiveAmount < 0n &&
    input.accountKind === "credit_card" &&
    input.movementClass === "standard" &&
    !input.p2pApp
  );
}

/**
 * Builds the `assumed` fallback booking plan for `bookAlways` when rules and
 * fast-tier triage could not classify the row.
 */
export function planBookAlwaysFallback(input: {
  p2pApp: PaymentAppVendorName | null;
  effectiveAmount: bigint;
  accountKind: FinancialAccountIdentity["kind"];
  movementClass: StatementEffectiveMovement["movementClass"];
  hasPriorMerchantPurchase: boolean;
}): BankCreatePlan & {
  createKind: { kind: "create"; transactionKind: FinancialTransactionKind };
} {
  return {
    createKind: {
      kind: "create",
      transactionKind: assumedFallbackKind({
        p2pApp: input.p2pApp,
        effectiveAmount: input.effectiveAmount,
        accountKind: input.accountKind,
        loanMovement: input.movementClass !== "standard",
        hasPriorMerchantPurchase: input.hasPriorMerchantPurchase,
      }),
    },
    proofTier: "assumed",
    kindSource: "assumed_fallback",
    notes: null,
    ...(input.p2pApp ? { merchantOverride: input.p2pApp } : {}),
  };
}

/**
 * Maps an incoming statement observation and booking plan into the initial
 * status, date fields, and descriptive metadata written on creation.
 */
export function resolveBankCreateFields(input: {
  dateKind: StatementDateKind;
  statementDate: string;
  providerStatus: FinancialTransactionStatus | null;
  merchant: string | null;
  merchantOverride?: string | null;
  observationDescription: string;
  sourceCategory: string | null;
}): {
  status: FinancialTransactionStatus;
  transactionDate: string | null;
  postedDate: string | null;
  merchant: string | null;
  rawDescription: string | null;
  sourceCategory: string | null;
} {
  return {
    status: input.providerStatus ?? "observed",
    transactionDate: input.dateKind === "posted" ? null : input.statementDate,
    postedDate: input.dateKind === "posted" ? input.statementDate : null,
    merchant: input.merchantOverride ?? input.merchant ?? null,
    rawDescription: input.observationDescription || null,
    sourceCategory: input.sourceCategory ?? null,
  };
}
