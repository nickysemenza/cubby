import { groupBy } from "es-toolkit";

import { computeBipartiteCopyMatches } from "~/domains/financial-transaction/server/policy/bipartite-dedup";
import {
  crossSourceCopyGroup,
  matchesCopyDateAndDescriptor,
  matchesExactTwin,
  renamedAccountCopyGroup,
  renamedCopyStandIns,
  type RenamedCopy,
  type StatementCopy,
} from "~/domains/financial-transaction/server/policy/keyed-historical-attachment";
import {
  canonicalDescriptor,
  deduplicateSourceAliases,
  descriptionAlias,
  externalAlias,
  matchStatementAccount,
  type StatementAccountCandidate,
} from "~/domains/financial-transaction/server/policy/statement-account";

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
export type BankDedupOwner = {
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
