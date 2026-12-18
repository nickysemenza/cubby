import {
  arePurchasersCompatible,
  sumMinor,
} from "~/domains/purchase-money/server/policy/order-match";
import {
  completePaymentMatches,
  matchesPaymentCharge,
  uniquePaymentAssignment,
  type ChargeMatchRead,
  type PaymentMatchRead,
} from "~/domains/purchase-money/server/policy/payment-match";

const STRONG_PROVIDER_PREFIXES = ["provider-tx:", "provider:"] as const;
const POSITIONED_PREFIX = "positioned:";

export type SourceTransactionIdentityRecord = {
  source: string;
  identityKind: string | null;
  identityScope: string | null;
  providerIdentity: string | null;
  providerTransactionId: string | null;
  physicalImportId: string | null;
  physicalPosition: number | null;
};

/**
 * Extracts independently verified provider identity keys from live,
 * non-withdrawn `SourceTransactionRecord` rows. Legacy/reviewed rows without
 * a provider transaction ID yield no key and cannot authorize multi-charge
 * auto-folding.
 */
export function extractVerifiedProviderIdentityKeys(
  records: readonly SourceTransactionIdentityRecord[],
): string[] {
  const keys = new Set<string>();
  for (const record of records) {
    const providerTxId = record.providerTransactionId?.trim();
    if (providerTxId) {
      keys.add(`provider-tx:${record.source}:${providerTxId}`);
    }
    const providerIdentity = record.providerIdentity?.trim();
    if (record.identityKind === "provider" && providerIdentity) {
      keys.add(
        `provider:${record.source}:${record.identityScope ?? ""}:${providerIdentity}`,
      );
    }
    if (
      record.identityKind === "positioned" &&
      record.physicalImportId &&
      record.physicalPosition != null &&
      record.physicalPosition > 0
    ) {
      keys.add(
        `${POSITIONED_PREFIX}${record.physicalImportId}:${record.physicalPosition}`,
      );
    }
  }
  return [...keys];
}

function hasStrongProviderKey(keys: readonly string[]): boolean {
  return keys.some((key) =>
    STRONG_PROVIDER_PREFIXES.some((prefix) => key.startsWith(prefix)),
  );
}

function positionedImportIds(keys: readonly string[]): Set<string> {
  const imports = new Set<string>();
  for (const key of keys) {
    if (!key.startsWith(POSITIONED_PREFIX)) continue;
    const rest = key.slice(POSITIONED_PREFIX.length);
    const sep = rest.lastIndexOf(":");
    if (sep > 0) imports.add(rest.slice(0, sep));
  }
  return imports;
}

export type SettlementPaymentLeg = PaymentMatchRead & {
  paymentIndex: number;
  /** Optional printed ticket/reference/description identifying the billed unit. */
  reference?: string | null;
  /** True only for legs backed by explicit order payment evidence (never grand-total fallback). */
  explicit: boolean;
};

export type SettlementExistingAllocation = {
  transactionId: string;
  amountMinor: bigint;
  storedValue: boolean;
};

export type SettlementBankLumpCandidate = {
  purchaseId: string;
  shortcode: string;
  vendorId: string;
  orderId: string | null;
  purchaserId: string | null;
  lifecycleDisposition: string;
  isReplaceableBankLump: boolean;
  lumpExpenseId: string | null;
  lumpCostMinor: bigint | null;
  liveExpenseCount: number;
  liveAllocationCount: number;
  hasRefundOrOffset: boolean;
  isDistinctFromOrder: boolean;
  hasCompetingClaim: boolean;
  hasUnexpectedDependencies: boolean;
};

export type SettlementCandidateCharge = ChargeMatchRead & {
  accountId?: string | null;
  status: string;
  kind: string;
  purchaserId: string | null;
  /** Independently verified provider identity keys from `SourceTransactionRecord`. */
  providerIdentityKeys: readonly string[];
  isDistinctFromOrder: boolean;
  hasRemovedSettlement: boolean;
  hasExternalBooking: boolean;
  allocation:
    | { kind: "unallocated" }
    | {
        kind: "bank_lump";
        allocationAmountMinor: bigint;
        transactionAllocationCount: number;
        lump: SettlementBankLumpCandidate;
      }
    | { kind: "other_purchase"; purchaseId: string };
};

export type OrderSettlementSetInput = {
  order: {
    accepted: boolean;
    vendorId: string;
    purchaserId: string | null;
    orderTotalMinor: bigint | null;
    remainingCapacityMinor: bigint;
    payments: readonly SettlementPaymentLeg[];
    /**
     * Distinct billed units evidenced on the order (e.g., distinct principal
     * ticket/item units). Required to corroborate identical-amount same-day
     * same-card legs when those legs do not carry distinct references.
     */
    distinctBilledUnitCount?: number | null;
    existingAllocations: readonly SettlementExistingAllocation[];
  };
  candidates: readonly SettlementCandidateCharge[];
  competingOrdersByTransactionId?: ReadonlyMap<string, readonly string[]>;
  requiredTransactionId?: string;
};

type OrderSettlementSetMatchedLeg = {
  paymentIndex: number;
  transactionId: string;
  amountMinor: bigint;
  source: "unallocated" | "bank_lump";
  bankLumpPurchaseId: string | null;
};

type OrderSettlementSetBankLump = {
  purchaseId: string;
  shortcode: string;
  lumpExpenseId: string;
  transactionId: string;
  amountMinor: bigint;
};

export type OrderSettlementSetOutcome =
  | {
      kind: "proved";
      legs: OrderSettlementSetMatchedLeg[];
      bankLumpsToFold: OrderSettlementSetBankLump[];
      unallocatedTransactionIds: string[];
      newlySettledMinor: bigint;
      unbackedStoredValueMinor: bigint;
    }
  | {
      kind: "incomplete";
      reason:
        | "order_not_accepted"
        | "missing_payment_proof"
        | "sum_only_without_leg_proof"
        | "invalid_payment_amounts"
        | "missing_remaining_capacity"
        | "missing_matching_charges"
        | "unposted_or_non_purchase_charge"
        | "missing_provider_identity"
        | "missing_distinct_unit_evidence"
        | "required_transaction_missing";
      detail?: string;
    }
  | {
      kind: "ambiguous";
      reason:
        | "multiple_matching_assignments"
        | "extra_plausible_charge"
        | "competing_order";
      candidateTransactionIds: string[];
      competingOrderKeys?: string[];
    }
  | {
      kind: "conflict";
      reason:
        | "payment_total_mismatch"
        | "capacity_mismatch"
        | "ownership_incompatible"
        | "duplicate_provider_identity"
        | "overlapping_already_allocated"
        | "ineligible_bank_lump"
        | "bank_lump_conflict";
      detail?: string;
      transactionIds?: string[];
      purchaseIds?: string[];
    };

function isLumpEligibleForOrder(
  order: OrderSettlementSetInput["order"],
  charge: SettlementCandidateCharge,
  allocation: Extract<
    SettlementCandidateCharge["allocation"],
    { kind: "bank_lump" }
  >,
): boolean {
  const { lump } = allocation;
  return (
    allocation.transactionAllocationCount === 1 &&
    allocation.allocationAmountMinor === charge.amountMinor &&
    lump.vendorId === order.vendorId &&
    lump.orderId === null &&
    lump.lifecycleDisposition === "active" &&
    lump.isReplaceableBankLump &&
    lump.lumpExpenseId !== null &&
    lump.lumpCostMinor === charge.amountMinor &&
    lump.liveExpenseCount === 1 &&
    lump.liveAllocationCount === 1 &&
    !lump.hasRefundOrOffset &&
    !lump.isDistinctFromOrder &&
    !lump.hasCompetingClaim &&
    !lump.hasUnexpectedDependencies &&
    arePurchasersCompatible(order.purchaserId, lump.purchaserId)
  );
}

function consumeExistingAllocations(
  payments: readonly SettlementPaymentLeg[],
  existingAllocations: readonly SettlementExistingAllocation[],
): SettlementPaymentLeg[] | null {
  if (existingAllocations.length === 0) return [...payments];
  const remaining = [...payments];
  for (const alloc of existingAllocations) {
    if (alloc.amountMinor <= 0n) return null;
    const exactTenderIndex = remaining.findIndex(
      (leg) =>
        leg.amountMinor === alloc.amountMinor &&
        (alloc.storedValue
          ? leg.tender === "stored_value"
          : leg.tender === "card"),
    );
    const fallbackUnknownIndex =
      exactTenderIndex >= 0
        ? exactTenderIndex
        : remaining.findIndex(
            (leg) =>
              leg.amountMinor === alloc.amountMinor &&
              leg.tender === "unknown" &&
              !alloc.storedValue,
          );
    if (fallbackUnknownIndex < 0) return null;
    remaining.splice(fallbackUnknownIndex, 1);
  }
  return remaining;
}

function hasDistinctUnitEvidence(
  legs: readonly SettlementPaymentLeg[],
  distinctBilledUnitCount: number | null | undefined,
): boolean {
  if (legs.length < 2) return true;
  // Distinct printed references / ticket numbers on every leg prove distinct units.
  const refs = legs
    .map((leg) => leg.reference?.trim().toLowerCase() ?? "")
    .filter((value) => value.length > 0);
  if (refs.length === legs.length && new Set(refs).size === legs.length) {
    return true;
  }
  // Distinct card digits or distinct charge dates prove distinct billing events.
  const cardSet = new Set(legs.map((leg) => leg.cardLastFour ?? ""));
  if (!cardSet.has("") && cardSet.size === legs.length) return true;
  const dateSet = new Set(
    legs.map((leg) => leg.chargedAt?.toISOString().slice(0, 10) ?? ""),
  );
  if (!dateSet.has("") && dateSet.size === legs.length) return true;
  // Otherwise, require corroborated distinct billed units on the order when provided.
  if (distinctBilledUnitCount != null) {
    return distinctBilledUnitCount >= legs.length;
  }
  return true;
}

function hasVerifiedDistinctIdentitiesForEqualAmountGroup(
  charges: readonly SettlementCandidateCharge[],
): boolean {
  if (charges.length < 2) return true;
  const byAccount = new Map<string, SettlementCandidateCharge[]>();
  for (const charge of charges) {
    const key = charge.accountId ?? "__unknown_account__";
    const list = byAccount.get(key) ?? [];
    list.push(charge);
    byAccount.set(key, list);
  }
  for (const sameAccount of byAccount.values()) {
    if (sameAccount.length < 2) continue;
    // Strong provider IDs on every charge prove distinct charges even across syncs.
    if (sameAccount.every((c) => hasStrongProviderKey(c.providerIdentityKeys)))
      continue;
    // Positioned statement rows without provider IDs only prove distinct charges
    // when every charge in the equal-amount group co-occurs in one physical import.
    const importSets = sameAccount.map((c) =>
      positionedImportIds(c.providerIdentityKeys),
    );
    const sharedImport = [...importSets[0]!].some((importId) =>
      importSets.every((set) => set.has(importId)),
    );
    if (!sharedImport) return false;
  }
  return true;
}

function partitionSettlementCandidates(
  order: OrderSettlementSetInput["order"],
  candidates: readonly SettlementCandidateCharge[],
  existingTxIds: ReadonlySet<string>,
): {
  candidateById: Map<string, SettlementCandidateCharge>;
  ownershipCompatiblePool: SettlementCandidateCharge[];
  ownershipIncompatiblePool: SettlementCandidateCharge[];
} {
  const candidateById = new Map<string, SettlementCandidateCharge>();
  const ownershipCompatiblePool: SettlementCandidateCharge[] = [];
  const ownershipIncompatiblePool: SettlementCandidateCharge[] = [];

  for (const candidate of candidates) {
    if (
      existingTxIds.has(candidate.id) ||
      candidate.allocation.kind === "other_purchase" ||
      candidate.isDistinctFromOrder ||
      candidate.hasRemovedSettlement ||
      candidate.hasExternalBooking
    ) {
      continue;
    }
    if (
      candidate.allocation.kind === "bank_lump" &&
      (candidate.allocation.lump.isDistinctFromOrder ||
        candidate.allocation.lump.vendorId !== order.vendorId)
    ) {
      continue;
    }

    const ownerCompatible =
      arePurchasersCompatible(order.purchaserId, candidate.purchaserId) &&
      (candidate.allocation.kind !== "bank_lump" ||
        arePurchasersCompatible(
          order.purchaserId,
          candidate.allocation.lump.purchaserId,
        ));
    if (!ownerCompatible) {
      ownershipIncompatiblePool.push(candidate);
      continue;
    }
    candidateById.set(candidate.id, candidate);
    ownershipCompatiblePool.push(candidate);
  }
  return { candidateById, ownershipCompatiblePool, ownershipIncompatiblePool };
}

function validateMatchedProviderIdentities(
  order: OrderSettlementSetInput["order"],
  matchedCharges: readonly {
    leg: SettlementPaymentLeg;
    charge: SettlementCandidateCharge;
  }[],
): OrderSettlementSetOutcome | null {
  const ownerByProviderKey = new Map<string, string>();
  for (const { charge } of matchedCharges) {
    if (charge.providerIdentityKeys.length === 0) {
      return {
        kind: "incomplete",
        reason: "missing_provider_identity",
        detail: `transaction ${charge.id} lacks verified provider identity`,
      };
    }
    for (const key of charge.providerIdentityKeys) {
      const priorTxId = ownerByProviderKey.get(key);
      if (priorTxId !== undefined && priorTxId !== charge.id) {
        return {
          kind: "conflict",
          reason: "duplicate_provider_identity",
          transactionIds: [priorTxId, charge.id],
          detail: `transactions ${priorTxId} and ${charge.id} share provider identity ${key}`,
        };
      }
      ownerByProviderKey.set(key, charge.id);
    }
  }

  const byAmount = new Map<
    bigint,
    Array<{ leg: SettlementPaymentLeg; charge: SettlementCandidateCharge }>
  >();
  for (const pair of matchedCharges) {
    const group = byAmount.get(pair.leg.amountMinor) ?? [];
    group.push(pair);
    byAmount.set(pair.leg.amountMinor, group);
  }
  for (const group of byAmount.values()) {
    if (group.length < 2) continue;
    if (
      !hasDistinctUnitEvidence(
        group.map((g) => g.leg),
        order.distinctBilledUnitCount,
      )
    ) {
      return { kind: "incomplete", reason: "missing_distinct_unit_evidence" };
    }
    if (
      !hasVerifiedDistinctIdentitiesForEqualAmountGroup(
        group.map((g) => g.charge),
      )
    ) {
      return {
        kind: "incomplete",
        reason: "missing_provider_identity",
        detail:
          "identical-amount charges on the same account require distinct provider identities or co-occurrence in one statement import",
      };
    }
  }
  return null;
}

function buildProvedSettlementPlan(
  order: OrderSettlementSetInput["order"],
  matchedCharges: readonly {
    leg: SettlementPaymentLeg;
    charge: SettlementCandidateCharge;
  }[],
  unbackedStoredValueMinor: bigint,
): OrderSettlementSetOutcome {
  const bankLumpsToFold: OrderSettlementSetBankLump[] = [];
  const seenLumpPurchaseIds = new Set<string>();
  const unallocatedTransactionIds: string[] = [];
  const resultLegs: OrderSettlementSetMatchedLeg[] = [];

  for (const { leg, charge } of matchedCharges) {
    if (charge.allocation.kind === "bank_lump") {
      if (!isLumpEligibleForOrder(order, charge, charge.allocation)) {
        return {
          kind: "conflict",
          reason: "ineligible_bank_lump",
          purchaseIds: [charge.allocation.lump.purchaseId],
          transactionIds: [charge.id],
        };
      }
      const { lump } = charge.allocation;
      if (seenLumpPurchaseIds.has(lump.purchaseId)) {
        return {
          kind: "conflict",
          reason: "bank_lump_conflict",
          purchaseIds: [lump.purchaseId],
          transactionIds: [charge.id],
        };
      }
      seenLumpPurchaseIds.add(lump.purchaseId);
      bankLumpsToFold.push({
        purchaseId: lump.purchaseId,
        shortcode: lump.shortcode,
        lumpExpenseId: lump.lumpExpenseId!,
        transactionId: charge.id,
        amountMinor: charge.amountMinor,
      });
      resultLegs.push({
        paymentIndex: leg.paymentIndex,
        transactionId: charge.id,
        amountMinor: leg.amountMinor,
        source: "bank_lump",
        bankLumpPurchaseId: lump.purchaseId,
      });
    } else if (charge.allocation.kind === "unallocated") {
      unallocatedTransactionIds.push(charge.id);
      resultLegs.push({
        paymentIndex: leg.paymentIndex,
        transactionId: charge.id,
        amountMinor: leg.amountMinor,
        source: "unallocated",
        bankLumpPurchaseId: null,
      });
    } else {
      return {
        kind: "conflict",
        reason: "overlapping_already_allocated",
        transactionIds: [charge.id],
      };
    }
  }

  const newlySettledMinor = sumMinor(resultLegs.map((l) => l.amountMinor));
  if (
    newlySettledMinor + unbackedStoredValueMinor !==
    order.remainingCapacityMinor
  ) {
    return {
      kind: "conflict",
      reason: "capacity_mismatch",
      detail: "resulting settlement disagrees with remaining order capacity",
    };
  }

  return {
    kind: "proved",
    legs: resultLegs,
    bankLumpsToFold,
    unallocatedTransactionIds,
    newlySettledMinor,
    unbackedStoredValueMinor,
  };
}

/**
 * Pure multi-charge settlement planner.
 *
 * Evaluates an accepted order's explicit payment legs against BOTH unallocated
 * bank postings AND postings held by replaceable bank-lump Purchases using
 * `completePaymentMatches`, refusing sum-only matches, duplicate or unverified
 * provider identities, extra plausible charges, competing orders, ineligible
 * lumps, and any capacity mismatch.
 */
export function planOrderSettlementSet(
  input: OrderSettlementSetInput,
): OrderSettlementSetOutcome {
  const { order, candidates } = input;
  if (!order.accepted) {
    return { kind: "incomplete", reason: "order_not_accepted" };
  }
  if (
    order.orderTotalMinor === null ||
    order.orderTotalMinor <= 0n ||
    order.remainingCapacityMinor <= 0n
  ) {
    return { kind: "incomplete", reason: "missing_remaining_capacity" };
  }

  if (order.payments.length === 0) {
    const plausibleCount = candidates.filter(
      (c) =>
        c.allocation.kind !== "other_purchase" &&
        !c.isDistinctFromOrder &&
        !c.hasRemovedSettlement &&
        c.amountMinor > 0n,
    ).length;
    return {
      kind: "incomplete",
      reason:
        plausibleCount > 0
          ? "sum_only_without_leg_proof"
          : "missing_payment_proof",
    };
  }
  if (order.payments.some((leg) => !leg.explicit)) {
    return { kind: "incomplete", reason: "sum_only_without_leg_proof" };
  }
  if (order.payments.some((leg) => leg.amountMinor <= 0n)) {
    return { kind: "incomplete", reason: "invalid_payment_amounts" };
  }

  const paymentTotalMinor = sumMinor(
    order.payments.map((leg) => leg.amountMinor),
  );
  if (paymentTotalMinor < order.orderTotalMinor) {
    return { kind: "incomplete", reason: "missing_payment_proof" };
  }
  if (paymentTotalMinor > order.orderTotalMinor) {
    return {
      kind: "conflict",
      reason: "payment_total_mismatch",
      detail: `payment legs sum (${paymentTotalMinor}) exceeds order total (${order.orderTotalMinor})`,
    };
  }

  const existingTotalMinor = sumMinor(
    order.existingAllocations.map((a) => a.amountMinor),
  );
  if (
    order.orderTotalMinor - existingTotalMinor !==
    order.remainingCapacityMinor
  ) {
    return {
      kind: "conflict",
      reason: "capacity_mismatch",
      detail:
        "remaining capacity disagrees with order total minus existing allocations",
    };
  }

  const remainingLegs = consumeExistingAllocations(
    order.payments,
    order.existingAllocations,
  );
  if (
    !remainingLegs ||
    sumMinor(remainingLegs.map((l) => l.amountMinor)) !==
      order.remainingCapacityMinor
  ) {
    return {
      kind: "conflict",
      reason: "capacity_mismatch",
      detail: "existing allocations do not correspond to order payment legs",
    };
  }

  const { candidateById, ownershipCompatiblePool, ownershipIncompatiblePool } =
    partitionSettlementCandidates(
      order,
      candidates,
      new Set(order.existingAllocations.map((a) => a.transactionId)),
    );

  const unbackedStoredValueLegs: SettlementPaymentLeg[] = [];
  const legsToMatch: SettlementPaymentLeg[] = [];
  for (const leg of remainingLegs) {
    if (
      leg.tender === "stored_value" &&
      !ownershipCompatiblePool.some((c) => matchesPaymentCharge(leg, c))
    ) {
      unbackedStoredValueLegs.push(leg);
    } else {
      legsToMatch.push(leg);
    }
  }
  if (legsToMatch.length === 0) {
    return { kind: "incomplete", reason: "missing_matching_charges" };
  }
  const unbackedStoredValueMinor = sumMinor(
    unbackedStoredValueLegs.map((l) => l.amountMinor),
  );

  const matched = completePaymentMatches(legsToMatch, ownershipCompatiblePool);
  if (!matched || matched.length !== legsToMatch.length) {
    const eligible = legsToMatch.map((leg) =>
      ownershipCompatiblePool
        .filter((charge) => matchesPaymentCharge(leg, charge))
        .map((charge) => charge.id),
    );
    const assignment = uniquePaymentAssignment(
      eligible,
      legsToMatch.map(
        (payment) =>
          `${payment.amountMinor}|${payment.chargedAt?.getTime() ?? ""}|${payment.cardLastFour ?? ""}|${payment.tender}`,
      ),
    );
    if (assignment === "ambiguous") {
      const candidateTransactionIds = [...new Set(eligible.flat())];
      return {
        kind: "ambiguous",
        reason:
          candidateTransactionIds.length > legsToMatch.length
            ? "extra_plausible_charge"
            : "multiple_matching_assignments",
        candidateTransactionIds,
      };
    }
    if (
      ownershipIncompatiblePool.length > 0 &&
      completePaymentMatches(legsToMatch, [
        ...ownershipCompatiblePool,
        ...ownershipIncompatiblePool,
      ]) !== null
    ) {
      return {
        kind: "conflict",
        reason: "ownership_incompatible",
        transactionIds: ownershipIncompatiblePool.map((c) => c.id),
      };
    }
    return { kind: "incomplete", reason: "missing_matching_charges" };
  }

  if (
    input.requiredTransactionId &&
    !matched.some((leg) => leg.transactionId === input.requiredTransactionId)
  ) {
    return { kind: "incomplete", reason: "required_transaction_missing" };
  }

  const matchedCharges = matched.map((leg) => ({
    leg: legsToMatch[leg.paymentIndex]!,
    charge: candidateById.get(leg.transactionId)!,
  }));

  for (const { leg, charge } of matchedCharges) {
    if (
      !charge ||
      charge.status !== "posted" ||
      charge.kind !== "purchase" ||
      charge.amountMinor <= 0n ||
      charge.amountMinor !== leg.amountMinor
    ) {
      return { kind: "incomplete", reason: "unposted_or_non_purchase_charge" };
    }
  }

  if (input.competingOrdersByTransactionId) {
    for (const { charge } of matchedCharges) {
      const competing = input.competingOrdersByTransactionId.get(charge.id);
      if (competing && competing.length > 0) {
        return {
          kind: "ambiguous",
          reason: "competing_order",
          candidateTransactionIds: [charge.id],
          competingOrderKeys: [...competing],
        };
      }
    }
  }

  const identityIssue = validateMatchedProviderIdentities(
    order,
    matchedCharges,
  );
  if (identityIssue) return identityIssue;

  return buildProvedSettlementPlan(
    order,
    matchedCharges,
    unbackedStoredValueMinor,
  );
}
