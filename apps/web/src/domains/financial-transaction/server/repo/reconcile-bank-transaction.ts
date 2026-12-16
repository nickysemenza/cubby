import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { FinancialAccountIdentity } from "@cubby/schemas/financial-account-fields";
import {
  financialTransactionKind,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  financialTransactionProofTier,
  financialTransactionStatus,
  PROOF_TIER_RANK,
  type FinancialTransactionProofTier,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  type FinancialTransactionId,
  type SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "@cubby/schemas/source-occurrence-fields";
import {
  sourceTransactionRecordDisposition,
  type SourceTransactionRecordDispositionReason,
} from "@cubby/schemas/source-transaction-record-fields";
import type { StandingRuleRecord } from "@cubby/schemas/standing-rule";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import {
  promoteBankStatus,
  resolveBankPostedDate,
} from "~/domains/financial-transaction/server/policy/bank-status";
import {
  computeBipartiteCopyMatches,
  isZeroAmountStatementRow,
} from "~/domains/financial-transaction/server/policy/bipartite-dedup";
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
  matchesP2pPassThrough,
  paymentAppVendorName,
  planP2pBooking,
  type PaymentAppVendorName,
} from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/domains/financial-transaction/server/policy/settlement-window";
import {
  canonicalDescriptor,
  deduplicateSourceAliases,
  descriptionAlias,
  externalAlias,
  matchStatementAccount,
  type StatementAccountCandidate,
} from "~/domains/financial-transaction/server/policy/statement-account";
import {
  crossSourceCopyGroup,
  matchesCopyDateAndDescriptor,
  matchesExactTwin,
  renamedAccountCopyGroup,
  renamedCopyStandIns,
  type RenamedCopy,
  type StatementCopy,
} from "~/domains/financial-transaction/server/repo/keyed-historical-attachment";
import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import { isTransferPairKind } from "~/domains/ledger-transfer/server/policy/transfer-kind";
import { matchTransferPair } from "~/domains/ledger-transfer/server/repo/match-transfer-pair";
import {
  dismissNeedsYouByDedupeKey,
  dismissNeedsYouForRecord,
  upsertNeedsYouQuestion,
  type UpsertNeedsYouQuestionInput,
} from "~/domains/needs-you/server/repo/needs-you";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  financeClusterKey,
  matchFinanceStandingRule,
} from "~/domains/standing-rules/server/policy/match-standing-rule";
import {
  loadActiveStandingRules,
  recordStandingRuleHit,
} from "~/domains/standing-rules/server/repo/standing-rules";
import { resolveRawDescription } from "~/domains/transaction-import/server/policy/source-intake-plan";
import { statementProviderAccountId } from "~/domains/transaction-import/server/policy/source-transaction-record-identity";
import {
  statementEffectiveMovement,
  statementLoanInput,
  type StatementEffectiveMovement,
} from "~/domains/transaction-import/server/policy/statement-effective-movement";
import {
  decideStatementKind,
  ownAccountNamed,
  statementTransactionKind,
  type OwnAccount,
} from "~/domains/transaction-import/server/policy/statement-transaction-kind";
import { independentBankEvents } from "~/domains/transaction-import/server/repo/statement-evidence";
import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import {
  duplicateJudgeSubject,
  isAutoApplyEligible,
  p2pCounterpartySubject,
  statementKindSubject,
  type BankTriageBudget,
  type BankTriageJudge,
  type BankTriagePrompts,
  type TriageStatementKind,
} from "~/server/ai/policy/triage-features";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import { entityIdentity } from "~/server/db/retained-tables";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  searchDocument,
  sourceTransactionRecord,
  spendingCategory,
  transactionImport,
  user,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
  needsYouQuestionUrgency,
} from "~/server/db/tables/needs-you";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

const uuidSchema = z.uuid();
const SPENDING_DOWNSTREAM_KINDS = new Set<FinancialTransactionKind>([
  "purchase",
  "fee",
  "refund",
]);

export type BankAttachmentRule =
  | "member_decision"
  | "one_to_one_copy"
  | "legacy_provider_upgrade"
  | "renamed_account_reexport"
  | "historical_evidence_alias"
  | "exact_twin"
  | "unowned_copy"
  | "same_source_reexport"
  | "bipartite_copy"
  | "fungible_snapshot_match"
  | "ai_duplicate_judge"
  | "book_always_fallback";

/**
 * Opt-in model triage for rows no Decision, rule or category settles. A repo
 * never places a model call, so the caller supplies `judge` (the triage
 * funnel's `createBankTriageJudge`) and the `budget` its questions spend
 * from. Answers apply only when confident and under the auto-apply caps; the
 * rest become one `triage_decision` or `duplicate_or_conflict` card carrying
 * the recommendation.
 */
type BankAiTriage = {
  judge: BankTriageJudge;
  budget: BankTriageBudget;
};

export type ReconcileBankTransactionOptions = {
  actor?: ActorContext;
  /** Optional model/caller classification hint when statement category is generic. */
  kindHint?: FinancialTransactionKind | null;
  /** Optional counterparty hint ("person" | "business"). */
  counterpartyHint?: "person" | "business" | null;
  /**
   * A member explicitly booked this row as suggested, so a kind read only from
   * the amount's sign may be created instead of held for review.
   */
  allowSignKind?: boolean;
  /** Skip downstream `matchTransferPair` / `reconcilePurchaseOrder` convergence. */
  skipDownstream?: boolean;
  /**
   * The live account roster from {@link loadLiveEnrichedAccounts}, loaded once
   * by a caller that reconciles many rows in one money-locked transaction.
   */
  preloadedAccounts?: readonly EnrichedAccount[];
  /**
   * Occurrence carries unresolved historical alias bindings: allow only a
   * proven 1:1 attachment that clears every unresolved binding, never creating
   * a new transaction or attaching elsewhere.
   */
  requireHistoricalAttach?: boolean;
  /**
   * Active finance StandingRules, loaded once by a caller that reconciles
   * many rows; read per row otherwise.
   */
  standingRules?: readonly StandingRuleRecord[];
  aiTriage?: BankAiTriage;
  /**
   * The page prefetch from {@link loadBankReconcilePageCache}, shared by every
   * head of one statement history page and kept in step with its writes.
   */
  pageCache?: BankReconcilePageCache;
  /**
   * Book every row: one still held after rules and the fast model tier
   * books at `proofTier: "assumed"` with a safe kind (raising one alert when
   * large or a quiet missing fact when material), and a duplicate the
   * judge cannot settle attaches to its closest fungible twin or books as an
   * assumed new charge. Nothing waits on a member.
   */
  bookAlways?: boolean;
  /**
   * The row arrived through a live provider sync rather than a file export,
   * which ranks a Monarch row above an aggregator CSV (`sourceAuthorityTier`).
   */
  isLiveSync?: boolean;
};

export type ReconcileBankTransactionResult =
  | {
      kind: "skipped";
      reason:
        | "not_current"
        | "rejected"
        | "review_state_not_ready"
        | "accepted_transaction_inactive"
        | "zero_amount"
        | "p2p_pass_through"
        | "standing_rule_ignored";
    }
  | {
      kind: "needs_account";
      sourceRecordId: string;
      clusterKey: string;
      aliasKey: string | null;
    }
  | {
      kind: "needs_review";
      sourceRecordId: string;
      reason: string;
    }
  | {
      kind: "ambiguous_duplicate";
      sourceRecordId: string;
      candidateIds: string[];
    }
  | {
      kind: "attached";
      sourceRecordId: string;
      transactionId: string;
      transactionShortcode: string;
      rule: BankAttachmentRule;
      /** False when `reconcilePurchaseOrder` would be a no-op for the transaction. */
      needsPurchaseReconcile: boolean;
    }
  | {
      kind: "created";
      sourceRecordId: string;
      transactionId: string;
      transactionShortcode: string;
      transactionKind: FinancialTransactionKind;
      proofTier: FinancialTransactionProofTier;
      needsPurchaseReconcile: boolean;
      /**
       * The alerts and missing facts this booking raised. Already open unless
       * the call passed `skipDownstream`; then the caller opens them with
       * {@link openBookingSignals} after its own downstream pass, which would
       * otherwise dismiss them when it allocates the transaction.
       */
      signals: UpsertNeedsYouQuestionInput[];
    }
  | {
      kind: "updated";
      sourceRecordId: string;
      transactionId: string;
      transactionShortcode: string;
      changed: boolean;
      needsPurchaseReconcile: boolean;
    };

export type MergeTwinFinancialTransactionsResult = {
  merged: true;
  keepId: FinancialTransactionId;
  keepShortcode: string;
  loserId: FinancialTransactionId;
  loserShortcode: string;
  repointedAllocations: number;
  repointedSourceRecords: number;
  promotedToPosted: boolean;
  repointedExpenses: number;
};

export type StatementAccountRow = {
  source: string;
  descriptor: string;
  providerAccountId: string | null;
  date: string | null;
};

/**
 * Stable cluster/alias key for a statement account observation.
 * Matches `standingFactKey("statementAccountAlias", ...)` without kernel dependencies.
 */
export function computeObservationAliasKey(row: {
  source: string;
  descriptor: string;
  providerAccountId: string | null;
}): string | null {
  if (row.providerAccountId) {
    return externalAlias(row.source, row.providerAccountId);
  }
  if (row.descriptor.trim().length > 0) {
    return descriptionAlias(row.source, row.descriptor);
  }
  return null;
}

export type BankRecordGuardRecord = {
  id: string;
  eventId: string;
  deletedAt: Date | null;
  disposition: string;
  withdrawnAt: Date | null;
  retiredAt: Date | null;
  supersededByEventId: string | null;
};

export type BankRecordGuardOwner = {
  id: string;
  currentObservationId: string | null;
  disposition: string;
  withdrawnAt: Date | null;
  retiredAt: Date | null;
  supersededByEventId: string | null;
};

/**
 * Strict current-row guard for `SourceTransactionRecord` (ADR 0036).
 * Prevents non-current observations (`current = false`), deleted/withdrawn/retired/
 * superseded rows, and ignored rows from ever opening `"the financial account"` holds.
 */
export function evaluateBankRecordCurrentGuard(input: {
  record: BankRecordGuardRecord | null;
  owner: BankRecordGuardOwner | null;
  effectiveCurrentObservationId: string | null;
  effectiveDisposition: string;
}): { current: true } | { current: false; reason: string } {
  const { record, owner, effectiveCurrentObservationId, effectiveDisposition } =
    input;
  if (!record || !owner) {
    return { current: false, reason: "missing_record" };
  }
  if (record.deletedAt !== null) {
    return { current: false, reason: "deleted" };
  }
  if (record.withdrawnAt !== null || owner.withdrawnAt !== null) {
    return { current: false, reason: "withdrawn" };
  }
  if (record.retiredAt !== null || owner.retiredAt !== null) {
    return { current: false, reason: "retired" };
  }
  if (
    record.supersededByEventId !== null ||
    owner.supersededByEventId !== null
  ) {
    return { current: false, reason: "superseded" };
  }
  if (
    record.disposition !== "open" ||
    owner.disposition !== "open" ||
    effectiveDisposition !== "open"
  ) {
    return { current: false, reason: "not_open" };
  }
  if (
    effectiveCurrentObservationId === null ||
    record.id !== effectiveCurrentObservationId
  ) {
    return { current: false, reason: "not_current_observation" };
  }
  return { current: true };
}

export type BankAccountCandidate = StatementAccountCandidate & {
  id: string;
  shortcode: string;
  name: string;
};

/**
 * Deterministic account resolution order:
 * 1. Latest `Decision` `assignment:accountId`
 * 2. Existing live `FinancialTransaction.accountId`
 * 3. `matchStatementAccount()` alias match (`account_alias`)
 * 4. Stored `SourceTransactionRecord.accountId`
 * 5. `matchStatementAccount()` card last-4 match (`card_last_four`)
 */
export function resolveDeterministicBankAccount<
  A extends BankAccountCandidate,
>(input: {
  decidedAccountIdOrCode: string | null;
  decisionCleared: boolean;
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
  if (input.decisionCleared) {
    return { kind: "unmapped", ambiguousCandidates: [] };
  }
  if (input.decidedAccountIdOrCode !== null) {
    const decided = input.accounts.find(
      (a) =>
        a.id === input.decidedAccountIdOrCode ||
        a.shortcode === input.decidedAccountIdOrCode,
    );
    if (decided) {
      return { kind: "resolved", account: decided, source: "decision" };
    }
    return { kind: "unmapped", ambiguousCandidates: [] };
  }
  if (input.existingTransactionAccountId !== null) {
    const existing = input.accounts.find(
      (a) => a.id === input.existingTransactionAccountId,
    );
    if (existing) {
      return {
        kind: "resolved",
        account: existing,
        source: "existing_transaction",
      };
    }
  }

  const normalizedAccounts = input.accounts.map((account) => ({
    ...account,
    sourceAliases: deduplicateSourceAliases(account.sourceAliases),
  }));
  const match = matchStatementAccount(input.statementRow, normalizedAccounts);
  const resolveOriginal = (matched: A) =>
    input.accounts.find((a) => a.id === matched.id) ?? matched;

  if (match.kind === "matched" && match.rule === "account_alias") {
    return {
      kind: "resolved",
      account: resolveOriginal(match.account),
      source: "account_alias",
    };
  }
  if (input.ownerAccountId !== null) {
    const stored = input.accounts.find((a) => a.id === input.ownerAccountId);
    if (stored) {
      return { kind: "resolved", account: stored, source: "owner_account" };
    }
  }
  if (match.kind === "matched") {
    return {
      kind: "resolved",
      account: resolveOriginal(match.account),
      source: "card_last_four",
    };
  }
  return {
    kind: "unmapped",
    ambiguousCandidates:
      match.kind === "ambiguous" ? match.candidates.map(resolveOriginal) : [],
  };
}

/** A live statement event that already books a candidate transaction. */
type BankDedupOwner = {
  source: string;
  identityKind?: string | null;
  /** The import of its current observation; null when that head is gone. */
  batchId: string | null;
  physicalImportId: string | null;
};

export type BankDedupCandidate = {
  id: string;
  shortcode: string;
  accountId: string;
  amount: bigint;
  status: string;
  postedDate: string | null;
  transactionDate: string | null;
  rawDescription: string | null;
  merchant: string | null;
  owners: readonly BankDedupOwner[];
};

export type BankDedupPeer = {
  occurrenceId: string;
  source: string;
  identityKind: string | null;
  reviewState: string;
  disposition: string;
  statementDate: string;
  providerAmount: bigint;
  rawDescription: string | null;
  merchant: string | null;
  accountDescriptor: string | null;
  batchId: string;
  physicalImportId?: string | null;
  transactionId: string | null;
  onSameAccount: boolean;
  deferredToProviderId: string | null;
};

export type BankDedupInput = {
  owner: {
    id: string;
    source: string;
    identityKind: string | null;
    reviewState: string;
    disposition: string;
  };
  observation: {
    statementDate: string;
    providerAmount: bigint;
    rawDescription: string | null;
    merchant: string | null;
    accountDescriptor: string | null;
    batchId: string;
    physicalImportId: string | null;
  };
  candidates: readonly BankDedupCandidate[];
  peers: readonly BankDedupPeer[];
  sameSourceTargetIds: ReadonlySet<string>;
  independentTargetIds: ReadonlySet<string>;
  acceptedCandidateIds: ReadonlySet<string>;
  historicalTargetIds: ReadonlySet<string>;
  /**
   * The `#2809` strict v1 partner: the one other export of this source that
   * keys the same charge, and the transaction it books, if any.
   */
  legacyProviderPartner: {
    occurrenceId: string;
    transactionId: string | null;
  } | null;
  sameDecisionTxIds: ReadonlySet<string>;
  distinctDecisionTxIds: ReadonlySet<string>;
};

function perSourcePeersValid(
  list: readonly BankDedupPeer[],
  targetId: string,
): boolean {
  const bySource = groupBy(list, (p) => p.source);
  return Object.values(bySource).every((group) => {
    const unbookedInSource = group.filter((p) => !p.transactionId);
    if (unbookedInSource.length === 0) {
      return group.every((p) => p.transactionId === targetId);
    }
    return group.length === 1;
  });
}

function asStatementCopy(
  peer: BankDedupPeer,
): StatementCopy & { accountDescriptor: string | null; bookable: boolean } {
  return {
    occurrenceId: peer.occurrenceId,
    source: peer.source,
    identityKind: peer.identityKind,
    accepted: peer.transactionId !== null,
    statementDate: peer.statementDate,
    providerAmount: peer.providerAmount,
    rawDescription: peer.rawDescription,
    merchant: peer.merchant,
    transactionId: peer.transactionId,
    accountDescriptor: peer.accountDescriptor,
    bookable:
      peer.reviewState === "ready" &&
      peer.disposition === "open" &&
      !peer.deferredToProviderId &&
      peer.onSameAccount,
  };
}

type ExportOf = {
  source: string;
  identityKind?: string | null;
  batchId: string | null;
  physicalImportId: string | null;
};

/**
 * Two rows of one source that one import (or one physical file) may list as
 * separate charges. An unknown import counts as the same one. A `legacy` row
 * (no position) and a `positioned` row are never from the same export even
 * when they share a `physicalImportId`, so the positioned re-import links to
 * the legacy transaction instead of minting a duplicate.
 */
function sameExport(left: ExportOf, right: ExportOf): boolean {
  if (left.source !== right.source) return false;
  const legacyVsPositioned =
    (left.identityKind === "legacy" && right.identityKind === "positioned") ||
    (left.identityKind === "positioned" && right.identityKind === "legacy");
  if (legacyVsPositioned) return false;
  if (left.batchId === null || right.batchId === null) return true;
  if (left.batchId === right.batchId) return true;
  return (
    left.identityKind !== "legacy" &&
    left.physicalImportId !== null &&
    left.physicalImportId === right.physicalImportId
  );
}

/**
 * Export grouping key for bipartite n-to-n matching of identical same-day
 * charges. Live `provider` feeds group by source; `positioned` file exports
 * group by physical import (or batch) so overlapping exports of the same
 * source pair 1:1 while rows at different positions in one file stay separate;
 * `legacy` rows group separately from `positioned` rows so a positioned
 * re-import of the same file links to its legacy transactions.
 */
function bipartiteExportKeyOf(row: ExportOf): string {
  if (row.identityKind === "provider") return row.source;
  if (row.identityKind === "legacy") {
    return `${row.source}:legacy:${row.batchId ?? row.source}`;
  }
  return `${row.source}:positioned:${row.physicalImportId ?? row.batchId ?? row.source}`;
}

/**
 * The rule that attaches this row to the only candidate when every statement
 * export saw exactly one such charge: the row names the candidate's date and
 * descriptor, no export lists the charge twice, and no other open row of the
 * row's own source (bar its strict v1 partner) could be the same charge.
 * Owners from another import of the row's own source make it a re-export;
 * two owners from one import, or one from the row's own import, may be two
 * real purchases and stay for a member. Null without that proof.
 */
function soleStatementCopyRule(
  input: BankDedupInput,
  row: BankDedupCandidate,
  activePeers: readonly BankDedupPeer[],
): BankAttachmentRule | null {
  const { owner, observation } = input;
  if (owner.reviewState !== "ready" || owner.disposition !== "open") {
    return null;
  }
  const partner = input.legacyProviderPartner;
  if (partner?.transactionId && partner.transactionId !== row.id) return null;
  const self = {
    ...observation,
    source: owner.source,
    identityKind: owner.identityKind,
  };
  if (
    row.owners.some(
      (booked, index) =>
        sameExport(booked, self) ||
        row.owners.slice(index + 1).some((other) => sameExport(booked, other)),
    ) ||
    !matchesExactTwin(observation, row)
  ) {
    return null;
  }
  const rivals = activePeers.filter(
    (p) =>
      p.transactionId === null &&
      p.occurrenceId !== partner?.occurrenceId &&
      p.reviewState === "ready" &&
      p.disposition === "open" &&
      p.providerAmount === observation.providerAmount &&
      (p.onSameAccount ||
        (p.source === owner.source &&
          p.accountDescriptor === observation.accountDescriptor)),
  );
  const rivalSources = rivals.map((p) => p.source);
  if (
    rivalSources.includes(owner.source) ||
    new Set(rivalSources).size !== rivalSources.length ||
    row.owners.some((booked) => rivalSources.includes(booked.source))
  ) {
    return null;
  }
  if (row.owners.length === 0) return "unowned_copy";
  return row.owners.some((booked) => booked.source === owner.source)
    ? "same_source_reexport"
    : "one_to_one_copy";
}

/**
 * Pure bank statement deduplication and `#2809` legacy/positioned upgrade
 * evaluator reusing `crossSourceCopyGroup`, `renamedAccountCopyGroup`,
 * `renamedCopyStandIns`, `matchesCopyDateAndDescriptor`, and `matchesExactTwin`.
 *
 * Returns `{ kind: "attach" }` ONLY for proven 1:1 copies/upgrades,
 * `{ kind: "ambiguous" }` for genuine multi-candidate or unproven overlaps,
 * and `{ kind: "create_new" }` when no candidate conflicts.
 */
export function evaluateBankDedup(
  input: BankDedupInput,
):
  | { kind: "attach"; candidate: BankDedupCandidate; rule: BankAttachmentRule }
  | { kind: "ambiguous"; candidates: BankDedupCandidate[] }
  | { kind: "create_new" } {
  const { owner, observation } = input;
  const open = input.candidates.filter(
    (row) =>
      row.status !== "void" &&
      !input.distinctDecisionTxIds.has(row.id) &&
      !input.independentTargetIds.has(row.id),
  );
  if (open.length === 0) return { kind: "create_new" };

  // 1. Explicit member "same" decision.
  const memberSame = open.filter((row) => input.sameDecisionTxIds.has(row.id));
  if (memberSame.length === 1) {
    return {
      kind: "attach",
      candidate: memberSame[0]!,
      rule: "member_decision",
    };
  }
  if (memberSame.length > 1) {
    return { kind: "ambiguous", candidates: memberSame };
  }

  const selfRenamed: RenamedCopy = {
    occurrenceId: owner.id,
    source: owner.source,
    identityKind: owner.identityKind,
    accepted: false,
    statementDate: observation.statementDate,
    providerAmount: observation.providerAmount,
    rawDescription: observation.rawDescription,
    merchant: observation.merchant,
    transactionId: null,
    accountDescriptor: observation.accountDescriptor,
    bookable: owner.disposition === "open" && owner.reviewState === "ready",
  };
  const renamedRows: RenamedCopy[] = input.peers.map(asStatementCopy);
  const renamedGroup = renamedAccountCopyGroup(selfRenamed, renamedRows);
  const renamedTargets = [
    ...new Set(
      (renamedGroup ?? []).flatMap((m) =>
        m.transactionId ? [m.transactionId] : [],
      ),
    ),
  ];
  const standIns = renamedCopyStandIns([selfRenamed, ...renamedRows]);
  const activePeers = input.peers.filter(
    (p) => !p.deferredToProviderId && !standIns.has(p.occurrenceId),
  );

  // 2. Cross-source 1:1 copy group proof.
  const copyGroup = crossSourceCopyGroup(
    selfRenamed,
    activePeers
      .filter(
        (p) =>
          p.reviewState === "ready" &&
          p.disposition === "open" &&
          p.providerAmount === observation.providerAmount &&
          p.onSameAccount,
      )
      .map(asStatementCopy),
  );
  const copyTargets = [
    ...new Set(
      (copyGroup ?? []).flatMap((m) =>
        m.transactionId ? [m.transactionId] : [],
      ),
    ),
  ];
  const copyTarget = copyTargets.length === 1 ? copyTargets[0]! : null;

  const isCopy = (row: BankDedupCandidate): boolean =>
    !input.sameSourceTargetIds.has(row.id) &&
    matchesCopyDateAndDescriptor(observation, row) &&
    (row.id === copyTarget ||
      (activePeers.some(
        (p) => p.transactionId === row.id && p.source !== owner.source,
      ) &&
        activePeers.every(
          (p) =>
            p.reviewState === "ready" &&
            p.providerAmount === observation.providerAmount &&
            (p.transactionId === null || p.transactionId === row.id) &&
            p.source !== owner.source,
        ) &&
        perSourcePeersValid(activePeers, row.id)));

  if (open.length === 1 && isCopy(open[0]!)) {
    return { kind: "attach", candidate: open[0]!, rule: "one_to_one_copy" };
  }
  const copied = open.find((row) => row.id === copyTarget && isCopy(row));
  if (copied) {
    return { kind: "attach", candidate: copied, rule: "one_to_one_copy" };
  }

  // 2b. n-to-n identical charges (same account, day and amount) that every
  // export lists equally often pair 1:1 instead of asking n² questions.
  const selfExport: ExportOf = {
    source: owner.source,
    identityKind: owner.identityKind,
    batchId: observation.batchId,
    physicalImportId: observation.physicalImportId,
  };
  const bipartite = computeBipartiteCopyMatches(
    {
      occurrenceId: owner.id,
      source: bipartiteExportKeyOf(selfExport),
      statementDate: observation.statementDate,
      providerAmount: observation.providerAmount,
      transactionId: null,
    },
    activePeers.flatMap((p) =>
      p.reviewState === "ready" && p.disposition === "open" && p.onSameAccount
        ? [
            {
              occurrenceId: p.occurrenceId,
              source: bipartiteExportKeyOf({
                source: p.source,
                identityKind: p.identityKind,
                batchId: p.batchId,
                physicalImportId: p.physicalImportId ?? null,
              }),
              statementDate: p.statementDate,
              providerAmount: p.providerAmount,
              transactionId: p.transactionId,
            },
          ]
        : [],
    ),
  );
  const paired =
    bipartite.kind === "matched"
      ? open.find(
          (row) =>
            row.id === bipartite.transactionId &&
            !row.owners.some((booked) => sameExport(booked, selfExport)) &&
            matchesCopyDateAndDescriptor(observation, row),
        )
      : undefined;
  if (paired) {
    return { kind: "attach", candidate: paired, rule: "bipartite_copy" };
  }

  // 3. `#2809` legacy/positioned <-> provider unique v1 alias upgrade.
  const partnerTxId = input.legacyProviderPartner?.transactionId ?? null;
  if (partnerTxId) {
    const partnerTarget = open.find((row) => row.id === partnerTxId);
    if (partnerTarget) {
      return {
        kind: "attach",
        candidate: partnerTarget,
        rule: "legacy_provider_upgrade",
      };
    }
  }

  // 4. Same-source renamed-account re-export proof.
  const isRenamedAccountReexport = (row: BankDedupCandidate): boolean => {
    if (renamedTargets.length === 1 && renamedTargets[0] === row.id) {
      return true;
    }
    if (
      (owner.identityKind !== "legacy" &&
        owner.identityKind !== "positioned") ||
      owner.reviewState !== "ready" ||
      owner.disposition !== "open"
    ) {
      return false;
    }
    const ownNorm = canonicalDescriptor(observation.rawDescription ?? "");
    if (!ownNorm.length) return false;
    const sameDaySameSource = input.peers.filter(
      (p) =>
        p.source === owner.source &&
        p.statementDate === observation.statementDate &&
        p.providerAmount === observation.providerAmount,
    );
    if (sameDaySameSource.length !== 1) return false;
    const [peer] = sameDaySameSource;
    return (
      !!peer &&
      peer.transactionId === row.id &&
      peer.reviewState === "ready" &&
      peer.disposition === "open" &&
      peer.batchId !== observation.batchId &&
      peer.accountDescriptor !== observation.accountDescriptor &&
      canonicalDescriptor(peer.rawDescription ?? "") === ownNorm
    );
  };

  const renamed = open.filter(isRenamedAccountReexport);
  if (
    renamed.length === 1 &&
    (open.length === 1 || renamedTargets.includes(renamed[0]!.id))
  ) {
    return {
      kind: "attach",
      candidate: renamed[0]!,
      rule: "renamed_account_reexport",
    };
  }

  // 5. Unique direct historical FinancialEvidenceAlias match.
  if (input.historicalTargetIds.size === 1 && owner.reviewState === "ready") {
    const [historicalId] = input.historicalTargetIds;
    if (historicalId && !input.sameSourceTargetIds.has(historicalId)) {
      const historical = open.find((row) => row.id === historicalId);
      if (historical) {
        return {
          kind: "attach",
          candidate: historical,
          rule: "historical_evidence_alias",
        };
      }
    }
  }

  // 6. Exact twin (manual/legacy unowned transaction matching exact date & descriptor).
  const twins = open.filter((row) => matchesExactTwin(observation, row));
  if (twins.length === 1) {
    const twin = twins[0]!;
    const claimed =
      input.acceptedCandidateIds.has(twin.id) ||
      input.sameSourceTargetIds.has(twin.id) ||
      input.peers.some((p) => p.transactionId === twin.id);
    const copyIds = new Set((copyGroup ?? []).map((m) => m.occurrenceId));
    const contestedByPeer = activePeers.some(
      (p) =>
        !p.transactionId &&
        !copyIds.has(p.occurrenceId) &&
        p.providerAmount === observation.providerAmount &&
        matchesExactTwin(p, twin),
    );
    if (!claimed && !contestedByPeer) {
      return { kind: "attach", candidate: twin, rule: "exact_twin" };
    }
  }

  // 7. Sole statement copy of the one candidate.
  const soleRule =
    open.length === 1
      ? soleStatementCopyRule(input, open[0]!, activePeers)
      : null;
  if (soleRule) {
    return { kind: "attach", candidate: open[0]!, rule: soleRule };
  }

  // Remaining open candidates could not be proven 1:1 -> ask member via NeedsYouQuestion.
  return { kind: "ambiguous", candidates: open };
}

export type TwinMergeValidationInput = {
  keeper: {
    id: string;
    accountId: string;
    amount: bigint;
    kind: string;
    ledgerTransferId: string | null;
    deletedAt: Date | null;
  };
  loser: {
    id: string;
    accountId: string;
    amount: bigint;
    kind: string;
    ledgerTransferId: string | null;
    deletedAt: Date | null;
  };
  keeperAllocationCount: number;
  loserAllocationCount: number;
};

export type TwinMergeValidationOptions = {
  /**
   * Member-confirmed merges reconcile both sides' allocations (same-Purchase
   * dedupe or safe Purchase fold) in the same money-locked transaction before
   * delegating to the twin merge core.
   */
  allowBothAllocated?: boolean;
  /**
   * Member-confirmed merges repoint compatible LedgerTransfer evidence from
   * loser to keeper (or preserve keeper's transfer) in the same transaction,
   * refusing only when keeper and loser evidence different transfers.
   */
  allowTransferEvidence?: boolean;
  /**
   * Used by the twin merge core after member-confirmed merge has already
   * cleared/repointed the loser's transfer link onto the keeper.
   */
  allowKeeperTransferEvidence?: boolean;
};

/**
 * Pure validation for `#2655` direct twin FinancialTransaction merge.
 * Requires two distinct live transactions on the same account with identical
 * movement and kind, outside any LedgerTransfer, and at most one side holding
 * live spending allocations (unless explicitly relaxed by a member-confirmed
 * merge that reconciles those edges in the same money-locked transaction).
 */
export function validateTwinTransactionMerge(
  input: TwinMergeValidationInput,
  options: TwinMergeValidationOptions = {},
):
  | { ok: true }
  | {
      ok: false;
      code: "MERGE_SELF_REFERENCE" | "CONSTRAINT_VIOLATION";
      message: string;
    } {
  const { keeper, loser } = input;
  if (keeper.id === loser.id) {
    return {
      ok: false,
      code: "MERGE_SELF_REFERENCE",
      message: "Cannot merge a financial transaction into itself.",
    };
  }
  if (keeper.deletedAt !== null || loser.deletedAt !== null) {
    return {
      ok: false,
      code: "CONSTRAINT_VIOLATION",
      message: "Both financial transactions must be live to merge.",
    };
  }
  const transferBlocked = options.allowTransferEvidence
    ? false
    : options.allowKeeperTransferEvidence
      ? loser.ledgerTransferId !== null
      : keeper.ledgerTransferId !== null || loser.ledgerTransferId !== null;
  if (transferBlocked) {
    return {
      ok: false,
      code: "CONSTRAINT_VIOLATION",
      message:
        "Cannot merge transactions linked to a transfer pair; unlink the transfer first.",
    };
  }
  if (
    keeper.accountId !== loser.accountId ||
    keeper.amount !== loser.amount ||
    keeper.kind !== loser.kind
  ) {
    return {
      ok: false,
      code: "CONSTRAINT_VIOLATION",
      message:
        "Twin transaction merge requires the same account, movement amount, and kind.",
    };
  }
  if (
    !options.allowBothAllocated &&
    input.keeperAllocationCount > 0 &&
    input.loserAllocationCount > 0
  ) {
    return {
      ok: false,
      code: "CONSTRAINT_VIOLATION",
      message:
        "Both transactions already hold spending allocations; reconcile them before merging.",
    };
  }
  return { ok: true };
}

export type EnrichedAccount = typeof financialAccount.$inferSelect & {
  ledgerParty: typeof ledgerParty.$inferSelect | null;
  /** Full name of the user backing `ledgerParty` when it is a household member. */
  ledgerPartyFullName?: string | null;
  vendorName: string | null;
  vendorAliases: string[] | null;
  institutions: string[];
};

/** Live accounts with their ledger party and issuing institution names. */
export async function loadLiveEnrichedAccounts(
  tx: Database,
): Promise<EnrichedAccount[]> {
  const q = repositoryQueries(tx);
  const accounts = await q
    .select()
    .from(financialAccount)
    .where(notDeleted(financialAccount));

  const vendorIds = [
    ...new Set(
      accounts
        .map((a) => a.providerVendorId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];
  const partyIds = [
    ...new Set(
      accounts
        .map((a) => a.ledgerPartyId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];
  const [vendors, parties] = await Promise.all([
    vendorIds.length > 0
      ? q
          .select()
          .from(vendor)
          .where(and(inArray(vendor.id, vendorIds), notDeleted(vendor)))
      : Promise.resolve([]),
    partyIds.length > 0
      ? q
          .select()
          .from(ledgerParty)
          .where(
            and(inArray(ledgerParty.id, partyIds), notDeleted(ledgerParty)),
          )
      : Promise.resolve([]),
  ]);
  const userIds = [
    ...new Set(
      parties
        .map((p) => p.userId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];
  const users =
    userIds.length > 0
      ? await q
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(inArray(user.id, userIds))
      : [];
  const userNameById = new Map(users.map((u) => [u.id, u.name]));
  const vendorById = new Map(vendors.map((v) => [v.id, v]));
  const partyById = new Map(parties.map((p) => [p.id, p]));

  return accounts.map((row) => {
    const issuer = row.providerVendorId
      ? (vendorById.get(row.providerVendorId) ?? null)
      : null;
    const party = row.ledgerPartyId
      ? (partyById.get(row.ledgerPartyId) ?? null)
      : null;
    return {
      ...row,
      ledgerParty: party,
      ledgerPartyFullName: party?.userId
        ? (userNameById.get(party.userId) ?? null)
        : null,
      vendorName: row.identity.kind === "loan" ? (issuer?.name ?? null) : null,
      vendorAliases:
        row.identity.kind === "loan" ? (issuer?.aliases ?? null) : null,
      institutions: issuer ? [issuer.name, ...issuer.aliases] : [],
    };
  });
}

function latestDecision(
  rows: readonly (typeof decision.$inferSelect)[],
  channel: string,
  slot: string,
): typeof decision.$inferSelect | undefined {
  return rows.find((d) => d.channel === channel && d.slot === slot);
}

async function loadLegacyProviderPartner(
  tx: Database,
  owner: typeof sourceTransactionRecord.$inferSelect,
): Promise<BankDedupInput["legacyProviderPartner"]> {
  const isLegacy =
    owner.identityKind === sourceOccurrenceIdentityKind.enum.legacy ||
    owner.identityKind === sourceOccurrenceIdentityKind.enum.positioned;
  const isProvider =
    owner.identityKind === sourceOccurrenceIdentityKind.enum.provider;
  if (!isLegacy && !isProvider) return null;

  const q = repositoryQueries(tx);
  const { rows } = await q.execute<{
    partnerId: string;
    partnerTxId: string | null;
  }>(sql`
    WITH scope_obs AS (
      SELECT r.id AS "observationId"
      FROM "SourceTransactionRecord" r
      WHERE r."eventId" = ${owner.id}::uuid
        AND ${notDeleted("r")}
    ),
    -- UNION, not OR: each arm keeps its own alias index instead of a seq scan.
    v1_keys AS (
      SELECT a.source, a.value
      FROM "FinancialEvidenceAlias" a
      WHERE a."eventId" = ${owner.id}::uuid
        AND ${notDeleted("a")}
        AND a.value LIKE 'v1:%'
      UNION
      SELECT a.source, a.value
      FROM scope_obs s
      JOIN "FinancialEvidenceAlias" a ON a."observationId" = s."observationId"
      WHERE ${notDeleted("a")}
        AND a.value LIKE 'v1:%'
    ),
    v1_members AS (
      SELECT DISTINCT
        k.source,
        k.value,
        m.id AS "occurrenceId",
        m."identityKind",
        m."reviewState",
        m."acceptedTransactionId",
        m_head."amountMinor"
      FROM v1_keys k
      JOIN "FinancialEvidenceAlias" a
        ON a.source = k.source
       AND a.value = k.value
       AND ${notDeleted("a")}
      LEFT JOIN "SourceTransactionRecord" r
        ON r.id = a."observationId"
       AND ${notDeleted("r")}
      -- includes-deleted: anchor event lifecycle uses retiredAt
      JOIN "SourceTransactionRecord" m
        ON m.id = COALESCE(a."eventId", r."eventId")
       AND m.id = m."eventId"
       AND m.source = k.source
       AND m."retiredAt" IS NULL
       AND m."withdrawnAt" IS NULL
       AND m."supersededByEventId" IS NULL
       AND m.disposition = ${sqlEnumConstant(sourceTransactionRecordDisposition, "open")}
      JOIN "SourceTransactionRecord" m_head
        ON m_head.id = m."currentObservationId"
       AND ${notDeleted("m_head")}
    ),
    strict_pairs AS (
      SELECT
        min(CASE WHEN "occurrenceId" <> ${owner.id}::uuid THEN "occurrenceId"::text END) AS "partnerId",
        min(CASE WHEN "occurrenceId" <> ${owner.id}::uuid THEN "acceptedTransactionId"::text END) AS "partnerTxId"
      FROM v1_members
      GROUP BY source, value
      HAVING count(*) = 2
         AND count(*) FILTER (WHERE "occurrenceId" = ${owner.id}::uuid AND "reviewState" = ${sqlEnumConstant(sourceOccurrenceReviewState, "ready")}) = 1
         AND count(*) FILTER (WHERE "identityKind" IN (${sqlEnumConstant(sourceOccurrenceIdentityKind, "legacy")}, ${sqlEnumConstant(sourceOccurrenceIdentityKind, "positioned")}) AND "reviewState" = ${sqlEnumConstant(sourceOccurrenceReviewState, "ready")}) = 1
         AND count(*) FILTER (WHERE "identityKind" = ${sqlEnumConstant(sourceOccurrenceIdentityKind, "provider")} AND "reviewState" = ${sqlEnumConstant(sourceOccurrenceReviewState, "ready")}) = 1
         AND count(DISTINCT "amountMinor") = 1
    )
    SELECT DISTINCT "partnerId", "partnerTxId"
    FROM strict_pairs
    WHERE "partnerId" IS NOT NULL
  `);

  const [partner] = rows;
  return rows.length === 1 && partner
    ? { occurrenceId: partner.partnerId, transactionId: partner.partnerTxId }
    : null;
}

async function loadHistoricalAliasTargets(
  tx: Database,
  ownerId: SourceTransactionRecordId,
): Promise<Set<string>> {
  const q = repositoryQueries(tx);
  const { rows } = await q.execute<{ transactionId: string }>(sql`
    WITH scope_obs AS (
      SELECT r.id AS "observationId"
      FROM "SourceTransactionRecord" r
      WHERE r."eventId" = ${ownerId}::uuid
        AND ${notDeleted("r")}
    ),
    evidence AS (
      SELECT a.source, a.value
      FROM "FinancialEvidenceAlias" a
      WHERE a."eventId" = ${ownerId}::uuid
        AND ${notDeleted("a")}
      UNION
      SELECT a.source, a.value
      FROM scope_obs s
      JOIN "FinancialEvidenceAlias" a ON a."observationId" = s."observationId"
      WHERE ${notDeleted("a")}
    )
    SELECT DISTINCT b."historicalTransactionId"::text AS "transactionId"
    FROM evidence e
    JOIN "FinancialEvidenceAlias" b
      ON b.source = e.source
     AND b.value = e.value
     AND b.kind = ${"transaction_ref"}
     AND b."historicalTransactionId" IS NOT NULL
     AND ${notDeleted("b")}
    JOIN "FinancialTransaction" ft
      ON ft.id = b."historicalTransactionId"
     AND ${notDeleted("ft")}
  `);
  return new Set(rows.map((r) => r.transactionId));
}

/** One distinct kind a merchant's live transactions carry, by money direction. */
type MerchantHistoryEntry = {
  kind: FinancialTransactionKind;
  /** Sign of `amountMinor`: 1 money out, -1 money in, 0 zero. */
  direction: number;
};

const amountDirection = (amountMinor: bigint): number =>
  amountMinor > 0n ? 1 : amountMinor < 0n ? -1 : 0;

const voidTransaction = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.void,
);

/**
 * The distinct kinds and directions of live `member_pinned` or `proven`
 * transactions per merchant key. Every requested key gets an entry, empty
 * when no such transaction carries it. An `inferred` or `assumed` booking
 * never votes, so a guess can never launder itself into a `proven` kind.
 * The SQL key is `statementMerchantKey`'s twin, so the live non-transfer arm
 * reads `FinancialTransaction_merchant_key_idx`.
 */
async function loadMerchantHistory(
  tx: Database,
  keys: readonly string[],
): Promise<Map<string, MerchantHistoryEntry[]>> {
  const history = new Map(
    keys.map((key): [string, MerchantHistoryEntry[]] => [key, []]),
  );
  if (keys.length === 0) return history;
  const keyList = sql.join(
    keys.map((key) => sql`${key}`),
    sql`, `,
  );
  // UNION ALL, not OR: the partial index covers only rows outside a transfer.
  const arm = (transfer: SQL) => sql`
    SELECT btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g')) AS "merchantKey",
      ft.kind,
      CASE WHEN ft."amountMinor" > 0 THEN 1 WHEN ft."amountMinor" < 0 THEN -1 ELSE 0 END AS direction
    FROM "FinancialTransaction" ft
    WHERE ${notDeleted("ft")}
      AND ft.merchant IS NOT NULL
      AND ${transfer}
      AND ft.status <> ${voidTransaction}
      AND ft."proofTier" IN (${sqlEnumConstant(financialTransactionProofTier, "member_pinned")}, ${sqlEnumConstant(financialTransactionProofTier, "proven")})
      AND btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g')) IN (${keyList})`;
  const { rows } = await repositoryQueries(tx).execute<{
    merchantKey: string;
    kind: FinancialTransactionKind;
    direction: number;
  }>(sql`
    SELECT DISTINCT "merchantKey", kind, direction FROM (
      ${arm(sql`ft."ledgerTransferId" IS NULL`)}
      UNION ALL
      ${arm(sql`ft."ledgerTransferId" IS NOT NULL`)}
    ) history`);
  for (const row of rows) {
    history
      .get(row.merchantKey)
      ?.push({ kind: row.kind, direction: Number(row.direction) });
  }
  return history;
}

/**
 * The kind a merchant's history votes for a row moving `amountMinor`: its one
 * kind, `mixed`, or null. Opposite-direction history does not vote.
 */
export function merchantHistoryKind(
  entries: readonly MerchantHistoryEntry[],
  amountMinor: bigint,
): FinancialTransactionKind | "mixed" | null {
  const direction = amountDirection(amountMinor);
  const kinds = new Set(
    entries
      .filter(
        (entry) =>
          direction === 0 ||
          entry.direction === 0 ||
          entry.direction === direction,
      )
      .map((entry) => entry.kind),
  );
  if (kinds.size === 0) return null;
  return kinds.size > 1 ? "mixed" : [...kinds][0]!;
}

/** A merchant's `member_pinned` or `proven` history, from the page when it read it. */
async function loadMerchantHistoryEntries(
  tx: Database,
  merchant: string | null,
  pageCache: BankReconcilePageCache | undefined,
): Promise<readonly MerchantHistoryEntry[]> {
  const key = merchant ? statementMerchantKey(merchant) : "";
  if (!key) return [];
  return (
    pageCache?.merchantHistory.get(key) ??
    (await loadMerchantHistory(tx, [key])).get(key) ??
    []
  );
}

async function loadMerchantHistoryKind(
  tx: Database,
  merchant: string | null,
  amountMinor: bigint,
  pageCache: BankReconcilePageCache | undefined,
): Promise<FinancialTransactionKind | "mixed" | null> {
  const entries = await loadMerchantHistoryEntries(tx, merchant, pageCache);
  return entries.length ? merchantHistoryKind(entries, amountMinor) : null;
}

/** Whether a `member_pinned` or `proven` purchase at the merchant could explain a refund. */
async function hasPriorMerchantPurchase(
  tx: Database,
  merchant: string | null,
  pageCache: BankReconcilePageCache | undefined,
): Promise<boolean> {
  const entries = await loadMerchantHistoryEntries(tx, merchant, pageCache);
  return entries.some(
    (entry) => entry.kind === "purchase" && entry.direction === 1,
  );
}

type FinancialTransactionRow = typeof financialTransaction.$inferSelect;
type DecisionRow = typeof decision.$inferSelect;
type ImportDateKind = (typeof transactionImport.$inferSelect)["dateKind"];

/** One head a statement history page reconciles. */
export type BankReconcilePageHead = {
  occurrenceId: string;
  observationId: string;
  accountId: string;
  date: string;
  /** Absolute provider amount in minor units. */
  amount: string;
};

/**
 * What one statement history page reads before it reconciles its heads, so
 * each head reads memory instead of Neon. Every lookup answers only a key the
 * page prefetched and otherwise falls back to the database, and every write
 * the page makes to a cached row is mirrored here before the next head reads.
 */
export type BankReconcilePageCache = {
  /** Head observations and events and every observation of those events, deleted included. */
  recordsById: Map<string, SourceRecordRow>;
  /** Every observation of each head's event, deleted included. */
  eventObservationsByEventId: Map<string, SourceRecordRow[]>;
  decisionSubjects: ReadonlySet<string>;
  /** Decisions by subject and identity decisions by `other`, ranked `at desc, id desc`. */
  decisionsByKey: Map<string, { rank: number; row: DecisionRow }[]>;
  dateKindByBatchId: Map<string, ImportDateKind>;
  /** Records whose open NeedsYou questions the page read. */
  needsYouScope: ReadonlySet<string>;
  openNeedsYouRecordIds: Set<string>;
  /** `accountId:absAmount:date` of every head whose candidates were read. */
  candidateKeys: ReadonlySet<string>;
  candidatesByAccountAmount: Map<string, FinancialTransactionRow[]>;
  /** Live event anchors booking each candidate, for every candidate read. */
  acceptingOwnersByTxId: Map<string, SourceRecordRow[]>;
  /** Current observations of accepting owners; null when deleted or gone. */
  acceptingHeadsById: Map<string, SourceRecordRow | null>;
  /** `absAmount:date` of every head whose nearby observations were read. */
  nearbyKeys: ReadonlySet<string>;
  nearbyObsByAmount: Map<string, SourceRecordRow[]>;
  /** Unretired, unwithdrawn, unsuperseded anchors of the nearby observations. */
  nearbyOwnersById: Map<string, SourceRecordRow>;
  merchantHistory: Map<string, MerchantHistoryEntry[]>;
};

type BankReconcilePageRows = {
  records: readonly SourceRecordRow[];
  /** Ordered `at desc, id desc`. */
  decisions: readonly DecisionRow[];
  openNeedsYouRecordIds: readonly string[];
  candidateTxs: readonly FinancialTransactionRow[];
  acceptingOwners: readonly SourceRecordRow[];
  acceptingHeads: readonly SourceRecordRow[];
  nearbyObs: readonly SourceRecordRow[];
  nearbyOwners: readonly SourceRecordRow[];
  imports: readonly { id: string; dateKind: ImportDateKind }[];
  merchantHistory: Map<string, MerchantHistoryEntry[]>;
};

const absMinor = (amount: bigint): string =>
  (amount < 0n ? -amount : amount).toString();

const withinDates = (date: string | null, min: string, max: string) =>
  date !== null && date >= min && date <= max;

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function pageDecisionSubjects(
  heads: readonly BankReconcilePageHead[],
): string[] {
  return [
    ...new Set(
      heads.flatMap((head) => [
        `bank:${head.occurrenceId}`,
        `sourceTransactionRecord:${head.occurrenceId}`,
        `sourceTransactionRecord:${head.observationId}`,
      ]),
    ),
  ];
}

/** Indexes one page's prefetched rows; pure so the page's reads are testable. */
export function buildBankReconcilePageCache(
  heads: readonly BankReconcilePageHead[],
  rows: Partial<BankReconcilePageRows>,
): BankReconcilePageCache {
  const recordsById = new Map<string, SourceRecordRow>(
    (rows.records ?? []).map((r) => [r.id, r]),
  );
  const eventObservationsByEventId = new Map(
    heads.map((head): [string, SourceRecordRow[]] => [head.occurrenceId, []]),
  );
  for (const record of rows.records ?? []) {
    eventObservationsByEventId.get(record.eventId)?.push(record);
  }

  const decisionsByKey: BankReconcilePageCache["decisionsByKey"] = new Map();
  for (const [rank, row] of (rows.decisions ?? []).entries()) {
    pushTo(decisionsByKey, row.subject, { rank, row });
    if (row.channel === "identity" && row.other && row.other !== row.subject) {
      pushTo(decisionsByKey, row.other, { rank, row });
    }
  }

  const importById = new Map(
    (rows.imports ?? []).map((row) => [row.id, row.dateKind]),
  );
  const dateKindByBatchId = new Map<string, ImportDateKind>();
  for (const head of heads) {
    const batchId = recordsById.get(head.observationId)?.batchId;
    if (batchId) {
      dateKindByBatchId.set(batchId, importById.get(batchId) ?? "unknown");
    }
  }

  const candidatesByAccountAmount: BankReconcilePageCache["candidatesByAccountAmount"] =
    new Map();
  const acceptingOwnersByTxId = new Map<string, SourceRecordRow[]>();
  for (const candidate of rows.candidateTxs ?? []) {
    pushTo(
      candidatesByAccountAmount,
      `${candidate.accountId}:${candidate.amount}`,
      candidate,
    );
    acceptingOwnersByTxId.set(candidate.id, []);
  }
  const acceptingHeadsById = new Map<string, SourceRecordRow | null>();
  for (const owner of rows.acceptingOwners ?? []) {
    if (owner.acceptedTransactionId) {
      pushTo(acceptingOwnersByTxId, owner.acceptedTransactionId, owner);
    }
    if (owner.currentObservationId) {
      acceptingHeadsById.set(owner.currentObservationId, null);
    }
  }
  for (const head of rows.acceptingHeads ?? []) {
    acceptingHeadsById.set(head.id, head);
  }

  const nearbyObsByAmount = new Map<string, SourceRecordRow[]>();
  for (const observation of rows.nearbyObs ?? []) {
    pushTo(
      nearbyObsByAmount,
      absMinor(observation.providerAmount),
      observation,
    );
  }

  return {
    recordsById,
    eventObservationsByEventId,
    decisionSubjects: new Set(pageDecisionSubjects(heads)),
    decisionsByKey,
    dateKindByBatchId,
    needsYouScope: new Set(
      heads.flatMap((head) => [head.occurrenceId, head.observationId]),
    ),
    openNeedsYouRecordIds: new Set(rows.openNeedsYouRecordIds ?? []),
    candidateKeys: new Set(
      heads.map((head) => `${head.accountId}:${head.amount}:${head.date}`),
    ),
    candidatesByAccountAmount,
    acceptingOwnersByTxId,
    acceptingHeadsById,
    nearbyKeys: new Set(heads.map((head) => `${head.amount}:${head.date}`)),
    nearbyObsByAmount,
    nearbyOwnersById: new Map(
      (rows.nearbyOwners ?? []).map((owner) => [owner.id, owner]),
    ),
    merchantHistory: rows.merchantHistory ?? new Map(),
  };
}

/**
 * Prefetches everything {@link reconcileBankTransaction} reads per head for a
 * whole statement history page in two batched rounds, instead of a dozen
 * round trips per head.
 */
export async function loadBankReconcilePageCache(
  tx: Database,
  heads: readonly BankReconcilePageHead[],
): Promise<BankReconcilePageCache> {
  if (heads.length === 0) return buildBankReconcilePageCache(heads, {});
  const q = repositoryQueries(tx);
  const recordId = (id: string) => parseEntityId("sourceTransactionRecord", id);
  const occurrenceIds = [...new Set(heads.map((h) => h.occurrenceId))].map(
    recordId,
  );
  const recordIds = [
    ...new Set(heads.flatMap((h) => [h.occurrenceId, h.observationId])),
  ].map(recordId);
  const subjects = pageDecisionSubjects(heads);
  const pageHeads = sql`jsonb_to_recordset(${JSON.stringify(
    heads.map(({ accountId, date, amount }) => ({ accountId, date, amount })),
  )}::jsonb) AS h("accountId" uuid, date date, amount bigint)`;
  const window = sql`${POSTING_WINDOW_DAYS}::int`;
  const stEntity = "sourceTransactionRecord";

  const [records, decisions, openQuestions, candidateTxs, nearbyObs] =
    await Promise.all([
      // includes-deleted: the current-row guard inspects deletedAt.
      q
        .select()
        .from(sourceTransactionRecord)
        .where(
          or(
            inArray(sourceTransactionRecord.id, recordIds),
            inArray(sourceTransactionRecord.eventId, occurrenceIds),
          ),
        ),
      q
        .select()
        .from(decision)
        .where(
          or(
            inArray(decision.subject, subjects),
            and(
              eq(decision.channel, "identity"),
              inArray(decision.other, subjects),
            ),
          ),
        )
        .orderBy(desc(decision.at), desc(decision.id)),
      q
        .select({
          primaryEntity: needsYouQuestion.primaryEntity,
          primaryEntityId: needsYouQuestion.primaryEntityId,
          secondaryEntity: needsYouQuestion.secondaryEntity,
          secondaryEntityId: needsYouQuestion.secondaryEntityId,
        })
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
            or(
              and(
                eq(needsYouQuestion.primaryEntity, stEntity),
                inArray(needsYouQuestion.primaryEntityId, recordIds),
              ),
              and(
                eq(needsYouQuestion.secondaryEntity, stEntity),
                inArray(needsYouQuestion.secondaryEntityId, recordIds),
              ),
            ),
          ),
        ),
      q
        .select()
        .from(financialTransaction)
        .where(
          and(
            notDeleted(financialTransaction),
            ne(financialTransaction.status, "void"),
            sql`EXISTS (SELECT 1 FROM ${pageHeads}
              WHERE ${financialTransaction.accountId} = h."accountId"
                AND ${financialTransaction.amount} IN (h.amount, -h.amount)
                AND (${financialTransaction.transactionDate} BETWEEN h.date - ${window} AND h.date + ${window}
                  OR ${financialTransaction.postedDate} BETWEEN h.date - ${window} AND h.date + ${window}))`,
          ),
        ),
      q
        .select()
        .from(sourceTransactionRecord)
        .where(
          and(
            notDeleted(sourceTransactionRecord),
            sql`EXISTS (SELECT 1 FROM ${pageHeads}
              WHERE ${sourceTransactionRecord.providerAmount} IN (h.amount, -h.amount)
                AND ${sourceTransactionRecord.statementDate} BETWEEN h.date - ${window} AND h.date + ${window})`,
          ),
        ),
    ]);

  const headObservations = heads.flatMap((head) => {
    const row = records.find((r) => r.id === head.observationId);
    return row ? [row] : [];
  });
  const batchIds = [...new Set(headObservations.map((r) => r.batchId))];
  const merchantKeys = [
    ...new Set(
      headObservations.flatMap((r) =>
        r.merchant ? [statementMerchantKey(r.merchant)] : [],
      ),
    ),
  ].filter((key) => key.length > 0);
  const candidateIds = candidateTxs.map((c) => c.id);
  const candidateIdList = sql.join(
    candidateIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const nearbyEventIds = [...new Set(nearbyObs.map((r) => r.eventId))];

  const [acceptingOwners, acceptingHeads, nearbyOwners, imports, history] =
    await Promise.all([
      candidateIds.length > 0
        ? // includes-deleted: anchor event lifecycle uses retiredAt.
          q
            .select()
            .from(sourceTransactionRecord)
            .where(
              and(
                inArray(
                  sourceTransactionRecord.acceptedTransactionId,
                  candidateIds,
                ),
                eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
                isNull(sourceTransactionRecord.retiredAt),
              ),
            )
        : Promise.resolve([]),
      candidateIds.length > 0
        ? q
            .select()
            .from(sourceTransactionRecord)
            .where(
              and(
                notDeleted(sourceTransactionRecord),
                sql`${sourceTransactionRecord.id} IN (
                  SELECT o."currentObservationId" FROM "SourceTransactionRecord" o
                  WHERE o."acceptedTransactionId" IN (${candidateIdList})
                    AND o.id = o."eventId" AND o."retiredAt" IS NULL)`,
              ),
            )
        : Promise.resolve([]),
      nearbyEventIds.length > 0
        ? // includes-deleted: anchor event lifecycle uses retiredAt.
          q
            .select()
            .from(sourceTransactionRecord)
            .where(
              and(
                inArray(sourceTransactionRecord.id, nearbyEventIds),
                eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
                isNull(sourceTransactionRecord.retiredAt),
                isNull(sourceTransactionRecord.withdrawnAt),
                isNull(sourceTransactionRecord.supersededByEventId),
              ),
            )
        : Promise.resolve([]),
      batchIds.length > 0
        ? q
            .select({
              id: transactionImport.id,
              dateKind: transactionImport.dateKind,
            })
            .from(transactionImport)
            .where(
              and(
                inArray(transactionImport.id, batchIds),
                notDeleted(transactionImport),
              ),
            )
        : Promise.resolve([]),
      loadMerchantHistory(tx, merchantKeys),
    ]);

  return buildBankReconcilePageCache(heads, {
    records,
    decisions,
    openNeedsYouRecordIds: openQuestions.flatMap((question) => [
      ...(question.primaryEntity === stEntity
        ? [question.primaryEntityId]
        : []),
      ...(question.secondaryEntity === stEntity && question.secondaryEntityId
        ? [question.secondaryEntityId]
        : []),
    ]),
    candidateTxs,
    acceptingOwners,
    acceptingHeads,
    nearbyObs,
    nearbyOwners,
    imports,
    merchantHistory: history,
  });
}

/** The page's decisions for `subjects`, or null when it did not read them all. */
function pageCacheDecisions(
  cache: BankReconcilePageCache,
  subjects: readonly string[],
): DecisionRow[] | null {
  if (!subjects.every((subject) => cache.decisionSubjects.has(subject))) {
    return null;
  }
  const byId = new Map<string, { rank: number; row: DecisionRow }>();
  for (const subject of subjects) {
    for (const entry of cache.decisionsByKey.get(subject) ?? []) {
      byId.set(entry.row.id, entry);
    }
  }
  return [...byId.values()]
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.row);
}

/**
 * Live, non-void transactions on `accountId` moving exactly `amount` within
 * the posting window of `date`, or null when the page did not read that key.
 */
export function pageCacheCandidates(
  cache: BankReconcilePageCache,
  input: { accountId: string; amount: bigint; date: string },
): FinancialTransactionRow[] | null {
  if (
    !cache.candidateKeys.has(
      `${input.accountId}:${absMinor(input.amount)}:${input.date}`,
    )
  ) {
    return null;
  }
  const min = shiftPlainDate(input.date, -POSTING_WINDOW_DAYS);
  const max = shiftPlainDate(input.date, POSTING_WINDOW_DAYS);
  return (
    cache.candidatesByAccountAmount.get(`${input.accountId}:${input.amount}`) ??
    []
  ).filter(
    (row) =>
      withinDates(row.transactionDate, min, max) ||
      withinDates(row.postedDate, min, max),
  );
}

/** Event anchors booking any of `candidateIds`, or null when one was not read. */
export function pageCacheAcceptingOwners(
  cache: BankReconcilePageCache,
  candidateIds: readonly string[],
): SourceRecordRow[] | null {
  const owners: SourceRecordRow[] = [];
  for (const id of candidateIds) {
    const booked = cache.acceptingOwnersByTxId.get(id);
    if (!booked) return null;
    owners.push(...booked);
  }
  return owners;
}

/**
 * Live observations of other events moving the same absolute amount within
 * the posting window, with their open-or-held anchors, or null when the page
 * did not read that key.
 */
export function pageCacheNearby(
  cache: BankReconcilePageCache,
  input: { ownerId: string; providerAmount: bigint; date: string },
): { observations: SourceRecordRow[]; owners: SourceRecordRow[] } | null {
  const amount = absMinor(input.providerAmount);
  if (!cache.nearbyKeys.has(`${amount}:${input.date}`)) return null;
  const min = shiftPlainDate(input.date, -POSTING_WINDOW_DAYS);
  const max = shiftPlainDate(input.date, POSTING_WINDOW_DAYS);
  const observations = (cache.nearbyObsByAmount.get(amount) ?? []).filter(
    (row) =>
      row.deletedAt === null &&
      row.eventId !== input.ownerId &&
      withinDates(row.statementDate, min, max),
  );
  const owners = [...new Set(observations.map((row) => row.eventId))].flatMap(
    (eventId) => {
      const owner = cache.nearbyOwnersById.get(eventId);
      return owner && owner.disposition !== "ignored" ? [owner] : [];
    },
  );
  return { observations, owners };
}

function replaceById(
  list: SourceRecordRow[] | undefined,
  row: SourceRecordRow,
): void {
  const index = list?.findIndex((r) => r.id === row.id) ?? -1;
  if (list && index >= 0) list[index] = row;
}

/** Puts a record row the page just wrote everywhere the cache holds it. */
export function syncPageCacheRecord(
  cache: BankReconcilePageCache,
  row: SourceRecordRow,
): void {
  if (cache.recordsById.has(row.id)) cache.recordsById.set(row.id, row);
  replaceById(cache.eventObservationsByEventId.get(row.eventId), row);
  for (const owners of cache.acceptingOwnersByTxId.values()) {
    replaceById(owners, row);
  }
  if (cache.acceptingHeadsById.get(row.id)) {
    cache.acceptingHeadsById.set(row.id, row);
  }
  replaceById(cache.nearbyObsByAmount.get(absMinor(row.providerAmount)), row);
  if (cache.nearbyOwnersById.has(row.id)) {
    cache.nearbyOwnersById.set(row.id, row);
  }
}

/** Mirrors an owner the page just linked to `transactionId`. */
export function syncPageCacheAttached(
  cache: BankReconcilePageCache,
  owner: SourceRecordRow,
  transactionId: string,
): void {
  syncPageCacheRecord(cache, owner);
  const owners = cache.acceptingOwnersByTxId.get(transactionId);
  if (
    !owners ||
    owner.id !== owner.eventId ||
    owner.retiredAt !== null ||
    owners.some((o) => o.id === owner.id)
  ) {
    return;
  }
  owners.push(owner);
  const headId = owner.currentObservationId;
  const head = headId ? cache.recordsById.get(headId) : undefined;
  if (headId && head && !cache.acceptingHeadsById.has(headId)) {
    cache.acceptingHeadsById.set(headId, head.deletedAt === null ? head : null);
  }
}

/** Mirrors a transaction the page just created and the owner it books. */
export function syncPageCacheCreated(
  cache: BankReconcilePageCache,
  owner: SourceRecordRow,
  created: FinancialTransactionRow,
): void {
  if (created.deletedAt === null && created.status !== "void") {
    pushTo(
      cache.candidatesByAccountAmount,
      `${created.accountId}:${created.amount}`,
      created,
    );
    cache.acceptingOwnersByTxId.set(created.id, []);
    const history = created.merchant
      ? cache.merchantHistory.get(statementMerchantKey(created.merchant))
      : undefined;
    const direction = amountDirection(created.amount);
    if (
      history &&
      !history.some((e) => e.kind === created.kind && e.direction === direction)
    ) {
      history.push({ kind: created.kind, direction });
    }
  }
  syncPageCacheAttached(cache, owner, created.id);
}

/** Mirrors an accepted transaction the page just refreshed in place. */
function syncPageCacheRefreshed(
  cache: BankReconcilePageCache,
  before: Pick<FinancialTransactionRow, "id" | "merchant">,
  after: FinancialTransactionRow,
): void {
  for (const [key, rows] of cache.candidatesByAccountAmount) {
    cache.candidatesByAccountAmount.set(
      key,
      rows.filter((row) => row.id !== before.id),
    );
  }
  if (after.deletedAt === null && after.status !== "void") {
    pushTo(
      cache.candidatesByAccountAmount,
      `${after.accountId}:${after.amount}`,
      after,
    );
  }
  // A distinct-kind summary cannot drop one row, so re-read these keys.
  for (const merchant of [before.merchant, after.merchant]) {
    if (merchant) cache.merchantHistory.delete(statementMerchantKey(merchant));
  }
}

/**
 * Closes the record's open NeedsYou questions, skipping the UPDATE when the
 * page knows none is open.
 */
export async function dismissOpenNeedsYou(
  tx: Database,
  recordId: string,
  pageCache: BankReconcilePageCache | undefined,
  dismiss: typeof dismissNeedsYouForRecord = dismissNeedsYouForRecord,
): Promise<void> {
  if (
    pageCache?.needsYouScope.has(recordId) &&
    !pageCache.openNeedsYouRecordIds.has(recordId)
  ) {
    return;
  }
  await dismiss(tx, "sourceTransactionRecord", recordId);
  pageCache?.openNeedsYouRecordIds.delete(recordId);
}

export async function snapAllocatedForeignPurchasesAfterCommit(
  tx: Database,
  transactionId: FinancialTransactionId,
): Promise<void> {
  const allocations = await repositoryQueries(tx)
    .select({ purchaseId: financialTransactionAllocation.purchaseId })
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.transactionId, transactionId),
        notDeleted(financialTransactionAllocation),
      ),
    );
  if (allocations.length > 0) {
    await snapForeignPurchasesFxAfterCommit(
      tx,
      allocations.map((allocation) => allocation.purchaseId),
    );
  }
}

export async function runDownstreamConvergence(
  tx: Database,
  ft: { id: FinancialTransactionId; kind: FinancialTransactionKind },
  actor: ActorContext,
  skipDownstream?: boolean,
): Promise<void> {
  if (skipDownstream) return;
  if (isTransferPairKind(ft.kind)) {
    await matchTransferPair(tx, ft.id, { actor });
  } else if (SPENDING_DOWNSTREAM_KINDS.has(ft.kind)) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId: ft.id },
      { actor },
    );
  }
}

/**
 * Whether `reconcilePurchaseOrder` could still allocate, book or dismiss
 * anything for this bank transaction; mirrors its early no-op exits.
 */
export function bankPurchaseReconcileNeeded(ft: {
  kind: FinancialTransactionKind;
  status: string;
  ledgerTransferId: string | null;
  amount: bigint;
  hasAllocation: boolean;
  hasBookedExpense: boolean;
  /** An open NeedsYou question names the transaction (allocated rows dismiss it). */
  hasOpenQuestion: boolean;
}): boolean {
  if (!SPENDING_DOWNSTREAM_KINDS.has(ft.kind)) return false;
  if (ft.status === "void" || ft.status === "expected") return false;
  if (ft.ledgerTransferId !== null || ft.amount === 0n) return false;
  if (ft.hasAllocation) return ft.hasOpenQuestion;
  return !ft.hasBookedExpense;
}

function buildStatementRow(
  observation: typeof sourceTransactionRecord.$inferSelect,
): StatementAccountRow {
  return {
    source: observation.source,
    descriptor: observation.accountDescriptor,
    providerAccountId: statementProviderAccountId(
      observation.source,
      observation.providerAccountId,
      observation.providerData,
    ),
    date: observation.statementDate,
  };
}

async function openUnmappedAccountQuestion(
  tx: Database,
  input: {
    record: typeof sourceTransactionRecord.$inferSelect;
    owner: typeof sourceTransactionRecord.$inferSelect;
    row: StatementAccountRow;
    accounts: readonly EnrichedAccount[];
    ambiguousCandidates: readonly EnrichedAccount[];
    pageCache: BankReconcilePageCache | undefined;
  },
): Promise<ReconcileBankTransactionResult> {
  const { record, owner, row, accounts, ambiguousCandidates } = input;
  const aliasKey = computeObservationAliasKey(row);
  const clusterKey = aliasKey
    ? `unmapped-account:${aliasKey}`
    : `unmapped-account:record:${record.id}`;
  const offeredIds = new Set(ambiguousCandidates.map((a) => a.id));
  const orderedAccounts = [
    ...ambiguousCandidates,
    ...[...accounts]
      .filter((a) => !offeredIds.has(a.id))
      .sort((a, b) => a.name.localeCompare(b.name)),
  ];
  const descriptorLabel = record.accountDescriptor.trim();
  const prompt = descriptorLabel
    ? `Which financial account is "${descriptorLabel}" (${record.source})?`
    : `Which financial account does this ${record.source} statement record belong to?`;

  await upsertNeedsYouQuestion(tx, {
    dedupeKey: `unmapped_account:sourceTransactionRecord:${record.id}`,
    kind: "unmapped_account",
    // An unmapped statement account blocks booking until a member maps it.
    urgency: "alert",
    clusterKey,
    prompt,
    primaryEntity: "sourceTransactionRecord",
    primaryEntityId: record.id,
    primaryShortcode: record.shortcode,
    actions: orderedAccounts.map((acc) => ({
      id: `map_account:${acc.id}`,
      label: aliasKey
        ? `Use ${acc.name} for this source account`
        : `Use ${acc.name}`,
      kind: "map_account",
      payload: {
        accountId: acc.id,
        accountShortcode: acc.shortcode,
        source: record.source,
        accountDescriptor: record.accountDescriptor,
        descriptor: record.accountDescriptor,
        providerAccountId: row.providerAccountId,
        aliasKey,
        standing: Boolean(aliasKey),
      },
    })),
    metadata: {
      source: record.source,
      accountDescriptor: record.accountDescriptor,
      providerAccountId: row.providerAccountId,
      aliasKey,
      eventId: owner.id,
    },
  });
  input.pageCache?.openNeedsYouRecordIds.add(record.id);
  return {
    kind: "needs_account",
    sourceRecordId: record.id,
    clusterKey,
    aliasKey,
  };
}

/** The most authoritative source among the transaction's other statement events. */
async function bookedSourceTier(
  tx: Database,
  transactionId: FinancialTransactionId,
  exceptEventId: SourceTransactionRecordId,
): Promise<SourceAuthorityTier | undefined> {
  const rows = await repositoryQueries(tx)
    .selectDistinct({ source: sourceTransactionRecord.source })
    .from(sourceTransactionRecord)
    .where(
      and(
        eq(sourceTransactionRecord.acceptedTransactionId, transactionId),
        ne(sourceTransactionRecord.id, exceptEventId),
        notDeleted(sourceTransactionRecord),
      ),
    );
  let best: SourceAuthorityTier | undefined;
  for (const row of rows) {
    const tier = sourceAuthorityTier({ source: row.source });
    if (best === undefined || tier > best) best = tier;
  }
  return best;
}

async function refreshAcceptedBankTransaction(
  tx: Database,
  input: {
    record: typeof sourceTransactionRecord.$inferSelect;
    acceptedTx: typeof financialTransaction.$inferSelect;
    resolvedAccount: EnrichedAccount;
    observationDescription: string;
    effectiveAmount: bigint;
    dateKind: (typeof transactionImport.$inferSelect)["dateKind"];
    decisions: readonly (typeof decision.$inferSelect)[];
    actor: ActorContext;
    options: ReconcileBankTransactionOptions | undefined;
  },
): Promise<ReconcileBankTransactionResult> {
  const {
    record,
    acceptedTx,
    resolvedAccount,
    observationDescription,
    dateKind,
    decisions,
    actor,
    options,
  } = input;
  const skipDownstream = options?.skipDownstream;
  const pageCache = options?.pageCache;
  const q = repositoryQueries(tx);
  const nextAccountId = parseEntityId("financialAccount", resolvedAccount.id);
  const nextStatus = promoteBankStatus(
    acceptedTx.status,
    record.providerStatus,
  );
  const nextPostedDate = resolveBankPostedDate({
    currentStatus: acceptedTx.status,
    incomingStatus: record.providerStatus,
    currentPostedDate: acceptedTx.postedDate,
    incomingPostedDate: dateKind === "posted" ? record.statementDate : null,
  });
  const nextTransactionDate =
    dateKind === "transaction"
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
  // A member's kind Decision always applies and pins the booking.
  const next = memberKind
    ? { kind: memberKind, proofTier: "member_pinned" as const }
    : { kind: acceptedTx.kind, proofTier: acceptedTx.proofTier };
  const nextKind = next.kind;

  const patchValues = {
    accountId: nextAccountId,
    kind: nextKind,
    proofTier: next.proofTier,
    status: nextStatus,
    transactionDate: nextTransactionDate,
    postedDate: nextPostedDate,
    merchant: acceptedTx.merchant ?? record.merchant ?? null,
    rawDescription:
      acceptedTx.rawDescription ?? (observationDescription || null),
    sourceCategory: acceptedTx.sourceCategory ?? record.sourceCategory ?? null,
  };
  const changes = computeChanges(acceptedTx, patchValues, [
    "accountId",
    "kind",
    "proofTier",
    "status",
    "transactionDate",
    "postedDate",
    "merchant",
    "rawDescription",
    "sourceCategory",
  ]);

  if (changes) {
    await q
      .update(financialTransaction)
      .set({ ...patchValues, updatedAt: new Date() })
      .where(eq(financialTransaction.id, acceptedTx.id));
    await logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: acceptedTx.id,
      action: "update",
      changes,
    });
    if (pageCache) {
      syncPageCacheRefreshed(pageCache, acceptedTx, {
        ...acceptedTx,
        ...patchValues,
      });
    }
  }
  await dismissOpenNeedsYou(tx, record.id, pageCache);
  await runDownstreamConvergence(
    tx,
    { id: acceptedTx.id, kind: nextKind },
    actor,
    skipDownstream,
  );
  if (acceptedTx.status !== "posted" && nextStatus === "posted") {
    await snapAllocatedForeignPurchasesAfterCommit(tx, acceptedTx.id);
  }
  return {
    kind: "updated",
    sourceRecordId: record.id,
    transactionId: acceptedTx.id,
    transactionShortcode: acceptedTx.shortcode,
    changed: Boolean(changes),
    needsPurchaseReconcile: true,
  };
}

/** Live, non-void transactions on the account moving `amount` in the window. */
async function loadDedupCandidates(
  tx: Database,
  pageCache: BankReconcilePageCache | undefined,
  input: {
    accountId: EnrichedAccount["id"];
    amount: bigint;
    date: string;
    min: string;
    max: string;
  },
): Promise<FinancialTransactionRow[]> {
  const cached = pageCache ? pageCacheCandidates(pageCache, input) : null;
  if (cached) return cached;
  return repositoryQueries(tx)
    .select()
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        eq(financialTransaction.accountId, input.accountId),
        eq(financialTransaction.amount, input.amount),
        ne(financialTransaction.status, "void"),
        or(
          and(
            gte(financialTransaction.transactionDate, input.min),
            lte(financialTransaction.transactionDate, input.max),
          ),
          and(
            gte(financialTransaction.postedDate, input.min),
            lte(financialTransaction.postedDate, input.max),
          ),
        ),
      ),
    );
}

/**
 * The live transactions a member's identity "same" Decisions name on this
 * account at this amount, wherever they sit in time. A target merged away
 * resolves through its `Entity.mergedIntoId` redirect (path-compressed, so
 * one hop) to the keeper.
 */
async function loadMemberSameTargets(
  tx: Database,
  input: {
    targetIds: readonly string[];
    accountId: EnrichedAccount["id"];
    amount: bigint;
  },
): Promise<FinancialTransactionRow[]> {
  const ids = input.targetIds.filter((id) => uuidSchema.safeParse(id).success);
  if (ids.length === 0) return [];
  const q = repositoryQueries(tx);
  // includes-deleted: a merged-away target redirects to its keeper.
  const redirects = await q
    .select({ mergedIntoId: entityIdentity.mergedIntoId })
    .from(entityIdentity)
    .where(
      and(
        inArray(entityIdentity.id, ids),
        isNotNull(entityIdentity.mergedIntoId),
      ),
    );
  const liveIds = [
    ...new Set([
      ...ids,
      ...redirects.flatMap((row) =>
        row.mergedIntoId ? [row.mergedIntoId] : [],
      ),
    ]),
  ].map((id) => parseEntityId("financialTransaction", id));
  return q
    .select()
    .from(financialTransaction)
    .where(
      and(
        inArray(financialTransaction.id, liveIds),
        notDeleted(financialTransaction),
        eq(financialTransaction.accountId, input.accountId),
        eq(financialTransaction.amount, input.amount),
        ne(financialTransaction.status, "void"),
      ),
    );
}

/** Event anchors booking any candidate, and their live current observations. */
async function loadAcceptingOwners(
  tx: Database,
  pageCache: BankReconcilePageCache | undefined,
  candidateIds: readonly FinancialTransactionId[],
): Promise<{ owners: SourceRecordRow[]; heads: SourceRecordRow[] }> {
  if (candidateIds.length === 0) return { owners: [], heads: [] };
  const q = repositoryQueries(tx);
  const owners =
    (pageCache && pageCacheAcceptingOwners(pageCache, candidateIds)) ??
    // includes-deleted: anchor event lifecycle uses retiredAt.
    (await q
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          inArray(sourceTransactionRecord.acceptedTransactionId, [
            ...candidateIds,
          ]),
          eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
          isNull(sourceTransactionRecord.retiredAt),
        ),
      ));
  const heads: SourceRecordRow[] = [];
  const unreadIds = owners
    .map((o) => o.currentObservationId)
    .filter((id): id is SourceTransactionRecordId => id !== null)
    .filter((id) => {
      if (!pageCache) return true;
      const head = pageCache.acceptingHeadsById.has(id)
        ? pageCache.acceptingHeadsById.get(id)
        : pageCache.recordsById.get(id);
      if (head === undefined) return true;
      if (head?.deletedAt === null) heads.push(head);
      return false;
    });
  if (unreadIds.length > 0) {
    heads.push(
      ...(await q
        .select()
        .from(sourceTransactionRecord)
        .where(
          and(
            inArray(sourceTransactionRecord.id, unreadIds),
            notDeleted(sourceTransactionRecord),
          ),
        )),
    );
  }
  return { owners, heads };
}

/**
 * Live observations of other events moving the same absolute amount in the
 * window, and their unretired, open-or-held anchors.
 */
async function loadDedupNearby(
  tx: Database,
  pageCache: BankReconcilePageCache | undefined,
  input: {
    ownerId: SourceTransactionRecordId;
    providerAmount: bigint;
    date: string;
    min: string;
    max: string;
  },
): Promise<{ observations: SourceRecordRow[]; owners: SourceRecordRow[] }> {
  const cached = pageCache ? pageCacheNearby(pageCache, input) : null;
  if (cached) return cached;
  const q = repositoryQueries(tx);
  const observations = await q
    .select()
    .from(sourceTransactionRecord)
    .where(
      and(
        notDeleted(sourceTransactionRecord),
        ne(sourceTransactionRecord.eventId, input.ownerId),
        or(
          eq(sourceTransactionRecord.providerAmount, input.providerAmount),
          eq(sourceTransactionRecord.providerAmount, -input.providerAmount),
        ),
        gte(sourceTransactionRecord.statementDate, input.min),
        lte(sourceTransactionRecord.statementDate, input.max),
      ),
    );
  const ownerIds = [...new Set(observations.map((r) => r.eventId))];
  const owners =
    ownerIds.length > 0
      ? // includes-deleted: anchor event lifecycle uses retiredAt.
        await q
          .select()
          .from(sourceTransactionRecord)
          .where(
            and(
              inArray(sourceTransactionRecord.id, ownerIds),
              eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
              isNull(sourceTransactionRecord.retiredAt),
              isNull(sourceTransactionRecord.withdrawnAt),
              isNull(sourceTransactionRecord.supersededByEventId),
              ne(sourceTransactionRecord.disposition, "ignored"),
            ),
          )
      : [];
  return { observations, owners };
}

async function loadBankDedupContext(
  tx: Database,
  input: {
    owner: typeof sourceTransactionRecord.$inferSelect;
    observation: typeof sourceTransactionRecord.$inferSelect;
    resolvedAccount: EnrichedAccount;
    effectiveAmount: bigint;
    accounts: readonly EnrichedAccount[];
    decisions: readonly (typeof decision.$inferSelect)[];
    pageCache: BankReconcilePageCache | undefined;
  },
): Promise<BankDedupInput> {
  const {
    owner,
    observation,
    resolvedAccount,
    effectiveAmount,
    accounts,
    decisions,
    pageCache,
  } = input;
  const window = {
    min: shiftPlainDate(observation.statementDate, -POSTING_WINDOW_DAYS),
    max: shiftPlainDate(observation.statementDate, POSTING_WINDOW_DAYS),
  };
  const candidateTxs = await loadDedupCandidates(tx, pageCache, {
    accountId: resolvedAccount.id,
    amount: effectiveAmount,
    date: observation.statementDate,
    ...window,
  });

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

  const inWindow = candidateTxs.filter((row) => {
    const d = row.transactionDate ?? row.postedDate;
    return d !== null && withinPostingDateWindow(observation.statementDate, d);
  });
  // A member's "same" outranks the posting window and follows a merge.
  const pinned = await loadMemberSameTargets(tx, {
    targetIds: [...sameDecisionTxIds].filter(
      (id) => !inWindow.some((row) => row.id === id),
    ),
    accountId: resolvedAccount.id,
    amount: effectiveAmount,
  });
  for (const row of pinned) sameDecisionTxIds.add(row.id);
  const windowCandidates = [
    ...inWindow,
    ...pinned.filter((row) => !inWindow.some((c) => c.id === row.id)),
  ];

  const candidateIds = windowCandidates.map((c) => c.id);
  // Evidence that only ranks candidates is unread without one.
  const [
    { owners: acceptingOwners, heads: acceptingHeads },
    nearby,
    legacyProviderPartner,
    historicalTargetIds,
  ] = await Promise.all([
    loadAcceptingOwners(tx, pageCache, candidateIds),
    loadDedupNearby(tx, pageCache, {
      ownerId: owner.id,
      providerAmount: observation.providerAmount,
      date: observation.statementDate,
      ...window,
    }),
    candidateIds.length > 0
      ? loadLegacyProviderPartner(tx, owner)
      : Promise.resolve(null),
    candidateIds.length > 0
      ? loadHistoricalAliasTargets(tx, owner.id)
      : Promise.resolve(new Set<string>()),
  ]);
  const nearbyObs = nearby.observations;

  const acceptingHeadById = new Map(acceptingHeads.map((h) => [h.id, h]));
  const nearbyOwnerById = new Map(nearby.owners.map((o) => [o.id, o]));

  const sameSourceTargetIds = new Set<string>();
  const independentTargetIds = new Set<string>();
  const acceptedCandidateIds = new Set<string>();
  const ownersByTxId = new Map<string, BankDedupOwner[]>();

  for (const accOwner of acceptingOwners) {
    if (!accOwner.acceptedTransactionId) continue;
    acceptedCandidateIds.add(accOwner.acceptedTransactionId);
    if (!accOwner.withdrawnAt && !accOwner.supersededByEventId) {
      const head = accOwner.currentObservationId
        ? acceptingHeadById.get(accOwner.currentObservationId)
        : undefined;
      const booked = ownersByTxId.get(accOwner.acceptedTransactionId) ?? [];
      booked.push({
        source: accOwner.source,
        identityKind: accOwner.identityKind,
        batchId: head?.batchId ?? null,
        physicalImportId: head?.physicalImportId ?? null,
      });
      ownersByTxId.set(accOwner.acceptedTransactionId, booked);
    }
    if (
      accOwner.source === owner.source &&
      !accOwner.withdrawnAt &&
      !accOwner.supersededByEventId
    ) {
      sameSourceTargetIds.add(accOwner.acceptedTransactionId);
    }
    if (
      !accOwner.withdrawnAt &&
      !accOwner.supersededByEventId &&
      !accOwner.replacementObservationId &&
      accOwner.disposition === "open" &&
      accOwner.reviewState === "ready" &&
      independentBankEvents(
        { event: owner, head: observation },
        {
          event: accOwner,
          head: accOwner.currentObservationId
            ? acceptingHeadById.get(accOwner.currentObservationId)
            : undefined,
        },
      )
    ) {
      independentTargetIds.add(accOwner.acceptedTransactionId);
    }
  }

  const peers: BankDedupPeer[] = [];
  for (const peerObs of nearbyObs) {
    const peerOwner = nearbyOwnerById.get(peerObs.eventId);
    if (!peerOwner || peerOwner.currentObservationId !== peerObs.id) continue;
    const peerMatch = matchStatementAccount(
      buildStatementRow(peerObs),
      accounts,
    );
    const onSameAccount =
      peerOwner.accountId === resolvedAccount.id ||
      (peerMatch.kind === "matched" &&
        peerMatch.account.id === resolvedAccount.id) ||
      (peerOwner.acceptedTransactionId !== null &&
        candidateIds.includes(peerOwner.acceptedTransactionId));
    peers.push({
      occurrenceId: peerOwner.id,
      source: peerOwner.source,
      identityKind: peerOwner.identityKind,
      reviewState: peerOwner.reviewState,
      disposition: peerOwner.disposition,
      statementDate: peerObs.statementDate,
      providerAmount: peerObs.providerAmount,
      rawDescription: peerObs.rawDescription,
      merchant: peerObs.merchant,
      accountDescriptor: peerObs.accountDescriptor,
      batchId: peerObs.batchId,
      physicalImportId: peerObs.physicalImportId,
      transactionId: peerOwner.acceptedTransactionId,
      onSameAccount,
      deferredToProviderId: null,
    });
  }

  return {
    owner: {
      id: owner.id,
      source: owner.source,
      identityKind: owner.identityKind,
      reviewState: owner.reviewState,
      disposition: owner.disposition,
    },
    observation: {
      statementDate: observation.statementDate,
      providerAmount: observation.providerAmount,
      rawDescription: observation.rawDescription,
      merchant: observation.merchant,
      accountDescriptor: observation.accountDescriptor,
      batchId: observation.batchId,
      physicalImportId: observation.physicalImportId,
    },
    candidates: windowCandidates.map((c) => ({
      id: c.id,
      shortcode: c.shortcode,
      accountId: c.accountId,
      amount: c.amount,
      status: c.status,
      postedDate: c.postedDate,
      transactionDate: c.transactionDate,
      rawDescription: c.rawDescription,
      merchant: c.merchant,
      owners: ownersByTxId.get(c.id) ?? [],
    })),
    peers,
    sameSourceTargetIds,
    independentTargetIds,
    acceptedCandidateIds,
    historicalTargetIds,
    legacyProviderPartner,
    sameDecisionTxIds,
    distinctDecisionTxIds,
  };
}

export type BankCreateKind =
  | { kind: "create"; transactionKind: FinancialTransactionKind }
  | { kind: "hold"; reason: "unclassified_statement_kind" };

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
  options?: Pick<
    ReconcileBankTransactionOptions,
    "kindHint" | "counterpartyHint" | "allowSignKind"
  >;
}): BankCreateKind {
  if (input.explicitKind)
    return { kind: "create", transactionKind: input.explicitKind };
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
  )
    return { kind: "hold", reason: "unclassified_statement_kind" };
  return { kind: "create", transactionKind: kindOutcome.kind };
}

type SourceRecordRow = typeof sourceTransactionRecord.$inferSelect;

/** Every name a payment-app account goes by: its own, its issuer's and its export aliases. */
function accountNames(account: EnrichedAccount): string[] {
  return [
    account.name,
    ...account.institutions,
    ...account.sourceAliases.map((alias) => alias.alias),
  ];
}

/**
 * Ignores a statement record without booking it. The disposition sits on the
 * record, so a member can reopen it, and every question it raised closes.
 */
async function ignoreStatementRecord(
  tx: Database,
  input: {
    record: SourceRecordRow;
    owner: SourceRecordRow;
    actor: ActorContext;
    reason: SourceTransactionRecordDispositionReason;
    note: string;
    standingRule?: string;
    pageCache: BankReconcilePageCache | undefined;
  },
): Promise<void> {
  const { record, owner, actor, pageCache } = input;
  const updatedAt = new Date();
  await repositoryQueries(tx)
    .update(sourceTransactionRecord)
    .set({
      disposition: "ignored",
      dispositionReason: input.reason,
      dispositionNote: input.note,
      updatedAt,
    })
    .where(eq(sourceTransactionRecord.id, owner.id));
  if (pageCache) {
    syncPageCacheRecord(pageCache, {
      ...owner,
      disposition: "ignored",
      dispositionReason: input.reason,
      dispositionNote: input.note,
      updatedAt,
    });
  }
  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "sourceTransactionRecord",
      entityId: owner.id,
      action: "update",
      changes: {
        disposition: { from: owner.disposition, to: "ignored" },
        dispositionReason: { from: owner.dispositionReason, to: input.reason },
        dispositionNote: { from: owner.dispositionNote, to: input.note },
        ...(input.standingRule
          ? { standingRule: { from: null, to: input.standingRule } }
          : {}),
      },
    }),
    dismissOpenNeedsYou(tx, record.id, pageCache),
    ...(owner.id !== record.id
      ? [dismissOpenNeedsYou(tx, owner.id, pageCache)]
      : []),
  ]);
}

/**
 * Whether a payment-app row only passes a card or bank charge through: a live
 * transaction on another household account records the same money under the
 * app's name within 3 days, one such transaction per open app row.
 */
async function isP2pPassThrough(
  tx: Database,
  input: {
    record: SourceRecordRow;
    resolvedAccount: EnrichedAccount;
    accounts: readonly EnrichedAccount[];
    effectiveAmount: bigint;
    vendorName: PaymentAppVendorName;
    peers: readonly BankDedupPeer[];
  },
): Promise<boolean> {
  const { record, resolvedAccount, effectiveAmount } = input;
  const minDate = shiftPlainDate(record.statementDate, -POSTING_WINDOW_DAYS);
  const maxDate = shiftPlainDate(record.statementDate, POSTING_WINDOW_DAYS);
  const rows = await repositoryQueries(tx)
    .select({
      accountId: financialTransaction.accountId,
      amount: financialTransaction.amount,
      transactionDate: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
      rawDescription: financialTransaction.rawDescription,
      merchant: financialTransaction.merchant,
    })
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        ne(financialTransaction.accountId, resolvedAccount.id),
        eq(financialTransaction.amount, effectiveAmount),
        ne(financialTransaction.status, "void"),
        or(
          and(
            gte(financialTransaction.transactionDate, minDate),
            lte(financialTransaction.transactionDate, maxDate),
          ),
          and(
            gte(financialTransaction.postedDate, minDate),
            lte(financialTransaction.postedDate, maxDate),
          ),
        ),
      ),
    );
  const kindById = new Map(
    input.accounts.map((account) => [account.id, account.identity.kind]),
  );
  const rivals = input.peers.filter(
    (peer) =>
      peer.onSameAccount &&
      peer.transactionId === null &&
      peer.disposition === "open" &&
      peer.providerAmount === record.providerAmount,
  ).length;
  return matchesP2pPassThrough(
    {
      accountId: resolvedAccount.id,
      statementDate: record.statementDate,
      amountMinor: effectiveAmount,
      vendorName: input.vendorName,
    },
    rows.flatMap((row) => {
      const date = row.transactionDate ?? row.postedDate;
      const accountKind = kindById.get(row.accountId);
      return date && accountKind
        ? [
            {
              accountId: row.accountId,
              accountKind,
              date,
              amountMinor: row.amount,
              rawDescription: row.rawDescription,
              merchant: row.merchant,
            },
          ]
        : [];
    }),
    rivals,
  );
}

/**
 * An open `nq` question purchase reconciliation could settle: never a
 * `world_anomaly`, any other `alert`, or a missing-fact card, which stay open
 * for the member and must not re-trigger `reconcilePurchaseOrder`.
 */
const reconcilableQuestion = sql`nq.kind <> ${"world_anomaly"}
  AND nq.urgency IS DISTINCT FROM ${sqlEnumConstant(needsYouQuestionUrgency, "alert")}
  AND NOT coalesce(nq.metadata ? 'missingFact', false)`;

/** An automated upgrade a newly attached statement record brings its target. */
type AttachUpgrade = {
  isLiveSync?: boolean;
};

/**
 * Apply settlement evidence on attach. Descriptive fields may also improve
 * when the incoming source is more authoritative and the member has not
 * pinned the booking or decided its kind or merchant.
 */
async function upgradeAttachedBooking(
  tx: Database,
  input: {
    record: SourceRecordRow;
    owner: SourceRecordRow;
    resolvedAccount: EnrichedAccount;
    targetTxId: FinancialTransactionId;
    dateKind: ImportDateKind;
    pageCache: BankReconcilePageCache | undefined;
    actor: ActorContext;
    observationDescription?: string;
  } & AttachUpgrade,
): Promise<{ promotedToPosted: boolean }> {
  const { record, targetTxId } = input;
  const q = repositoryQueries(tx);
  const [target] = await q
    .select({
      status: financialTransaction.status,
      postedDate: financialTransaction.postedDate,
      proofTier: financialTransaction.proofTier,
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
      sourceCategory: financialTransaction.sourceCategory,
      memberDecided: sql<boolean>`EXISTS (
        SELECT 1 FROM ${decision} d
        WHERE d.subject = ${`financialTransaction:${targetTxId}`}
          AND d.channel = ${"assignment"}
          AND d.slot IN (${"kind"}, ${"merchant"}))`,
    })
    .from(financialTransaction)
    .where(
      and(
        eq(financialTransaction.id, targetTxId),
        notDeleted(financialTransaction),
      ),
    )
    .limit(1);
  if (!target) return { promotedToPosted: false };
  const status = promoteBankStatus(target.status, record.providerStatus);
  const postedDate = resolveBankPostedDate({
    currentStatus: target.status,
    incomingStatus: record.providerStatus,
    currentPostedDate: target.postedDate,
    incomingPostedDate:
      input.dateKind === "posted" ? record.statementDate : null,
  });
  const patch: Partial<
    Pick<
      FinancialTransactionRow,
      "status" | "postedDate" | "merchant" | "rawDescription" | "sourceCategory"
    >
  > = {};
  if (status !== target.status) patch.status = status;
  if (postedDate !== target.postedDate) patch.postedDate = postedDate;
  if (target.proofTier !== "member_pinned" && !target.memberDecided) {
    const incomingSourceTier = sourceAuthorityTier({
      source: record.source,
      isLiveSync: input.isLiveSync === true,
    });
    const existingSourceTier = await bookedSourceTier(
      tx,
      targetTxId,
      input.owner.id,
    );
    if (
      canSupersedeAutomatedBooking({
        existingProofTier: target.proofTier,
        incomingProofTier: target.proofTier,
        existingSourceTier,
        incomingSourceTier,
      })
    ) {
      const paymentApp = isStoredValueP2pAccount({
        kind: input.resolvedAccount.identity.kind,
        names: accountNames(input.resolvedAccount),
      });
      const description = input.observationDescription || record.rawDescription;
      if (!paymentApp && record.merchant && record.merchant !== target.merchant)
        patch.merchant = record.merchant;
      if (description && description !== target.rawDescription)
        patch.rawDescription = description;
      if (
        record.sourceCategory &&
        record.sourceCategory !== target.sourceCategory
      )
        patch.sourceCategory = record.sourceCategory;
    }
  }
  const changes = computeChanges(target, { ...target, ...patch }, [
    "status",
    "postedDate",
    "merchant",
    "rawDescription",
    "sourceCategory",
  ]);
  if (!changes) return { promotedToPosted: false };
  const [updated] = await q
    .update(financialTransaction)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(financialTransaction.id, targetTxId))
    .returning();
  await logAuditEntry(tx, input.actor, {
    entityKind: "financialTransaction",
    entityId: targetTxId,
    action: "update",
    changes: {
      ...changes,
      upgradedBy: { from: null, to: record.id },
    },
  });
  if (input.pageCache && updated) {
    syncPageCacheRefreshed(
      input.pageCache,
      { id: targetTxId, merchant: target.merchant },
      updated,
    );
  }
  return {
    promotedToPosted: target.status !== "posted" && status === "posted",
  };
}

/** Links the record to an existing transaction and converges it downstream. */
async function attachBankRecord(
  tx: Database,
  input: {
    record: SourceRecordRow;
    owner: SourceRecordRow;
    resolvedAccount: EnrichedAccount;
    candidate: Pick<BankDedupCandidate, "id" | "shortcode">;
    rule: BankAttachmentRule;
    dateKind: ImportDateKind;
    actor: ActorContext;
    skipDownstream?: boolean;
    pageCache: BankReconcilePageCache | undefined;
    observationDescription?: string;
  } & AttachUpgrade,
): Promise<ReconcileBankTransactionResult> {
  const { record, owner, resolvedAccount, candidate, rule, actor, pageCache } =
    input;
  const q = repositoryQueries(tx);
  const targetTxId = parseEntityId("financialTransaction", candidate.id);
  const nextOwnerAccountId = owner.accountId ?? resolvedAccount.id;
  const updatedAt = new Date();
  await q
    .update(sourceTransactionRecord)
    .set({
      acceptedTransactionId: targetTxId,
      accountId: nextOwnerAccountId,
      updatedAt,
    })
    .where(eq(sourceTransactionRecord.id, owner.id));
  if (pageCache) {
    syncPageCacheAttached(
      pageCache,
      {
        ...owner,
        acceptedTransactionId: targetTxId,
        accountId: nextOwnerAccountId,
        updatedAt,
      },
      targetTxId,
    );
  }

  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "sourceTransactionRecord",
      entityId: owner.id,
      action: "update",
      changes: {
        acceptedTransactionId: { from: null, to: targetTxId },
        attachmentRule: { from: null, to: rule },
        ...(owner.accountId === null
          ? { accountId: { from: null, to: nextOwnerAccountId } }
          : {}),
      },
    }),
    dismissOpenNeedsYou(tx, record.id, pageCache),
    ...(owner.id !== record.id
      ? [dismissOpenNeedsYou(tx, owner.id, pageCache)]
      : []),
  ]);
  const { promotedToPosted } = await upgradeAttachedBooking(tx, {
    record,
    owner,
    resolvedAccount,
    targetTxId,
    dateKind: input.dateKind,
    pageCache,
    actor,
    ...(input.observationDescription !== undefined
      ? { observationDescription: input.observationDescription }
      : {}),
    ...(input.isLiveSync !== undefined ? { isLiveSync: input.isLiveSync } : {}),
  });

  const ftEntity = "financialTransaction";
  const [attachedTx] = await q
    .select({
      id: financialTransaction.id,
      kind: financialTransaction.kind,
      status: financialTransaction.status,
      ledgerTransferId: financialTransaction.ledgerTransferId,
      amount: financialTransaction.amount,
      // The purchase reconciler's no-op inputs, read here so a caller can skip it.
      hasAllocation: sql<boolean>`EXISTS (
        SELECT 1 FROM "FinancialTransactionAllocation" fa
        WHERE fa."transactionId" = "FinancialTransaction".id AND ${notDeleted("fa")})`,
      hasBookedExpense: sql<boolean>`EXISTS (
        SELECT 1 FROM "Expense" e
        WHERE e."bookingTransactionCode" = "FinancialTransaction".shortcode AND ${notDeleted("e")})`,
      hasOpenQuestion: sql<boolean>`EXISTS (
        SELECT 1 FROM "NeedsYouQuestion" nq
        WHERE nq.status = ${needsYouQuestionStatus.enum.open}
          AND ${reconcilableQuestion}
          AND ((nq."primaryEntity" = ${ftEntity} AND nq."primaryEntityId" = "FinancialTransaction".id)
            OR (nq."secondaryEntity" = ${ftEntity} AND nq."secondaryEntityId" = "FinancialTransaction".id)))`,
    })
    .from(financialTransaction)
    .where(
      and(
        eq(financialTransaction.id, targetTxId),
        notDeleted(financialTransaction),
      ),
    )
    .limit(1);
  if (attachedTx) {
    await runDownstreamConvergence(tx, attachedTx, actor, input.skipDownstream);
  }
  if (promotedToPosted) {
    await snapAllocatedForeignPurchasesAfterCommit(tx, targetTxId);
  }

  return {
    kind: "attached",
    sourceRecordId: record.id,
    transactionId: targetTxId,
    transactionShortcode: candidate.shortcode,
    rule,
    needsPurchaseReconcile: attachedTx
      ? bankPurchaseReconcileNeeded(attachedTx)
      : false,
  };
}

/** The stored AI recommendation on a NeedsYou card. */
type CardSuggestion = {
  actionId: string;
  confidence: number;
  rationale: string;
  proposedRule?: unknown;
};

const suggestionMetadata = (suggestion: CardSuggestion | null) =>
  suggestion
    ? {
        aiSuggestion: {
          ...suggestion,
          rationale: suggestion.rationale.trim() || "Model recommendation.",
        },
      }
    : {};

/**
 * One `duplicate_or_conflict` card per record (`duplicate:bank:<recordId>`):
 * a `merge_same` action per candidate and one `keep_distinct` for all of
 * them. A single candidate also fills the secondary columns. Per-pair cards
 * an earlier version opened for these candidates close.
 */
async function openDuplicateQuestion(
  tx: Database,
  input: {
    record: SourceRecordRow;
    owner: SourceRecordRow;
    resolvedAccount: EnrichedAccount;
    candidates: readonly BankDedupCandidate[];
    clusterKey: string;
    suggestion: CardSuggestion | null;
    pageCache: BankReconcilePageCache | undefined;
  },
): Promise<void> {
  const { record, owner, candidates } = input;
  const only = candidates.length === 1 ? candidates[0] : undefined;
  await Promise.all(
    candidates.map((candidate) =>
      dismissNeedsYouByDedupeKey(
        tx,
        `duplicate:bank:${record.id}:${candidate.id}`,
      ),
    ),
  );
  const base = { sourceRecordId: record.id, eventId: owner.id };
  await upsertNeedsYouQuestion(tx, {
    dedupeKey: `duplicate:bank:${record.id}`,
    kind: "duplicate_or_conflict",
    clusterKey: input.clusterKey,
    prompt: only
      ? "Is this statement record the same transaction as the existing bank transaction?"
      : `Is this statement record the same transaction as one of ${candidates.length} existing bank transactions?`,
    primaryEntity: "sourceTransactionRecord",
    primaryEntityId: record.id,
    primaryShortcode: record.shortcode,
    secondaryEntity: only ? "financialTransaction" : null,
    secondaryEntityId: only?.id ?? null,
    secondaryShortcode: only?.shortcode ?? null,
    memberPartyId: input.resolvedAccount.ledgerPartyId ?? null,
    actions: [
      ...candidates.map((candidate) => ({
        id: `same:${candidate.id}`,
        label: `Same transaction (${candidate.shortcode})`,
        kind: "merge_same" as const,
        payload: {
          ...base,
          transactionId: candidate.id,
          secondaryEntity: "financialTransaction",
          secondaryId: candidate.id,
          secondaryShortcode: candidate.shortcode,
        },
      })),
      {
        id: "distinct",
        label: only
          ? `Different transactions (${only.shortcode})`
          : "Different from all of these",
        kind: "keep_distinct" as const,
        payload: {
          ...base,
          candidateIds: candidates.map((candidate) => candidate.id),
          ...(only ? { transactionId: only.id } : {}),
        },
      },
    ],
    metadata: {
      eventId: owner.id,
      candidates: candidates.map((candidate) => ({
        entity: "financialTransaction",
        id: candidate.id,
        shortcode: candidate.shortcode,
        label: candidate.merchant ?? candidate.rawDescription,
      })),
      ...suggestionMetadata(input.suggestion),
    },
  });
  input.pageCache?.openNeedsYouRecordIds.add(record.id);
}

/**
 * One `triage_decision` card per record (`triage:bank:<recordId>`): a
 * `classify_kind` action per kind, the recommendation first, and an ignore.
 */
async function openTriageQuestion(
  tx: Database,
  input: {
    record: SourceRecordRow;
    owner: SourceRecordRow;
    resolvedAccount: EnrichedAccount;
    clusterKey: string;
    suggestedKind: FinancialTransactionKind | null;
    suggestion: Omit<CardSuggestion, "actionId"> | null;
    metadata?: Record<string, unknown>;
    pageCache: BankReconcilePageCache | undefined;
  },
): Promise<void> {
  const { record, owner, suggestedKind } = input;
  const kinds = suggestedKind
    ? [
        suggestedKind,
        ...financialTransactionKind.options.filter((k) => k !== suggestedKind),
      ]
    : financialTransactionKind.options;
  await upsertNeedsYouQuestion(tx, {
    dedupeKey: `triage:bank:${record.id}`,
    kind: "triage_decision",
    clusterKey: input.clusterKey,
    prompt: "What kind of transaction is this statement record?",
    primaryEntity: "sourceTransactionRecord",
    primaryEntityId: record.id,
    primaryShortcode: record.shortcode,
    memberPartyId: input.resolvedAccount.ledgerPartyId ?? null,
    actions: [
      ...kinds.map((kind) => ({
        id: `kind:${kind}`,
        label: kind.replaceAll("_", " "),
        kind: "classify_kind" as const,
        payload: { kind },
      })),
      {
        id: "ignore",
        label: "Not a transaction to book",
        kind: "classify_kind" as const,
        payload: {
          disposition: "ignored",
          dispositionReason: "not_a_purchase",
        },
      },
    ],
    metadata: {
      eventId: owner.id,
      ...input.metadata,
      ...suggestionMetadata(
        suggestedKind && input.suggestion
          ? { ...input.suggestion, actionId: `kind:${suggestedKind}` }
          : null,
      ),
    },
  });
  input.pageCache?.openNeedsYouRecordIds.add(record.id);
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

type AttachOrCreateInput = {
  record: SourceRecordRow;
  owner: SourceRecordRow;
  resolvedAccount: EnrichedAccount;
  accounts: readonly EnrichedAccount[];
  observationDescription: string;
  effectiveAmount: bigint;
  movementClass: StatementEffectiveMovement["movementClass"];
  dateKind: (typeof transactionImport.$inferSelect)["dateKind"];
  decisions: readonly (typeof decision.$inferSelect)[];
  options?: ReconcileBankTransactionOptions;
  actor: ActorContext;
};

/** What the automatic steps learned about a row before it books. */
type BankTriageContext = {
  direction: "inflow" | "outflow";
  clusterKey: string;
  /**
   * Whether automatic steps (rules, payment-app handling, the model) may run:
   * no member kind, caller kind, historical attach-only pass or loan movement.
   */
  automatic: boolean;
  /** The model judge, only when automatic triage may run for this row. */
  triage: BankTriageJudge | undefined;
  budget: BankTriageBudget;
  rule: StandingRuleRecord | null;
  /** The payment app of a stored-value account, when automatic. */
  p2pApp: PaymentAppVendorName | null;
};

type BankCreatePlan = {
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
const weakerProofTier = (
  left: FinancialTransactionProofTier,
  right: FinancialTransactionProofTier,
): FinancialTransactionProofTier =>
  PROOF_TIER_RANK[left] <= PROOF_TIER_RANK[right] ? left : right;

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
  if (input.effectiveAmount > 0n)
    return ASSUMED_SPENDING_ACCOUNT_KINDS.has(input.accountKind)
      ? "purchase"
      : "other";
  return input.accountKind === "credit_card" && input.hasPriorMerchantPurchase
    ? "refund"
    : "other";
}

/** A best-guess (`assumed`) booking raises an alert from `$500`… */
const LARGE_ASSUMED_ALERT_MIN_MINOR = 50_000n;
/** …and a quiet missing fact from `$250`; below that it books silently. */
const MISSING_FACT_SINGLE_ROW_MIN_MINOR = 25_000n;

const absBig = (value: bigint) => (value < 0n ? -value : value);

/** `$12.34` for a minor amount, sign dropped. */
const formatDollars = (minor: bigint) => {
  const cents = absBig(minor);
  return `$${(cents / 100n).toString()}.${(cents % 100n).toString().padStart(2, "0")}`;
};

/**
 * Descriptor shown in an assumed-booking card: prefers `rawDescription` when
 * it carries a richer memo beyond `merchant` (for example `Alex Rivera "Dinner"`
 * over `Alex Rivera`), otherwise `merchant`, then `rawDescription`.
 */
export function assumedSignalDescriptor(
  merchant: string | null,
  rawDescription: string | null,
): string {
  const merch = merchant?.trim() ?? "";
  const raw = rawDescription?.trim() ?? "";
  if (
    raw &&
    (!merch ||
      (raw.length > merch.length &&
        raw.toLowerCase().includes(merch.toLowerCase())))
  ) {
    return raw;
  }
  return merch || raw;
}

/**
 * Whether a payment-app statement row already names both a non-app counterparty
 * and a memo/note, so exporting the payment-app statement would add nothing new.
 */
export function p2pRowHasCounterpartyAndMemo(input: {
  merchant: string | null;
  rawDescription: string | null;
  p2pApp: PaymentAppVendorName;
}): boolean {
  const raw = input.rawDescription?.trim() ?? "";
  const merch = input.merchant?.trim() ?? "";
  const isAppName = (value: string) =>
    value.toLowerCase() === input.p2pApp.toLowerCase() ||
    paymentAppVendorName([value]) === input.p2pApp;

  const quoted = /^(.+?)\s+"([^"]+)"\s*$/u.exec(raw);
  if (quoted) {
    const counterparty = quoted[1]?.trim() ?? "";
    const memo = quoted[2]?.trim() ?? "";
    if (counterparty && memo && !isAppName(counterparty)) return true;
  }

  if (merch && !isAppName(merch) && raw.length > merch.length) {
    const lowerRaw = raw.toLowerCase();
    const lowerMerch = merch.toLowerCase();
    if (lowerRaw.startsWith(lowerMerch)) {
      const remainder = raw
        .slice(merch.length)
        .replace(/^[\s\-—–:"]+/u, "")
        .replace(/["\s]+$/u, "");
      if (remainder.length > 0 && !isAppName(remainder)) return true;
    }
  }
  return false;
}

/**
 * The one card a best-guess (`assumed`) booking raises, read from the row
 * alone with no extra query: a `large_assumed_charge` alert from `$500`, else
 * a quiet `missing_fact` from `$250`, else none. Never both on one
 * transaction. It names the booked transaction, so it never blocks a total.
 */
export function assumedBookingSignal(input: {
  clusterKey: string;
  transaction: { id: string; shortcode: string };
  transactionKind: FinancialTransactionKind;
  /** Cubby convention: positive is money out of the account. */
  effectiveAmount: bigint;
  descriptor: string;
  accountName: string;
  p2pApp: PaymentAppVendorName | null;
  /** True when the row already has both counterparty and memo on the statement. */
  hasP2pDetails?: boolean;
  memberPartyId: string | null;
}): UpsertNeedsYouQuestionInput | null {
  const amount = absBig(input.effectiveAmount);
  const kind = input.transactionKind.replaceAll("_", " ");
  const direction = input.effectiveAmount > 0n ? "payment" : "deposit";
  const what = `${formatDollars(amount)} ${direction} "${input.descriptor}" on ${input.accountName}`;
  const primary = {
    primaryEntity: "financialTransaction",
    primaryEntityId: input.transaction.id,
    primaryShortcode: input.transaction.shortcode,
    memberPartyId: input.memberPartyId,
  };
  const dismiss = {
    id: "dismiss",
    label: "Dismiss",
    kind: "dismiss",
    payload: {},
  } as const;
  // Only money out alerts; an unexplained deposit is a quiet missing fact.
  if (
    input.effectiveAmount > 0n &&
    input.effectiveAmount >= LARGE_ASSUMED_ALERT_MIN_MINOR
  ) {
    const summary = `Booked the ${what} as ${kind} on a best guess.`;
    return {
      dedupeKey: `anomaly:large_assumed_charge:${input.transaction.id}`,
      kind: "world_anomaly",
      urgency: "alert",
      clusterKey: `anomaly:large_assumed_charge:${input.clusterKey}`,
      prompt: summary,
      ...primary,
      actions: [
        {
          id: "acknowledge",
          label: "Acknowledge",
          kind: "acknowledge_alert",
          payload: {},
        },
        dismiss,
      ],
      metadata: {
        anomaly: {
          code: "large_assumed_charge",
          summary,
          amountMinor: Number(input.effectiveAmount),
        },
      },
    };
  }
  if (amount < MISSING_FACT_SINGLE_ROW_MIN_MINOR) return null;
  const fact = `What the ${what} was for.`;
  return {
    dedupeKey: `missing-fact:row:${input.transaction.id}`,
    kind: "triage_decision",
    urgency: "missing_fact",
    clusterKey: input.clusterKey,
    prompt: `Booked as ${kind} on a best guess. ${fact}`,
    ...primary,
    actions: [
      {
        id: "upload_evidence",
        label: "I added the evidence",
        kind: "upload_evidence",
        payload: {},
      },
      dismiss,
    ],
    metadata: {
      missingFact: {
        fact,
        searchesTried: [
          "active standing rules",
          "statement category",
          "merchant history",
        ],
        supplier: "member",
        unblocksCount: 1,
        materialityMinor: Number(amount),
        suggestedDrop:
          input.p2pApp && !input.hasP2pDetails
            ? `Export your ${input.p2pApp} statement to show who this was with and what it was for.`
            : null,
      },
    },
  };
}

/** Opens the alerts and missing facts a booking raised. */
export async function openBookingSignals(
  tx: Database,
  signals: readonly UpsertNeedsYouQuestionInput[],
): Promise<void> {
  for (const signal of signals) await upsertNeedsYouQuestion(tx, signal);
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
    )
      return { kind: "ask" };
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
    )
      return [];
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

/** The duplicate judge's question for an ambiguous row and its candidates. */
function ambiguousDuplicateSubject(
  input: AttachOrCreateInput,
  candidates: readonly BankDedupCandidate[],
): string {
  const { record } = input;
  return duplicateJudgeSubject(
    {
      date: record.statementDate,
      amountMinor: input.effectiveAmount,
      description: input.observationDescription,
      merchant: record.merchant,
      source: record.source,
    },
    candidates.map((candidate) => ({
      id: candidate.id,
      transactionDate: candidate.transactionDate,
      postedDate: candidate.postedDate,
      description: candidate.rawDescription,
      merchant: candidate.merchant,
      bookedBySources: candidate.owners.map((booked) => booked.source),
    })),
  );
}

/** Other household members' full and short names visible from the account roster. */
function otherHouseholdMemberNames(
  accounts: readonly EnrichedAccount[],
  resolvedAccount: EnrichedAccount,
): { fullNames: string[]; shortNames: string[]; allNames: string[] } {
  const fullNames = new Set<string>();
  const shortNames = new Set<string>();
  for (const acc of accounts) {
    const party = acc.ledgerParty;
    if (!party || party.kind !== "member") continue;
    if (
      resolvedAccount.ledgerPartyId &&
      party.id === resolvedAccount.ledgerPartyId
    )
      continue;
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

/** The counterparty question for a held payment-app row. */
function heldRowP2pSubject(
  input: AttachOrCreateInput,
  direction: BankTriageContext["direction"],
  app: PaymentAppVendorName,
): string {
  const members = otherHouseholdMemberNames(
    input.accounts,
    input.resolvedAccount,
  );
  return p2pCounterpartySubject({
    app,
    direction,
    amountMinor: input.effectiveAmount,
    description: input.observationDescription,
    merchant: input.record.merchant,
    category: input.record.sourceCategory,
    ...(members.allNames.length ? { householdMembers: members.allNames } : {}),
  });
}

/** The kind question for a held row on any other account. */
function heldRowKindSubject(input: AttachOrCreateInput): string {
  return statementKindSubject({
    rawDescription: input.observationDescription,
    merchant: input.record.merchant,
    sourceCategory: input.record.sourceCategory,
    accountKind: input.resolvedAccount.identity.kind,
    amountMinor: input.effectiveAmount,
  });
}

/** How many live transactions on the account move exactly `amount` within 15 days either side. */
async function countSameAmountOnAccount(
  tx: Database,
  input: { accountId: string; amount: bigint; date: string },
): Promise<number> {
  const min = shiftPlainDate(input.date, -15);
  const max = shiftPlainDate(input.date, 15);
  const [row] = await repositoryQueries(tx)
    .select({ count: sql<number>`count(*)::int` })
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        eq(
          financialTransaction.accountId,
          parseEntityId("financialAccount", input.accountId),
        ),
        eq(financialTransaction.amount, input.amount),
        ne(financialTransaction.status, "void"),
        sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate}) BETWEEN ${min}::date AND ${max}::date`,
      ),
    );
  return row?.count ?? 0;
}

/** Book the row as its own charge, no firmer than `proofTier`. */
type CreateDistinct = { create: FinancialTransactionProofTier };

/**
 * An ambiguous duplicate no fungible match settled, put to the model: an
 * attach the collision gate (`isDuplicateAttachAllowed`) admits links it, a
 * confident "distinct" books the row as an inferred new charge. Past that a
 * book-always row attaches only to its closest cross-source fungible twin
 * (never collapsing two same-source rows), else books as an assumed new
 * charge; any other row opens the record's one duplicate card with the
 * recommendation.
 */
export async function settleAmbiguousDuplicate(
  tx: Database,
  input: AttachOrCreateInput,
  context: BankTriageContext,
  candidates: readonly BankDedupCandidate[],
  attach: (
    candidate: BankDedupCandidate,
    rule: BankAttachmentRule,
  ) => Promise<ReconcileBankTransactionResult>,
): Promise<ReconcileBankTransactionResult | CreateDistinct> {
  const { record, effectiveAmount, resolvedAccount } = input;
  const verdict = context.triage
    ? await context.triage.duplicate(
        ambiguousDuplicateSubject(input, candidates),
        context.budget,
      )
    : null;
  const target =
    verdict?.verdict === "attach"
      ? candidates.find(
          (candidate) => candidate.id === verdict.targetTransactionId,
        )
      : undefined;
  if (
    target &&
    verdict &&
    isDuplicateAttachAllowed({
      confidence: verdict.confidence,
      sameAmountCountOnAccountIn30d: await countSameAmountOnAccount(tx, {
        accountId: resolvedAccount.id,
        amount: effectiveAmount,
        date: record.statementDate,
      }),
      sameMerchantAndAmount:
        fungibleMerchantKey(record.merchant, input.observationDescription) ===
        fungibleMerchantKey(target.merchant, target.rawDescription),
      crossSource: !target.owners.some(
        (owner) => owner.source === record.source,
      ),
    })
  ) {
    return attach(target, "ai_duplicate_judge");
  }
  if (
    verdict?.verdict === "distinct" &&
    isAutoApplyEligible({
      confidence: verdict.confidence,
      absAmountMinor: effectiveAmount,
      kind: "duplicate_distinct",
    })
  ) {
    return { create: "inferred" };
  }
  if (input.options?.bookAlways) {
    // Only a cross-source twin may absorb the row: two same-source rows are
    // two real charges until a gate-admitted verdict or a member says not.
    const closest = closestFungibleCandidate(
      { ...record, rawDescription: input.observationDescription },
      candidates,
    );
    if (closest && !closest.owners.some((o) => o.source === record.source))
      return attach(closest, "book_always_fallback");
    // Same-source twins alone are separate charges in one export (two
    // transit taps): the row keeps its kind's tier. An unmatched cross-source
    // candidate leaves its existence a guess.
    const sameSourceOnly = candidates.every(
      (candidate) =>
        candidate.owners.length > 0 &&
        candidate.owners.every((owner) => owner.source === record.source),
    );
    return { create: sameSourceOnly ? "inferred" : "assumed" };
  }
  await openDuplicateQuestion(tx, {
    record,
    owner: input.owner,
    resolvedAccount: input.resolvedAccount,
    candidates,
    clusterKey: context.clusterKey,
    pageCache: input.options?.pageCache,
    suggestion:
      verdict && (target || verdict.verdict === "distinct")
        ? {
            actionId: target ? `same:${target.id}` : "distinct",
            confidence: verdict.confidence,
            rationale: verdict.rationale,
          }
        : null,
  });
  return {
    kind: "ambiguous_duplicate",
    sourceRecordId: record.id,
    candidateIds: candidates.map((c) => c.id),
  };
}

/** The kind from a member Decision, an active rule, or the category rules. */
async function baseCreatePlan(
  tx: Database,
  input: AttachOrCreateInput,
  rule: StandingRuleRecord | null,
): Promise<BankCreatePlan> {
  const { record, resolvedAccount, accounts, observationDescription } = input;
  const kindDecision = latestDecision(input.decisions, "assignment", "kind");
  const explicitKind =
    kindDecision?.kind === "set"
      ? financialTransactionKind.safeParse(kindDecision.value)
      : null;
  if (explicitKind?.success) {
    return {
      createKind: { kind: "create", transactionKind: explicitKind.data },
      proofTier: "member_pinned",
      kindSource: null,
      notes: null,
    };
  }
  const ruleOutcome = rule?.outcome.domain === "finance" ? rule.outcome : null;
  const ruleKind = ruleOutcome?.kind ?? null;
  if (rule && ruleKind) {
    let resolvedCategoryId: string | null = null;
    if (ruleOutcome?.spendingCategoryId) {
      const [categoryRow] = await repositoryQueries(tx)
        .select({ id: spendingCategory.id })
        .from(spendingCategory)
        .where(
          and(
            eq(spendingCategory.shortcode, ruleOutcome.spendingCategoryId),
            notDeleted(spendingCategory),
          ),
        )
        .limit(1);
      resolvedCategoryId = categoryRow?.id ?? null;
    }
    return {
      createKind: { kind: "create", transactionKind: ruleKind },
      proofTier: "inferred",
      kindSource: `standing_rule:${rule.shortcode}`,
      notes: null,
      spendingCategoryId: resolvedCategoryId,
    };
  }
  if (
    !input.options?.kindHint &&
    !input.options?.allowSignKind &&
    input.movementClass === "standard"
  ) {
    const names = accountNames(resolvedAccount);
    const p2pApp = isStoredValueP2pAccount({
      kind: resolvedAccount.identity.kind,
      names,
    })
      ? paymentAppVendorName(names)
      : null;
    if (p2pApp) {
      const members = otherHouseholdMemberNames(accounts, resolvedAccount);
      const memberMatch = matchHouseholdMemberP2p({
        merchant: record.merchant,
        rawDescription: observationDescription,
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
  const historyKind = await loadMerchantHistoryKind(
    tx,
    record.merchant,
    input.effectiveAmount,
    input.options?.pageCache,
  );
  return {
    createKind: decideBankCreateKind({
      explicitKind: null,
      amountMinor: input.effectiveAmount,
      sourceCategory: record.sourceCategory,
      rawDescription: observationDescription,
      merchant: record.merchant,
      accountKind: resolvedAccount.identity.kind,
      movementClass: input.movementClass,
      historyKind,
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

/**
 * The model's plan for a row only its amount's sign classified: a payment-app
 * row asks who the counterparty is, any other row asks its kind. A confident
 * answer under its cap books at `inferred` (`BankCreatePlan`); otherwise the
 * row is `held`, and the record's one triage card opens with the
 * recommendation unless the row books anyway (`openCard: false`). Null when
 * no answer came back, so the row holds as before.
 */
async function triageHeldRow(
  tx: Database,
  input: AttachOrCreateInput,
  context: BankTriageContext & { triage: BankTriageJudge },
  openCard: boolean,
): Promise<BankCreatePlan | "held" | null> {
  const { record, resolvedAccount, effectiveAmount } = input;
  const card = {
    record,
    owner: input.owner,
    resolvedAccount,
    clusterKey: context.clusterKey,
    pageCache: input.options?.pageCache,
  };
  if (context.p2pApp) {
    const classification = await context.triage.p2pCounterparty(
      heldRowP2pSubject(input, context.direction, context.p2pApp),
      context.budget,
    );
    if (!classification) return null;
    const plan = planP2pBooking({
      amountMinor: effectiveAmount,
      vendorName: context.p2pApp,
      passThrough: false,
      classification,
    });
    if (plan.kind === "hold_for_review") {
      if (!openCard) return "held";
      await openTriageQuestion(tx, {
        ...card,
        suggestedKind: plan.recommendation?.transactionKind ?? null,
        suggestion: {
          confidence: classification.confidence,
          rationale: classification.rationale,
        },
        metadata: { p2pPlan: plan },
      });
      return "held";
    }
    if (plan.kind === "pass_through_ignore") return null;
    return {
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
    };
  }

  const answer = await context.triage.statementKind(
    heldRowKindSubject(input),
    context.budget,
  );
  if (!answer) return null;
  const suggestedKind = answer.kind === "uncertain" ? null : answer.kind;
  if (
    suggestedKind &&
    isAutoApplyEligible({
      confidence: answer.confidence,
      absAmountMinor: effectiveAmount,
      kind: suggestedKind,
      // Book-always books a confident answer at any size; the amount cap
      // only decides whether a member must look first.
      allowAnyAmount: input.options?.bookAlways === true,
    })
  ) {
    return {
      createKind: { kind: "create", transactionKind: suggestedKind },
      proofTier: "inferred",
      kindSource: "ai_triage",
      notes: null,
    };
  }
  if (!openCard) return "held";
  await openTriageQuestion(tx, {
    ...card,
    suggestedKind,
    suggestion: {
      confidence: answer.confidence,
      rationale: answer.rationale,
      ...(suggestedKind && {
        proposedRule: proposedKindRule(answer, {
          accountId: resolvedAccount.shortcode,
          direction: context.direction,
          kind: suggestedKind,
        }),
      }),
    },
  });
  return "held";
}

/** Inserts the row's own transaction, links it, and converges downstream. */
async function createBankTransaction(
  tx: Database,
  input: AttachOrCreateInput,
  plan: BankCreatePlan & { transactionKind: FinancialTransactionKind },
  rule: StandingRuleRecord | null,
): Promise<Extract<ReconcileBankTransactionResult, { kind: "created" }>> {
  const { record, owner, resolvedAccount, dateKind, actor } = input;
  const pageCache = input.options?.pageCache;
  const q = repositoryQueries(tx);
  const transactionDate = dateKind === "posted" ? null : record.statementDate;
  const postedDate = dateKind === "posted" ? record.statementDate : null;
  const createdTx = await repositoryTransaction(tx, async (innerTx) =>
    insertPayloadWithIdentity(
      innerTx,
      financialTransaction,
      "financialTransaction",
      {
        shortcode: generateShortcode("financialTransaction"),
        accountId: resolvedAccount.id,
        kind: plan.transactionKind,
        proofTier: plan.proofTier,
        status: record.providerStatus ?? "observed",
        amount: input.effectiveAmount,
        transactionDate,
        postedDate,
        merchant: plan.merchantOverride ?? record.merchant ?? null,
        rawDescription: input.observationDescription || null,
        sourceCategory: record.sourceCategory ?? null,
        notes: plan.notes,
        spendingCategoryId: plan.spendingCategoryId
          ? parseEntityId("spendingCategory", plan.spendingCategoryId)
          : null,
        itemizationExpectation: null,
      },
    ),
  );
  if (rule && plan.kindSource === `standing_rule:${rule.shortcode}`) {
    await recordStandingRuleHit(tx, rule.id);
  }

  const nextOwnerAccountId = owner.accountId ?? resolvedAccount.id;
  const updatedAt = new Date();
  await q
    .update(sourceTransactionRecord)
    .set({
      acceptedTransactionId: createdTx.id,
      accountId: nextOwnerAccountId,
      updatedAt,
    })
    .where(eq(sourceTransactionRecord.id, owner.id));
  if (pageCache) {
    syncPageCacheCreated(
      pageCache,
      {
        ...owner,
        acceptedTransactionId: createdTx.id,
        accountId: nextOwnerAccountId,
        updatedAt,
      },
      createdTx,
    );
  }

  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: createdTx.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          accountId: createdTx.accountId,
          kind: createdTx.kind,
          proofTier: createdTx.proofTier,
          status: createdTx.status,
          amount: createdTx.amount.toString(),
          transactionDate: createdTx.transactionDate,
          postedDate: createdTx.postedDate,
          merchant: createdTx.merchant,
        },
        [
          "accountId",
          "kind",
          "proofTier",
          "status",
          "amount",
          "transactionDate",
          "postedDate",
          "merchant",
        ],
      ),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "sourceTransactionRecord",
      entityId: owner.id,
      action: "update",
      changes: {
        acceptedTransactionId: { from: null, to: createdTx.id },
        ...(owner.accountId === null
          ? { accountId: { from: null, to: nextOwnerAccountId } }
          : {}),
        ...(plan.kindSource
          ? { kindSource: { from: null, to: plan.kindSource } }
          : {}),
      },
    }),
    dismissOpenNeedsYou(tx, record.id, pageCache),
    ...(owner.id !== record.id
      ? [dismissOpenNeedsYou(tx, owner.id, pageCache)]
      : []),
  ]);

  await runDownstreamConvergence(
    tx,
    { id: createdTx.id, kind: createdTx.kind },
    actor,
    input.options?.skipDownstream,
  );

  return {
    kind: "created",
    sourceRecordId: record.id,
    transactionId: createdTx.id,
    transactionShortcode: createdTx.shortcode,
    transactionKind: createdTx.kind,
    proofTier: createdTx.proofTier,
    needsPurchaseReconcile: bankPurchaseReconcileNeeded({
      ...createdTx,
      hasAllocation: false,
      hasBookedExpense: false,
      hasOpenQuestion: false,
    }),
    signals: [],
  };
}

/**
 * The automatic context for a row: its cluster, the model judge and budget
 * when triage may run, its active StandingRule, and its payment app. Nothing
 * automatic runs past a member's kind Decision, a caller's kind, a historical
 * attach-only pass, or a loan movement class.
 */
async function bankTriageContext(
  tx: Database,
  input: AttachOrCreateInput,
): Promise<BankTriageContext> {
  const { record, resolvedAccount, options } = input;
  const kindDecision = latestDecision(input.decisions, "assignment", "kind");
  const automatic =
    !(
      kindDecision?.kind === "set" &&
      financialTransactionKind.safeParse(kindDecision.value).success
    ) &&
    !options?.kindHint &&
    !options?.allowSignKind &&
    !options?.requireHistoricalAttach &&
    input.movementClass === "standard";
  const direction = input.effectiveAmount > 0n ? "outflow" : "inflow";
  const names = accountNames(resolvedAccount);
  return {
    direction,
    automatic,
    clusterKey: financeClusterKey({
      accountShortcode: resolvedAccount.shortcode,
      descriptor: record.merchant ?? input.observationDescription,
      direction,
    }),
    triage: automatic ? options?.aiTriage?.judge : undefined,
    budget: options?.aiTriage?.budget ?? {},
    rule: automatic
      ? matchFinanceStandingRule(
          options?.standingRules ??
            (await loadActiveStandingRules(tx, "finance")),
          {
            accountId: resolvedAccount.shortcode,
            accountKind: resolvedAccount.identity.kind,
            source: record.source,
            direction,
            descriptor: input.observationDescription,
            merchant: record.merchant,
            category: record.sourceCategory,
          },
        )
      : null,
    p2pApp:
      automatic &&
      isStoredValueP2pAccount({ kind: resolvedAccount.identity.kind, names })
        ? paymentAppVendorName(names)
        : null,
  };
}

/**
 * Where a row goes before any kind is chosen, read without writing: ignored by
 * its StandingRule, held as an unproven historical attach, attached to a proven
 * copy or its Tier 1 fungible twin, ignored as a payment-app pass-through, or
 * booked (after the duplicate judge when `ambiguous` lists candidates).
 */
type AttachOrCreateRoute =
  | {
      route: "standing_rule_ignore";
      rule: StandingRuleRecord;
      reason: SourceTransactionRecordDispositionReason;
    }
  | { route: "ownership_conflict" }
  | {
      route: "attach";
      candidate: BankDedupCandidate;
      rule: BankAttachmentRule;
    }
  | { route: "p2p_pass_through"; app: PaymentAppVendorName }
  | { route: "book"; ambiguous: readonly BankDedupCandidate[] | null };

async function routeAttachOrCreate(
  tx: Database,
  input: AttachOrCreateInput,
  context: BankTriageContext,
): Promise<AttachOrCreateRoute> {
  const { record, owner, resolvedAccount, options } = input;
  const { rule } = context;
  // Precedence: a member's kind Decision, then a loan movement class, then an
  // active StandingRule, then the category rules, then the optional model.
  if (rule?.outcome.domain === "finance" && rule.outcome.disposition)
    return {
      route: "standing_rule_ignore",
      rule,
      reason: rule.outcome.dispositionReason ?? "not_a_purchase",
    };

  const dedupContext = await loadBankDedupContext(tx, {
    owner,
    observation: record,
    resolvedAccount,
    effectiveAmount: input.effectiveAmount,
    accounts: input.accounts,
    decisions: input.decisions,
    pageCache: options?.pageCache,
  });
  const dedup = evaluateBankDedup(dedupContext);

  if (options?.requireHistoricalAttach) {
    if (dedup.kind !== "attach") return { route: "ownership_conflict" };
    const stillUnresolved = await repositoryQueries(tx).execute<{
      held: boolean;
    }>(sql`
      SELECT ${sourceOccurrenceHasUnresolvedHistory(sql`${owner.id}::uuid`, sql`${dedup.candidate.id}::uuid`)} AS held
    `);
    if (stillUnresolved.rows[0]?.held) return { route: "ownership_conflict" };
  }

  if (dedup.kind === "attach")
    return { route: "attach", candidate: dedup.candidate, rule: dedup.rule };

  // Tier 1: identical charges of one fungible class pair by count and date.
  let ambiguous = dedup.kind === "ambiguous" ? dedup.candidates : null;
  if (ambiguous) {
    const fungible = settleFungibleDuplicate({
      row: {
        ...record,
        identityKind: owner.identityKind,
        rawDescription: input.observationDescription,
      },
      ownerId: owner.id,
      candidates: ambiguous,
      peers: dedupContext.peers,
    });
    if (fungible.kind === "attach")
      return {
        route: "attach",
        candidate: fungible.candidate,
        rule: "fungible_snapshot_match",
      };
    if (fungible.kind === "create_distinct") ambiguous = null;
  }

  // A payment-app row that mirrors a card or bank charge is the same money.
  if (
    context.p2pApp &&
    (await isP2pPassThrough(tx, {
      record,
      resolvedAccount,
      accounts: input.accounts,
      effectiveAmount: input.effectiveAmount,
      vendorName: context.p2pApp,
      peers: dedupContext.peers,
    }))
  )
    return { route: "p2p_pass_through", app: context.p2pApp };

  return { route: "book", ambiguous };
}

async function attachOrCreateBankTransaction(
  tx: Database,
  input: AttachOrCreateInput,
): Promise<ReconcileBankTransactionResult> {
  const { record, owner, resolvedAccount, options, actor } = input;
  const pageCache = options?.pageCache;
  const context = await bankTriageContext(tx, input);
  const { rule } = context;
  const route = await routeAttachOrCreate(tx, input, context);

  const attach = (
    candidate: Pick<BankDedupCandidate, "id" | "shortcode">,
    attachmentRule: BankAttachmentRule,
  ) =>
    attachBankRecord(tx, {
      record,
      owner,
      resolvedAccount,
      candidate,
      rule: attachmentRule,
      dateKind: input.dateKind,
      actor,
      skipDownstream: options?.skipDownstream,
      pageCache,
      observationDescription: input.observationDescription,
      isLiveSync: options?.isLiveSync === true,
    });

  switch (route.route) {
    case "standing_rule_ignore":
      await recordStandingRuleHit(tx, route.rule.id);
      await ignoreStatementRecord(tx, {
        record,
        owner,
        actor,
        reason: route.reason,
        note: `Ignored by standing rule ${route.rule.shortcode}.`,
        standingRule: route.rule.shortcode,
        pageCache,
      });
      return { kind: "skipped", reason: "standing_rule_ignored" };
    case "ownership_conflict":
      return {
        kind: "needs_review",
        sourceRecordId: record.id,
        reason: "ownership_conflict",
      };
    case "attach":
      return attach(route.candidate, route.rule);
    case "p2p_pass_through":
      await ignoreStatementRecord(tx, {
        record,
        owner,
        actor,
        reason: "duplicate_of_other_source",
        note: `${route.app} row mirrors a card or bank charge.`,
        pageCache,
      });
      return { kind: "skipped", reason: "p2p_pass_through" };
    case "book":
      break;
  }

  // How firmly the row is known to be its own charge, when a judge decided.
  let existenceTier: FinancialTransactionProofTier = "member_pinned";
  if (route.ambiguous) {
    const settled = await settleAmbiguousDuplicate(
      tx,
      input,
      context,
      route.ambiguous,
      attach,
    );
    if (!("create" in settled)) return settled;
    existenceTier = settled.create;
  }

  const bookAlways = options?.bookAlways === true;
  let plan = await baseCreatePlan(tx, input, rule);

  // The fast model tier. A row it cannot decide holds behind the record's
  // triage card, unless book-always books it below.
  if (plan.createKind.kind === "hold" && context.triage) {
    const triaged = await triageHeldRow(
      tx,
      input,
      { ...context, triage: context.triage },
      !bookAlways,
    );
    if (triaged === "held" && !bookAlways) {
      return {
        kind: "needs_review",
        sourceRecordId: record.id,
        reason: plan.createKind.reason,
      };
    }
    if (triaged && triaged !== "held") plan = triaged;
  }

  // Book-always: the safest kind at `assumed`; nothing waits on a member.
  let assumed = false;
  if (
    plan.createKind.kind === "hold" &&
    bookAlways &&
    !options?.requireHistoricalAttach
  ) {
    assumed = true;
    const loanMovement = input.movementClass !== "standard";
    const cardInflow =
      input.effectiveAmount < 0n &&
      resolvedAccount.identity.kind === "credit_card" &&
      !loanMovement &&
      !context.p2pApp;
    plan = {
      createKind: {
        kind: "create",
        transactionKind: assumedFallbackKind({
          p2pApp: context.p2pApp,
          effectiveAmount: input.effectiveAmount,
          accountKind: resolvedAccount.identity.kind,
          loanMovement,
          hasPriorMerchantPurchase:
            cardInflow &&
            (await hasPriorMerchantPurchase(tx, record.merchant, pageCache)),
        }),
      },
      proofTier: "assumed",
      kindSource: "assumed_fallback",
      notes: null,
      ...(context.p2pApp ? { merchantOverride: context.p2pApp } : {}),
    };
  }

  if (plan.createKind.kind === "hold") {
    await dismissOpenNeedsYou(tx, record.id, pageCache);
    return {
      kind: "needs_review",
      sourceRecordId: record.id,
      reason: plan.createKind.reason,
    };
  }
  const proofTier = weakerProofTier(plan.proofTier, existenceTier);
  const created = await createBankTransaction(
    tx,
    input,
    { ...plan, proofTier, transactionKind: plan.createKind.transactionKind },
    rule,
  );

  const signal = assumed
    ? assumedBookingSignal({
        clusterKey: context.clusterKey,
        transaction: {
          id: created.transactionId,
          shortcode: created.transactionShortcode,
        },
        transactionKind: created.transactionKind,
        effectiveAmount: input.effectiveAmount,
        descriptor: assumedSignalDescriptor(
          record.merchant,
          input.observationDescription,
        ),
        accountName: resolvedAccount.name,
        p2pApp: context.p2pApp,
        hasP2pDetails: context.p2pApp
          ? p2pRowHasCounterpartyAndMemo({
              merchant: record.merchant,
              rawDescription: input.observationDescription,
              p2pApp: context.p2pApp,
            })
          : false,
        memberPartyId: resolvedAccount.ledgerPartyId ?? null,
      })
    : null;
  const signals = signal ? [signal] : [];
  if (!options?.skipDownstream) await openBookingSignals(tx, signals);
  return { ...created, signals };
}

/** A record by id, deleted included, from the page when it read it. */
async function readSourceRecord(
  tx: Database,
  id: SourceTransactionRecordId,
  pageCache: BankReconcilePageCache | undefined,
): Promise<SourceRecordRow | undefined> {
  if (pageCache?.recordsById.has(id)) return pageCache.recordsById.get(id);
  // includes-deleted: strict current-row guard inspects deletedAt to dismiss stale holds.
  const [row] = await repositoryQueries(tx)
    .select()
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.id, id))
    .limit(1);
  return row;
}

/** Decisions on `subjects` and identity decisions naming them, latest first. */
async function readDecisions(
  tx: Database,
  subjects: readonly string[],
  pageCache: BankReconcilePageCache | undefined,
): Promise<DecisionRow[]> {
  const cached = pageCache ? pageCacheDecisions(pageCache, subjects) : null;
  if (cached) return cached;
  return repositoryQueries(tx)
    .select()
    .from(decision)
    .where(
      or(
        inArray(decision.subject, [...subjects]),
        and(
          eq(decision.channel, "identity"),
          inArray(decision.other, [...subjects]),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
}

/** The live observations of one event. */
async function readEventObservations(
  tx: Database,
  eventId: SourceTransactionRecordId,
  pageCache: BankReconcilePageCache | undefined,
): Promise<SourceRecordRow[]> {
  const cached = pageCache?.eventObservationsByEventId.get(eventId);
  if (cached) return cached.filter((r) => r.deletedAt === null);
  return repositoryQueries(tx)
    .select()
    .from(sourceTransactionRecord)
    .where(
      and(
        eq(sourceTransactionRecord.eventId, eventId),
        notDeleted(sourceTransactionRecord),
      ),
    );
}

/** The import's date kind; `unknown` when the import is gone. */
async function readImportDateKind(
  tx: Database,
  batchId: SourceRecordRow["batchId"],
  pageCache: BankReconcilePageCache | undefined,
): Promise<ImportDateKind> {
  const cached = pageCache?.dateKindByBatchId.get(batchId);
  if (cached) return cached;
  const [batch] = await repositoryQueries(tx)
    .select({ dateKind: transactionImport.dateKind })
    .from(transactionImport)
    .where(
      and(eq(transactionImport.id, batchId), notDeleted(transactionImport)),
    )
    .limit(1);
  return batch?.dateKind ?? "unknown";
}

/**
 * What one statement record needs, read without writing: a dismissal with its
 * result, a zero-amount ignore, an unmapped-account question, a refresh of its
 * booked transaction, or the attach-or-create pass. {@link reconcileBankTransaction}
 * applies it under the money lock; {@link collectBankReconcileAiPrompts} reads
 * it outside the lock to plan the page's model questions.
 */
type BankRecordInspection =
  | {
      step: "dismiss";
      result: Extract<
        ReconcileBankTransactionResult,
        { kind: "skipped" | "needs_review" }
      >;
    }
  | {
      step: "ignore_zero_amount";
      record: SourceRecordRow;
      owner: SourceRecordRow;
    }
  | {
      step: "unmapped";
      record: SourceRecordRow;
      owner: SourceRecordRow;
      row: StatementAccountRow;
      accounts: readonly EnrichedAccount[];
      ambiguousCandidates: readonly EnrichedAccount[];
    }
  | {
      step: "refresh";
      record: SourceRecordRow;
      acceptedTx: FinancialTransactionRow;
      resolvedAccount: EnrichedAccount;
      observationDescription: string;
      effectiveAmount: bigint;
      dateKind: ImportDateKind;
      decisions: readonly DecisionRow[];
    }
  | {
      step: "attach_or_create";
      input: Omit<AttachOrCreateInput, "options" | "actor">;
    };

/**
 * Reads one record through the strict current-row guard, account resolution
 * and effective movement, and says what it needs. Places no write.
 */
async function inspectBankRecord(
  tx: Database,
  recordId: SourceTransactionRecordId,
  options: ReconcileBankTransactionOptions | undefined,
): Promise<BankRecordInspection> {
  const pageCache = options?.pageCache;
  const dismiss = (
    result: Extract<BankRecordInspection, { step: "dismiss" }>["result"],
  ): BankRecordInspection => ({ step: "dismiss", result });

  const record = await readSourceRecord(tx, recordId, pageCache);
  if (!record) return dismiss({ kind: "skipped", reason: "not_current" });

  const owner =
    record.id === record.eventId
      ? record
      : await readSourceRecord(tx, record.eventId, pageCache);
  if (!owner) return dismiss({ kind: "skipped", reason: "not_current" });

  const decisionSubjects = [
    `bank:${owner.id}`,
    `sourceTransactionRecord:${owner.id}`,
    ...(record.id !== owner.id ? [`sourceTransactionRecord:${record.id}`] : []),
    ...(owner.acceptedTransactionId
      ? [`financialTransaction:${owner.acceptedTransactionId}`]
      : []),
  ];
  const decisions = await readDecisions(tx, decisionSubjects, pageCache);

  const currentObsChoice = latestDecision(
    decisions,
    "assignment",
    "currentObservationId",
  );
  const parsedOverrideObsId =
    currentObsChoice?.kind === "set" &&
    typeof currentObsChoice.value === "string" &&
    uuidSchema.safeParse(currentObsChoice.value).success
      ? currentObsChoice.value
      : null;
  const effectiveCurrentObservationId =
    parsedOverrideObsId ?? owner.currentObservationId;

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
    effectiveCurrentObservationId,
    effectiveDisposition,
  });
  if (!guard.current)
    return dismiss({ kind: "skipped", reason: "not_current" });

  if (decisions.some((d) => d.channel === "rejection" && d.kind === "reject"))
    return dismiss({ kind: "skipped", reason: "rejected" });

  if (owner.reviewState !== "ready")
    return dismiss({ kind: "skipped", reason: "review_state_not_ready" });

  // includes-deleted: detect tombstoned accepted transactions so we never recreate money.
  const [acceptedTx] = owner.acceptedTransactionId
    ? await repositoryQueries(tx)
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, owner.acceptedTransactionId))
        .limit(1)
    : [];

  if (
    owner.acceptedTransactionId &&
    (!acceptedTx ||
      acceptedTx.deletedAt !== null ||
      acceptedTx.status === "void")
  )
    return dismiss({
      kind: "skipped",
      reason: "accepted_transaction_inactive",
    });

  // A $0.00 row records no money: ignore it instead of holding it open,
  // unless a member chose to book it.
  if (
    !acceptedTx &&
    isZeroAmountStatementRow(record.providerAmount) &&
    !options?.kindHint &&
    !options?.allowSignKind &&
    !latestDecision(decisions, "assignment", "kind")
  )
    return { step: "ignore_zero_amount", record, owner };

  const accounts =
    options?.preloadedAccounts ?? (await loadLiveEnrichedAccounts(tx));
  const row = buildStatementRow(record);
  const accountDecision = latestDecision(decisions, "assignment", "accountId");
  const accountResolution = resolveDeterministicBankAccount({
    decidedAccountIdOrCode:
      accountDecision?.kind === "set" &&
      typeof accountDecision.value === "string"
        ? accountDecision.value
        : null,
    decisionCleared: accountDecision?.kind === "none",
    existingTransactionAccountId: acceptedTx?.accountId ?? null,
    ownerAccountId: owner.accountId,
    statementRow: row,
    accounts,
  });

  if (accountResolution.kind === "unmapped")
    return {
      step: "unmapped",
      record,
      owner,
      row,
      accounts,
      ambiguousCandidates: accountResolution.ambiguousCandidates,
    };

  const resolvedAccount = accountResolution.account;
  const observationDescription = resolveRawDescription(record);
  const eventObservations = await readEventObservations(
    tx,
    owner.id,
    pageCache,
  );
  const movement = statementEffectiveMovement({
    providerAmountMinor: record.providerAmount,
    description: observationDescription,
    merchant: record.merchant,
    sourceCategory: record.sourceCategory,
    loan: statementLoanInput(
      {
        source: record.source,
        account: record.accountDescriptor,
        providerAccountId: row.providerAccountId,
      },
      resolvedAccount,
      accounts,
      eventObservations,
    ),
  });
  if (movement.reviewReason)
    return dismiss({
      kind: "needs_review",
      sourceRecordId: record.id,
      reason: movement.reviewReason,
    });

  const effectiveAmount = movement.effectiveAmountMinor;
  if (effectiveAmount === 0n)
    return dismiss({ kind: "skipped", reason: "zero_amount" });

  const dateKind = await readImportDateKind(tx, record.batchId, pageCache);

  if (acceptedTx)
    return {
      step: "refresh",
      record,
      acceptedTx,
      resolvedAccount,
      observationDescription,
      effectiveAmount,
      dateKind,
      decisions,
    };

  return {
    step: "attach_or_create",
    input: {
      record,
      owner,
      resolvedAccount,
      accounts,
      observationDescription,
      effectiveAmount,
      movementClass: movement.movementClass,
      dateKind,
      decisions,
    },
  };
}

/**
 * Direct transactional replacement for `bankEvent` reconciler (ADR 0036).
 *
 * Serialized under `withMoneyLock`:
 * 1. Enforces strict current-row guard (dismisses stale holds on non-current rows).
 * 2. Resolves `FinancialAccount` deterministically (Decision -> existing tx ->
 *    `matchStatementAccount()` aliases / card last-4s), opening `NeedsYouQuestion`
 *    (`unmapped_account`) only for genuinely unmapped accounts.
 * 3. Ignores `$0.00` rows, rows an active `StandingRule` ignores, and
 *    payment-app rows that mirror a card or bank charge.
 * 4. Deduplicates cross-source copies, n-to-n identical charges, renamed-
 *    account re-exports, exact twins, `#2809` legacy/positioned-to-provider
 *    upgrades and Tier 1 fungible twins; asks the duplicate judge only when
 *    candidates are not fungible, and opens one `duplicate_or_conflict` card
 *    per record only on genuine ambiguity without `bookAlways`.
 * 5. Derives `kind` and its `proofTier` (member Decision or caller kind:
 *    `member_pinned`; loan movement or category rules: `proven`; then for a
 *    held row an active `StandingRule` or the fast model tier: `inferred`;
 *    with `bookAlways` the safest kind at `assumed`, raising one alert from
 *    $500 or a quiet missing fact from $250), upserts `FinancialTransaction`,
 *    links `SourceTransactionRecord.acceptedTransactionId`, logs `AuditLog`
 *    and converges downstream (`matchTransferPair` or
 *    `reconcilePurchaseOrder`, which may firm the booking up to `proven`). A
 *    refresh applies a member's kind Decision and otherwise keeps the
 *    booking's kind and tier.
 */
export async function reconcileBankTransaction(
  db: Database,
  sourceRecordId: string,
  options?: ReconcileBankTransactionOptions,
): Promise<ReconcileBankTransactionResult> {
  const actor = options?.actor ?? systemActor();
  const pageCache = options?.pageCache;
  return withMoneyLock(db, async (tx) => {
    const recordId = parseEntityId("sourceTransactionRecord", sourceRecordId);
    const inspected = await inspectBankRecord(tx, recordId, options);
    switch (inspected.step) {
      case "dismiss":
        await dismissOpenNeedsYou(tx, recordId, pageCache);
        return inspected.result;
      case "ignore_zero_amount":
        await ignoreStatementRecord(tx, {
          record: inspected.record,
          owner: inspected.owner,
          actor,
          reason: "not_a_purchase",
          note: "Zero-amount statement entry.",
          pageCache,
        });
        return { kind: "skipped", reason: "zero_amount" };
      case "unmapped":
        return openUnmappedAccountQuestion(tx, {
          record: inspected.record,
          owner: inspected.owner,
          row: inspected.row,
          accounts: inspected.accounts,
          ambiguousCandidates: inspected.ambiguousCandidates,
          pageCache,
        });
      case "refresh":
        return refreshAcceptedBankTransaction(tx, {
          record: inspected.record,
          acceptedTx: inspected.acceptedTx,
          resolvedAccount: inspected.resolvedAccount,
          observationDescription: inspected.observationDescription,
          effectiveAmount: inspected.effectiveAmount,
          dateKind: inspected.dateKind,
          decisions: inspected.decisions,
          actor,
          options,
        });
      case "attach_or_create":
        return attachOrCreateBankTransaction(tx, {
          ...inspected.input,
          options,
          actor,
        });
    }
  });
}

/**
 * Every model question one statement history page would ask, planned outside
 * the money lock through the same read-only inspection and routing that
 * {@link reconcileBankTransaction} applies under it. Places no write: a head
 * that settles without the model (guarded, booked, unmapped, ruled, attached
 * or a fungible twin, a payment-app pass-through, or kind-classified) adds
 * nothing. A head whose duplicate is still ambiguous adds only the judge's
 * question (a `distinct` verdict asks its kind under the lock); a held head
 * adds its kind or counterparty question. Heads the page writes before
 * reaching (a copy booked earlier in the page) may add a question the lock
 * never asks; that only warms the cache.
 */
export async function collectBankReconcileAiPrompts(
  db: Database,
  heads: readonly (BankReconcilePageHead & { ownershipConflict?: boolean })[],
  input: {
    accounts: readonly EnrichedAccount[];
    standingRules: readonly StandingRuleRecord[];
  },
): Promise<BankTriagePrompts> {
  const prompts: BankTriagePrompts = {
    duplicateSubjects: [],
    p2pSubjects: [],
    kindSubjects: [],
  };
  if (heads.length === 0) return prompts;
  const pageCache = await loadBankReconcilePageCache(db, heads);
  for (const head of heads) {
    const options: ReconcileBankTransactionOptions = {
      preloadedAccounts: input.accounts,
      standingRules: input.standingRules,
      requireHistoricalAttach: head.ownershipConflict,
      pageCache,
    };
    const inspected = await inspectBankRecord(
      db,
      parseEntityId("sourceTransactionRecord", head.observationId),
      options,
    );
    if (inspected.step !== "attach_or_create") continue;
    const headInput: AttachOrCreateInput = {
      ...inspected.input,
      options,
      actor: systemActor(),
    };
    const context = await bankTriageContext(db, headInput);
    if (!context.automatic) continue;
    const route = await routeAttachOrCreate(db, headInput, context);
    if (route.route !== "book") continue;
    if (route.ambiguous) {
      prompts.duplicateSubjects.push(
        ambiguousDuplicateSubject(headInput, route.ambiguous),
      );
      continue;
    }
    const createPlan = await baseCreatePlan(db, headInput, context.rule);
    if (createPlan.createKind.kind !== "hold") continue;
    if (context.p2pApp)
      prompts.p2pSubjects.push(
        heldRowP2pSubject(headInput, context.direction, context.p2pApp),
      );
    else prompts.kindSubjects.push(heldRowKindSubject(headInput));
  }
  return prompts;
}

/**
 * Direct twin-transaction merge (`#2655`, ADR 0036) under `withMoneyLock`.
 * Re-points `FinancialTransactionAllocation`, `SourceTransactionRecord`, and
 * `Expense.bookingTransactionCode` from loser -> keeper, soft-deletes the loser
 * and records an `Entity.mergedIntoId` redirect, and writes `AuditLog` entries
 * for undo without Assessment or kernel ceremony.
 */
export async function mergeTwinFinancialTransactions(
  db: Database,
  keepId: string,
  loserId: string,
  actor: ActorContext = systemActor(),
  options: Pick<TwinMergeValidationOptions, "allowKeeperTransferEvidence"> & {
    skipDownstream?: boolean;
  } = {},
): Promise<MergeTwinFinancialTransactionsResult> {
  const keepEntityId = parseEntityId("financialTransaction", keepId);
  const loserEntityId = parseEntityId("financialTransaction", loserId);
  if (keepEntityId === loserEntityId) {
    throw createAppError(
      "MERGE_SELF_REFERENCE",
      "Cannot merge a financial transaction into itself.",
    );
  }

  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    // includes-deleted: explicit live check reports missing vs deleted cleanly.
    const rows = await q
      .select()
      .from(financialTransaction)
      .where(inArray(financialTransaction.id, [keepEntityId, loserEntityId]));

    const keeper = rows.find((r) => r.id === keepEntityId);
    const loser = rows.find((r) => r.id === loserEntityId);
    if (!keeper || !loser) {
      throw createAppError(
        "REFERENCED_RECORD_MISSING",
        "One or both financial transactions were not found.",
      );
    }

    const allocations = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            keepEntityId,
            loserEntityId,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    const keeperAllocs = allocations.filter(
      (a) => a.transactionId === keepEntityId,
    );
    const loserAllocs = allocations.filter(
      (a) => a.transactionId === loserEntityId,
    );

    const validation = validateTwinTransactionMerge(
      {
        keeper,
        loser,
        keeperAllocationCount: keeperAllocs.length,
        loserAllocationCount: loserAllocs.length,
      },
      options,
    );
    if (!validation.ok) {
      throw createAppError(validation.code, validation.message);
    }

    const now = new Date();

    // 1. Re-point live FinancialTransactionAllocation rows loser -> keeper.
    const movedAllocs =
      loserAllocs.length > 0
        ? await q
            .update(financialTransactionAllocation)
            .set({ transactionId: keepEntityId, updatedAt: now })
            .where(
              and(
                eq(financialTransactionAllocation.transactionId, loserEntityId),
                notDeleted(financialTransactionAllocation),
              ),
            )
            .returning({ id: financialTransactionAllocation.id })
        : [];

    // 2. Re-point Expense.bookingTransactionCode loser.shortcode -> keeper.shortcode.
    const movedExpenses = await q
      .update(expense)
      .set({ bookingTransactionCode: keeper.shortcode, updatedAt: now })
      .where(
        and(
          eq(expense.bookingTransactionCode, loser.shortcode),
          notDeleted(expense),
        ),
      )
      .returning({ id: expense.id });

    // 3. Re-point SourceTransactionRecord.acceptedTransactionId loser -> keeper.
    const movedSources = await q
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: keepEntityId, updatedAt: now })
      .where(eq(sourceTransactionRecord.acceptedTransactionId, loserEntityId))
      .returning({ id: sourceTransactionRecord.id });

    // 4. Carry forward settlement evidence and fill missing keeper metadata.
    const status = promoteBankStatus(keeper.status, loser.status);
    const enrichedKeeper = {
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
    };
    const keeperEnrichChanges = computeChanges(keeper, enrichedKeeper, [
      "status",
      "transactionDate",
      "postedDate",
      "merchant",
      "rawDescription",
      "sourceCategory",
    ]);
    if (keeperEnrichChanges) {
      await q
        .update(financialTransaction)
        .set({ ...enrichedKeeper, updatedAt: now })
        .where(eq(financialTransaction.id, keepEntityId));
    }

    // 5. Soft-delete loser + set Entity.mergedIntoId redirect (with path compression).
    await q
      .update(financialTransaction)
      .set({ deletedAt: now, updatedAt: now })
      .where(eq(financialTransaction.id, loserEntityId));

    await q
      .update(entityIdentity)
      .set({
        mergedIntoId: keepEntityId,
        deletedAt: sql`coalesce(${entityIdentity.deletedAt}, ${now})`,
      })
      .where(
        or(
          eq(entityIdentity.id, loserEntityId),
          eq(entityIdentity.mergedIntoId, loserEntityId),
        ),
      );

    await q
      .update(searchDocument)
      .set({ deletedAt: now })
      .where(
        and(
          eq(searchDocument.entityKind, "financialTransaction"),
          eq(searchDocument.entityId, loserEntityId),
          notDeleted(searchDocument),
        ),
      );

    // 6. Dismiss stale NeedsYouQuestion rows and write AuditLog undo trail.
    await Promise.all([
      dismissNeedsYouForRecord(tx, "financialTransaction", loserEntityId, {
        includeAlerts: true,
        includeMissingFacts: true,
      }),
      logAuditEntry(tx, actor, {
        entityKind: "financialTransaction",
        entityId: keepEntityId,
        action: "update",
        changes: {
          ...keeperEnrichChanges,
          mergedFrom: { from: null, to: loserEntityId },
          repointedAllocations: { from: 0, to: movedAllocs.length },
          repointedSourceRecords: { from: 0, to: movedSources.length },
        },
      }),
      logAuditEntry(tx, actor, {
        entityKind: "financialTransaction",
        entityId: loserEntityId,
        action: "update",
        changes: {
          mergedIntoId: { from: null, to: keepEntityId },
          deletedAt: { from: null, to: now.toISOString() },
        },
      }),
      ...movedSources.map((src) =>
        logAuditEntry(tx, actor, {
          entityKind: "sourceTransactionRecord",
          entityId: src.id,
          action: "update",
          changes: {
            acceptedTransactionId: { from: loserEntityId, to: keepEntityId },
          },
        }),
      ),
      ...movedExpenses.map((exp) =>
        logAuditEntry(tx, actor, {
          entityKind: "expense",
          entityId: exp.id,
          action: "update",
          changes: {
            bookingTransactionCode: {
              from: loser.shortcode,
              to: keeper.shortcode,
            },
          },
        }),
      ),
    ]);

    const promotedToPosted = keeper.status !== "posted" && status === "posted";
    if (promotedToPosted && !options.skipDownstream) {
      await runDownstreamConvergence(tx, keeper, actor, false);
      await snapForeignPurchasesFxAfterCommit(
        tx,
        [...keeperAllocs, ...loserAllocs].map(
          (allocation) => allocation.purchaseId,
        ),
      );
    }

    return {
      merged: true,
      keepId: keepEntityId,
      keepShortcode: keeper.shortcode,
      loserId: loserEntityId,
      loserShortcode: loser.shortcode,
      repointedAllocations: movedAllocs.length,
      repointedSourceRecords: movedSources.length,
      repointedExpenses: movedExpenses.length,
      promotedToPosted,
    };
  });
}
