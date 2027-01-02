import {
  arePurchasersCompatible,
  sumMinor,
} from "~/domains/purchase-money/server/policy/order-match";
import {
  completeAssignment,
  completePaymentMatches,
  matchesPaymentCharge,
  uniquePaymentAssignment,
  type ChargeMatchRead,
  type PaymentMatchRead,
} from "~/domains/purchase-money/server/policy/payment-match";
import {
  independentBankOccurrences,
  type OccurrenceIdentity,
} from "~/domains/transaction-import/server/repo/statement-evidence";

const KEY_SEP = "\u001f";
const PROVIDER_TX_PREFIX = `provider-tx${KEY_SEP}`;
const PROVIDER_PREFIX = `provider${KEY_SEP}`;
const POSITIONED_PREFIX = `positioned${KEY_SEP}`;

export type SourceTransactionIdentityRecord = {
  id?: string;
  source: string;
  identityKind: string | null;
  identityScope: string | null;
  providerIdentity: string | null;
  providerTransactionId: string | null;
  physicalImportId: string | null;
  physicalPosition: number | null;
  providerStatus?: string | null;
  deletedAt?: Date | null;
  withdrawnAt?: Date | null;
  retiredAt?: Date | null;
  supersededByEventId?: string | null;
  replacementObservationId?: string | null;
  disposition?: string | null;
  reviewState?: string | null;
};

function isCurrentSourceOccurrence(
  record: SourceTransactionIdentityRecord,
): boolean {
  if (
    record.deletedAt != null ||
    record.withdrawnAt != null ||
    record.retiredAt != null ||
    record.supersededByEventId != null ||
    record.replacementObservationId != null ||
    record.providerStatus === "pending"
  ) {
    return false;
  }
  if (record.disposition != null && record.disposition !== "open") {
    return false;
  }
  if (record.reviewState != null && record.reviewState !== "ready") {
    return false;
  }
  return true;
}

type NormalizedCurrentSourceOccurrence =
  | {
      kind: "provider";
      id?: string;
      source: string;
      identityScope: string;
      providerIdentity: string;
      providerTransactionId: string | null;
    }
  | {
      kind: "positioned";
      id?: string;
      source: string;
      identityScope: string | null;
      physicalImportId: string;
      physicalPosition: number;
    };

function normalizeCurrentSourceOccurrence(
  record: SourceTransactionIdentityRecord,
): NormalizedCurrentSourceOccurrence | null {
  if (!isCurrentSourceOccurrence(record)) return null;
  const source = record.source.trim();
  if (record.identityKind === "provider") {
    const identityScope = record.identityScope?.trim();
    const providerIdentity = record.providerIdentity?.trim();
    if (!identityScope || !providerIdentity) return null;
    return {
      kind: "provider",
      id: record.id,
      source,
      identityScope,
      providerIdentity,
      providerTransactionId: record.providerTransactionId?.trim() || null,
    };
  }
  if (
    record.identityKind === "positioned" &&
    record.physicalImportId?.trim() &&
    record.physicalPosition != null &&
    record.physicalPosition > 0
  ) {
    return {
      kind: "positioned",
      id: record.id,
      source,
      identityScope: record.identityScope?.trim() ?? null,
      physicalImportId: record.physicalImportId.trim(),
      physicalPosition: record.physicalPosition,
    };
  }
  return null;
}

/**
 * Extracts independently verified identity keys from current, live, non-pending
 * `SourceTransactionRecord` rows. Never trusts raw `providerTransactionId` on
 * positioned, legacy, or reviewed rows — only verified `provider` rows carry
 * provider identity keys, and `positioned` rows carry only their physical
 * statement import position.
 */
export function extractVerifiedProviderIdentityKeys(
  records: readonly SourceTransactionIdentityRecord[],
): string[] {
  const keys = new Set<string>();
  for (const record of records) {
    const normalized = normalizeCurrentSourceOccurrence(record);
    if (!normalized || !normalized.source) continue;

    if (normalized.kind === "provider") {
      keys.add(
        `${PROVIDER_PREFIX}${normalized.source}${KEY_SEP}${normalized.identityScope}${KEY_SEP}${normalized.providerIdentity}`,
      );
      if (normalized.providerTransactionId) {
        keys.add(
          `${PROVIDER_TX_PREFIX}${normalized.source}${KEY_SEP}${normalized.identityScope}${KEY_SEP}${normalized.providerTransactionId}`,
        );
      }
      continue;
    }

    keys.add(
      `${POSITIONED_PREFIX}${normalized.source}${KEY_SEP}${normalized.physicalImportId}${KEY_SEP}${normalized.physicalPosition}`,
    );
  }
  return [...keys];
}

function occurrencesFromVerifiedKeys(
  chargeId: string,
  keys: readonly string[],
): OccurrenceIdentity[] {
  const result: OccurrenceIdentity[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key.startsWith(PROVIDER_PREFIX)) {
      const parts = key.slice(PROVIDER_PREFIX.length).split(KEY_SEP);
      if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
        result.push({
          id: `${chargeId}:${i}` as OccurrenceIdentity["id"],
          source: parts[0],
          identityKind: "provider",
          identityScope: parts[1],
          providerIdentity: parts[2],
          physicalImportId: null,
          physicalPosition: null,
        });
      }
      continue;
    }
    if (key.startsWith(POSITIONED_PREFIX)) {
      const parts = key.slice(POSITIONED_PREFIX.length).split(KEY_SEP);
      const pos = parts.length === 3 ? Number(parts[2]) : Number.NaN;
      if (
        parts.length === 3 &&
        parts[0] &&
        parts[1] &&
        Number.isInteger(pos) &&
        pos > 0
      ) {
        result.push({
          id: `${chargeId}:${i}` as OccurrenceIdentity["id"],
          source: parts[0],
          identityKind: "positioned",
          identityScope: null,
          providerIdentity: null,
          physicalImportId: parts[1] as OccurrenceIdentity["physicalImportId"],
          physicalPosition: pos,
        });
      }
    }
  }
  return result;
}

function currentOccurrencesForCharge(charge: {
  id: string;
  providerIdentityKeys: readonly string[];
  sourceOccurrences?: readonly SourceTransactionIdentityRecord[];
}): OccurrenceIdentity[] {
  if (charge.sourceOccurrences !== undefined) {
    const out: OccurrenceIdentity[] = [];
    for (let i = 0; i < charge.sourceOccurrences.length; i++) {
      const normalized = normalizeCurrentSourceOccurrence(
        charge.sourceOccurrences[i]!,
      );
      if (!normalized) continue;
      const id = (normalized.id ??
        `${charge.id}:${i}`) as OccurrenceIdentity["id"];
      if (normalized.kind === "provider") {
        out.push({
          id,
          source: normalized.source,
          identityKind: "provider",
          identityScope: normalized.identityScope,
          providerIdentity: normalized.providerIdentity,
          physicalImportId: null,
          physicalPosition: null,
        });
      } else {
        out.push({
          id,
          source: normalized.source,
          identityKind: "positioned",
          identityScope: normalized.identityScope,
          providerIdentity: null,
          physicalImportId:
            normalized.physicalImportId as OccurrenceIdentity["physicalImportId"],
          physicalPosition: normalized.physicalPosition,
        });
      }
    }
    return out;
  }
  return occurrencesFromVerifiedKeys(charge.id, charge.providerIdentityKeys);
}

const GENERIC_PAYMENT_LABEL_RE =
  /^(?:visa|mastercard|amex|american[\s-]+express|discover|card|credit[\s-]+card|debit[\s-]+card|card[\s-]+on[\s-]+file|one[\s-]+time(?:\s+payment)?|auto[\s-]?pay|recurring(?:\s+payment)?|payment|charge|card[\s-]+payment|card[\s-]+charge|apple[\s-]+pay|google[\s-]+pay|paypal|gift[\s-]+card|stored[\s-]+value)(?:[\s:#/-]*(?:ending(?:\s+in)?\s*)?\d{1,4})?(?:[\s:#/-]*\d+)?$/iu;
const GENERIC_CODE_PREFIX_RE =
  /^(?:visa|mastercard|mc|amex|discover|card|credit|debit|payment|pay|charge|chg|fee|autopay|auto|recurring|split|installment|inst|ending|last|acct|account|apple|google|paypal|venmo|zelle|ach|wire|check|cash|gift)$/iu;
const PAYMENT_QUALIFIER_RE =
  /(?<![a-z0-9])(?:(?:(?:american[\s-]+express|credit[\s-]+card|debit[\s-]+card|gift[\s-]+card|stored[\s-]+value|card[\s-]+on[\s-]+file|apple[\s-]+pay|google[\s-]+pay|visa|mastercard|mc|amex|discover|card|acct|account|payment|pay|charge|chg|autopay|auto[\s-]?pay|recurring|paypal|venmo|zelle|ach|wire|check|cash)[\s\-–—_#:•·*/.()[\]]*)+(?:(?:ending(?:\s+in)?|last[\s-]*4(?:\s+digits)?|no\.?|num(?:ber)?|id)[\s\-–—_#:•·*/.()[\]]*)?(?:(?:x{2,}|[*•·]+)[\s\-–—_#:•·*/.()[\]]*)?\d+[)\]]*|(?:ending(?:\s+in)?|last[\s-]*4(?:\s+digits)?)[\s\-–—_#:•·*/.()[\]]*(?:(?:x{2,}|[*•·]+)[\s\-–—_#:•·*/.()[\]]*)?\d+[)\]]*|(?:x{2,}|[*•·]{2,}|[*•·])[\s\-–—_#:•·*/.()[\]]*\d{3,4}[)\]]*)(?![a-z0-9])/giu;
const DATE_TIME_QUALIFIER_RE =
  /(?<![a-z0-9])(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|utc|gmt|pt|pst|pdt|et|est|edt|ct|cst|cdt|mt|mst|mdt))?)(?![a-z0-9])/giu;
const UNIT_KEYWORD_ID_RE =
  /\b(?:e-?ticket|ticket|tkt|passenger|pax|traveler|traveller|seat|baggage|bag|luggage|shipment|ship|parcel|package|pkg|tracking|trk|invoice|inv|confirmation|confirm|conf|pnr|booking|reservation|res|flight|flt|leg|voucher|pass|reference|ref|order|ord|receipt|rcpt)\b(?:\s*(?:(?:#[\s:_–—-]*)|(?:(?:no\.?|num(?:ber)?|id|ref(?:erence)?)[\s:#_.–—-]+))|[\s:#_–—-]+)((?=[a-z0-9_-]*\d)[a-z0-9]+(?:[-_][a-z0-9]+)*)\b/giu;
const PREFIXED_UNIT_CODE_RE =
  /(?<![a-z0-9_-])([a-z]{2,}(?:[-_][a-z0-9]+)*[-_][a-z0-9]*\d[a-z0-9]*|[a-z]{2,}\d{3,}[a-z0-9]*)(?![a-z0-9_-])/giu;
const HASH_UNIT_ID_RE =
  /(?:([a-z]+)[\s:_–—-]*)?#((?=[a-z0-9_-]*\d)[a-z0-9][a-z0-9_-]{2,})(?![a-z0-9_-])/giu;
const LONG_NUMERIC_ID_RE = /(?<![a-z0-9_#-])(\d{6,})(?![a-z0-9_#-])/gu;
const LEADING_UNIT_PREFIX_RE =
  /^(?:e-?ticket|ticket|tkt|invoice|inv|passenger|pax|traveler|traveller|seat|baggage|bag|luggage|shipment|ship|parcel|package|pkg|tracking|trk|confirmation|confirm|conf|pnr|booking|reservation|res|flight|flt|leg|voucher|pass|reference|ref|order|ord|receipt|rcpt|number|num|no|id)(?:[\s\-–—_#:.]+|(?=\d))/iu;

function canonicalizeUnitIdentifier(raw: string): string | null {
  let value = raw
    .trim()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/giu, "")
    .toLowerCase();
  if (!value) return null;

  for (;;) {
    const stripped = value.replace(LEADING_UNIT_PREFIX_RE, "");
    if (stripped === value) break;
    value = stripped.replace(/^[^a-z0-9]+/iu, "");
  }

  const canonical = value.replace(/[\s\-–—_#:/.]+/gu, "");
  if (!canonical || !/\d/u.test(canonical)) return null;
  return canonical;
}

export function extractNormalizedUnitIdentifiers(
  value: string | null | undefined,
): string[] {
  const trimmed = value?.trim();
  if (!trimmed) return [];
  if (GENERIC_PAYMENT_LABEL_RE.test(trimmed)) return [];

  const sanitized = trimmed
    .replace(PAYMENT_QUALIFIER_RE, " ")
    .replace(DATE_TIME_QUALIFIER_RE, " ")
    .trim();
  if (!sanitized || GENERIC_PAYMENT_LABEL_RE.test(sanitized)) return [];
  // Fail closed when whitespace/delimiters split adjacent numeric groups:
  // cannot safely distinguish space-formatted IDs from trailing numeric suffixes.
  if (/\d[\s()[\]–—]+\d/u.test(sanitized)) return [];

  const identifiers = new Set<string>();
  const coveredSpans: Array<readonly [number, number]> = [];
  const isCovered = (match: RegExpExecArray) => {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    return coveredSpans.some(([s, e]) => start < e && end > s);
  };
  const addNormalized = (raw: string, match?: RegExpExecArray) => {
    const canonical = canonicalizeUnitIdentifier(raw);
    if (!canonical) return;
    identifiers.add(canonical);
    if (match?.index !== undefined) {
      coveredSpans.push([match.index, match.index + match[0].length]);
    }
  };

  for (const match of sanitized.matchAll(UNIT_KEYWORD_ID_RE)) {
    const token = match[1];
    if (!token) continue;
    const prefix = token.split(/[-_]/u)[0] ?? "";
    if (GENERIC_CODE_PREFIX_RE.test(prefix)) continue;
    addNormalized(token, match);
  }

  for (const match of sanitized.matchAll(PREFIXED_UNIT_CODE_RE)) {
    const token = match[1];
    if (!token || isCovered(match)) continue;
    const prefix = /^([a-z]+)/iu.exec(token)?.[1] ?? "";
    if (GENERIC_CODE_PREFIX_RE.test(prefix)) continue;
    addNormalized(token, match);
  }

  for (const match of sanitized.matchAll(HASH_UNIT_ID_RE)) {
    const precedingWord = match[1] ?? "";
    const token = match[2];
    if (!token || isCovered(match)) continue;
    if (precedingWord && GENERIC_CODE_PREFIX_RE.test(precedingWord)) continue;
    addNormalized(token, match);
  }

  for (const match of sanitized.matchAll(LONG_NUMERIC_ID_RE)) {
    const token = match[1];
    if (!token || isCovered(match)) continue;
    if (token.replace(/\D/gu, "").length < 6) continue;
    addNormalized(token);
  }

  return [...identifiers].sort();
}

export type SettlementPaymentLeg = PaymentMatchRead & {
  paymentIndex: number;
  /** Optional printed ticket/passenger/shipment identifier for the billed unit. */
  reference?: string | null;
  /** True only when `chargedAt` came from an explicit stated date (not order-date fallback). */
  hasExplicitChargedAt?: boolean;
  /** True only for legs backed by explicit order payment evidence (never grand-total fallback). */
  explicit: boolean;
};

export type SettlementExistingAllocation = {
  transactionId: string;
  accountId?: string | null;
  amountMinor: bigint;
  occurredAt: Date;
  cardLastFours: readonly string[];
  storedValue: boolean;
  status: string;
  kind: string;
  providerIdentityKeys: readonly string[];
  sourceOccurrences?: readonly SourceTransactionIdentityRecord[];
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
  /** True only when the transaction's merchant text or resolved vendor independently agrees with the Purchase's Vendor. */
  confirmsMerchant?: boolean;
  /** Independently verified provider/positioned identity keys from current `SourceTransactionRecord` rows. */
  providerIdentityKeys: readonly string[];
  /** Optional structured current `SourceTransactionRecord` rows for independent occurrence verification. */
  sourceOccurrences?: readonly SourceTransactionIdentityRecord[];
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
     * Distinct billed units on the order scoped by exact unit amount (e.g.
     * two $250 principal lines or one $500 line with quantity 2 -> `25000n => 2`).
     * Required to corroborate identical-amount same-day same-card legs when
     * those legs do not carry distinct structured ticket/passenger/shipment IDs.
     */
    billedUnitsByAmountMinor?: ReadonlyMap<bigint, number>;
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
  confirmsMerchant: boolean;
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

type SettlementChargeEvidence = ChargeMatchRead & {
  accountId?: string | null;
  status: string;
  kind: string;
  providerIdentityKeys: readonly string[];
  sourceOccurrences?: readonly SourceTransactionIdentityRecord[];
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

function areIdentifierListsPairwiseDistinct(
  lists: readonly (readonly string[])[],
): boolean {
  for (let i = 0; i < lists.length; i++) {
    for (let j = i + 1; j < lists.length; j++) {
      const left = lists[i]!;
      const right = lists[j]!;
      for (const a of left) {
        for (const b of right) {
          if (a === b) return false;
          const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
          if (shorter.length >= 4 && longer.startsWith(shorter)) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function hasDistinctUnitEvidence(
  legs: readonly SettlementPaymentLeg[],
  billedUnitsByAmountMinor: ReadonlyMap<bigint, number> | undefined,
): boolean {
  if (legs.length < 2) return true;
  // Distinct structured ticket/passenger/shipment identifiers on every leg prove distinct units.
  const identifierLists = legs.map((leg) =>
    extractNormalizedUnitIdentifiers(leg.reference),
  );
  if (
    identifierLists.every((ids) => ids.length > 0) &&
    areIdentifierListsPairwiseDistinct(identifierLists)
  ) {
    return true;
  }
  // Distinct card digits or distinct charge dates prove distinct billing events.
  const cardSet = new Set(legs.map((leg) => leg.cardLastFour ?? ""));
  if (!cardSet.has("") && cardSet.size === legs.length) return true;
  const dateSet = new Set(
    legs.map((leg) =>
      leg.hasExplicitChargedAt
        ? (leg.chargedAt?.toISOString().slice(0, 10) ?? "")
        : "",
    ),
  );
  if (!dateSet.has("") && dateSet.size === legs.length) return true;
  // Otherwise, require amount-scoped billed units on the order matching this equal-amount group.
  const amountMinor = legs[0]!.amountMinor;
  const matchingUnits = billedUnitsByAmountMinor?.get(amountMinor) ?? 0;
  return matchingUnits >= legs.length;
}

function hasVerifiedDistinctIdentitiesForEqualAmountGroup(
  charges: readonly SettlementChargeEvidence[],
): boolean {
  const bankCharges = charges.filter((c) => !c.storedValue);
  if (bankCharges.length < 2) return true;
  const byAccount = new Map<string, SettlementChargeEvidence[]>();
  for (const charge of bankCharges) {
    const key = charge.accountId ?? "__unknown_account__";
    const list = byAccount.get(key) ?? [];
    list.push(charge);
    byAccount.set(key, list);
  }
  for (const sameAccount of byAccount.values()) {
    if (sameAccount.length < 2) continue;
    const occurrencesList = sameAccount.map((charge) =>
      currentOccurrencesForCharge(charge),
    );
    for (let i = 0; i < occurrencesList.length; i++) {
      for (let j = i + 1; j < occurrencesList.length; j++) {
        const left = occurrencesList[i]!;
        const right = occurrencesList[j]!;
        const provedIndependent = left.some((a) =>
          right.some((b) => independentBankOccurrences(a, b)),
        );
        if (!provedIndependent) return false;
      }
    }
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

function selectLegsToMatchWithStoredValue(
  payments: readonly SettlementPaymentLeg[],
  combinedPool: readonly ChargeMatchRead[],
) {
  const legsToMatch: SettlementPaymentLeg[] = [];
  const unbackedStoredValueLegs: SettlementPaymentLeg[] = [];
  const storedValueEligibility: string[][] = [];
  const storedValueCharges = combinedPool.filter(
    (charge) => charge.storedValue,
  );
  for (const leg of payments) {
    if (leg.tender !== "stored_value") {
      legsToMatch.push(leg);
      continue;
    }
    const eligible = storedValueCharges
      .filter((charge) => matchesPaymentCharge(leg, charge))
      .map((charge) => charge.id);
    if (eligible.length) {
      storedValueEligibility.push(eligible);
      legsToMatch.push(leg);
    } else {
      unbackedStoredValueLegs.push(leg);
    }
  }
  // An unmatched leg with plausible postings cannot safely be treated as
  // unbacked: an eligible posting may belong to more than one printed leg.
  const competingStoredValueIds = completeAssignment(storedValueEligibility)
    ? []
    : [...new Set(storedValueEligibility.flat())];
  return { legsToMatch, unbackedStoredValueLegs, competingStoredValueIds };
}

function validateMatchedProviderIdentities(
  order: OrderSettlementSetInput["order"],
  allMatchedCharges: readonly {
    leg: SettlementPaymentLeg;
    charge: SettlementChargeEvidence;
  }[],
): OrderSettlementSetOutcome | null {
  const ownerByProviderKey = new Map<string, string>();
  for (const { charge } of allMatchedCharges) {
    // Receipt-derived stored-value debits carry no bank statement SourceTransactionRecord.
    if (charge.storedValue) continue;
    const verifiedKeys =
      charge.sourceOccurrences !== undefined
        ? extractVerifiedProviderIdentityKeys(charge.sourceOccurrences)
        : charge.providerIdentityKeys;
    const currentOccurrences = currentOccurrencesForCharge(charge);
    if (verifiedKeys.length === 0 || currentOccurrences.length === 0) {
      return {
        kind: "incomplete",
        reason: "missing_provider_identity",
        detail: `transaction ${charge.id} lacks verified provider identity`,
      };
    }
    for (const key of verifiedKeys) {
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
    Array<{ leg: SettlementPaymentLeg; charge: SettlementChargeEvidence }>
  >();
  for (const pair of allMatchedCharges) {
    if (pair.charge.storedValue) continue;
    const group = byAmount.get(pair.leg.amountMinor) ?? [];
    group.push(pair);
    byAmount.set(pair.leg.amountMinor, group);
  }
  for (const group of byAmount.values()) {
    if (group.length < 2) continue;
    if (
      !hasDistinctUnitEvidence(
        group.map((g) => g.leg),
        order.billedUnitsByAmountMinor,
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
          "identical-amount charges on the same account require independent verified bank occurrences",
      };
    }
  }
  return null;
}

function buildProvedSettlementPlan(
  order: OrderSettlementSetInput["order"],
  newlyMatchedCharges: readonly {
    leg: SettlementPaymentLeg;
    charge: SettlementCandidateCharge;
  }[],
  unbackedStoredValueMinor: bigint,
): OrderSettlementSetOutcome {
  const bankLumpsToFold: OrderSettlementSetBankLump[] = [];
  const seenLumpPurchaseIds = new Set<string>();
  const unallocatedTransactionIds: string[] = [];
  const resultLegs: OrderSettlementSetMatchedLeg[] = [];

  for (const { leg, charge } of newlyMatchedCharges) {
    const confirmsMerchant = charge.confirmsMerchant ?? false;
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
        confirmsMerchant,
        source: "bank_lump",
        bankLumpPurchaseId: lump.purchaseId,
      });
    } else if (charge.allocation.kind === "unallocated") {
      unallocatedTransactionIds.push(charge.id);
      resultLegs.push({
        paymentIndex: leg.paymentIndex,
        transactionId: charge.id,
        amountMinor: leg.amountMinor,
        confirmsMerchant,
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
 * Evaluates an accepted order's explicit payment legs against existing
 * allocations, unallocated bank postings, AND postings held by replaceable
 * bank-lump Purchases using `completePaymentMatches`, refusing sum-only
 * matches, duplicate or unverified provider identities, extra plausible
 * charges, competing orders, ineligible lumps, and any capacity mismatch.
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
    const hasPlausibleCharge = candidates.some(
      (c) =>
        c.allocation.kind !== "other_purchase" &&
        !c.isDistinctFromOrder &&
        !c.hasRemovedSettlement &&
        c.amountMinor > 0n,
    );
    return {
      kind: "incomplete",
      reason: hasPlausibleCharge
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

  if (order.existingAllocations.some((a) => a.amountMinor <= 0n)) {
    return {
      kind: "conflict",
      reason: "capacity_mismatch",
      detail: "existing allocations must be positive",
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

  const existingTxIds = new Set(
    order.existingAllocations.map((a) => a.transactionId),
  );
  if (existingTxIds.size !== order.existingAllocations.length) {
    return {
      kind: "conflict",
      reason: "capacity_mismatch",
      detail: "duplicate transaction in existing allocations",
    };
  }

  const existingById = new Map<string, SettlementChargeEvidence>();
  const existingPool: SettlementChargeEvidence[] = [];
  for (const alloc of order.existingAllocations) {
    const ev: SettlementChargeEvidence = {
      id: alloc.transactionId,
      accountId: alloc.accountId ?? null,
      amountMinor: alloc.amountMinor,
      occurredAt: alloc.occurredAt,
      cardLastFours: alloc.cardLastFours,
      storedValue: alloc.storedValue,
      status: alloc.status,
      kind: alloc.kind,
      providerIdentityKeys: alloc.providerIdentityKeys,
      sourceOccurrences: alloc.sourceOccurrences,
    };
    existingById.set(ev.id, ev);
    existingPool.push(ev);
  }

  // Every existing allocation must be plausibly explainable by at least one order payment leg.
  for (const existingCharge of existingPool) {
    if (
      !order.payments.some((leg) => matchesPaymentCharge(leg, existingCharge))
    ) {
      return {
        kind: "conflict",
        reason: "capacity_mismatch",
        detail: "existing allocation does not match any order payment leg",
        transactionIds: [existingCharge.id],
      };
    }
  }

  const { candidateById, ownershipCompatiblePool, ownershipIncompatiblePool } =
    partitionSettlementCandidates(order, candidates, existingTxIds);

  const combinedPool: SettlementChargeEvidence[] = [
    ...existingPool,
    ...ownershipCompatiblePool,
  ];

  const { legsToMatch, unbackedStoredValueLegs, competingStoredValueIds } =
    selectLegsToMatchWithStoredValue(order.payments, combinedPool);
  if (competingStoredValueIds.length) {
    return {
      kind: "ambiguous",
      reason: "multiple_matching_assignments",
      candidateTransactionIds: competingStoredValueIds.filter(
        (id) => !existingTxIds.has(id),
      ),
    };
  }
  if (legsToMatch.length === 0) {
    return { kind: "incomplete", reason: "missing_matching_charges" };
  }
  const unbackedStoredValueMinor = sumMinor(
    unbackedStoredValueLegs.map((l) => l.amountMinor),
  );

  const matched = completePaymentMatches(legsToMatch, combinedPool);
  if (!matched || matched.length !== legsToMatch.length) {
    const eligible = legsToMatch.map((leg) =>
      combinedPool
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
      const candidateTransactionIds = [...new Set(eligible.flat())].filter(
        (id) => !existingTxIds.has(id),
      );
      return {
        kind: "ambiguous",
        reason:
          new Set(eligible.flat()).size > legsToMatch.length
            ? "extra_plausible_charge"
            : "multiple_matching_assignments",
        candidateTransactionIds,
      };
    }
    if (
      ownershipIncompatiblePool.length > 0 &&
      completePaymentMatches(legsToMatch, [
        ...combinedPool,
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

  // Every existing allocation MUST be part of the complete evidence assignment.
  const matchedTxIds = new Set(matched.map((m) => m.transactionId));
  for (const existingId of existingTxIds) {
    if (!matchedTxIds.has(existingId)) {
      return {
        kind: "conflict",
        reason: "capacity_mismatch",
        detail:
          "existing allocation is not accounted for in matched payment set",
        transactionIds: [existingId],
      };
    }
  }

  const allMatchedCharges: Array<{
    leg: SettlementPaymentLeg;
    charge: SettlementChargeEvidence;
  }> = [];
  const newlyMatchedCharges: Array<{
    leg: SettlementPaymentLeg;
    charge: SettlementCandidateCharge;
  }> = [];

  for (const item of matched) {
    const leg = legsToMatch[item.paymentIndex]!;
    const existingCharge = existingById.get(item.transactionId);
    if (existingCharge) {
      allMatchedCharges.push({ leg, charge: existingCharge });
    } else {
      const cand = candidateById.get(item.transactionId)!;
      allMatchedCharges.push({ leg, charge: cand });
      newlyMatchedCharges.push({ leg, charge: cand });
    }
  }

  if (newlyMatchedCharges.length === 0) {
    return { kind: "incomplete", reason: "missing_matching_charges" };
  }

  if (
    input.requiredTransactionId &&
    !newlyMatchedCharges.some(
      ({ charge }) => charge.id === input.requiredTransactionId,
    )
  ) {
    return { kind: "incomplete", reason: "required_transaction_missing" };
  }

  for (const { leg, charge } of allMatchedCharges) {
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
    for (const { charge } of newlyMatchedCharges) {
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
    allMatchedCharges,
  );
  if (identityIssue) return identityIssue;

  return buildProvedSettlementPlan(
    order,
    newlyMatchedCharges,
    unbackedStoredValueMinor,
  );
}
