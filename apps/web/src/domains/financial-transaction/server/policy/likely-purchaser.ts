import type {
  FinancialTransactionPurchaserBasis,
  FinancialTransactionPurchaserCertainty,
  FinancialTransactionPurchaserSplit,
} from "@cubby/schemas/financial-transaction-fields";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";

/** Minimum share (3/4 = 75%) required for a non-unanimous history majority. */
const LIKELY_PURCHASER_MAJORITY_NUMERATOR = 3;
const LIKELY_PURCHASER_MAJORITY_DENOMINATOR = 4;

/** Minimum attributed records required for a non-unanimous majority guess. */
const LIKELY_PURCHASER_MIN_MAJORITY_TOTAL = 3;

/** Minimum settled records required for an unallocated merchant-only unanimous guess. */
const LIKELY_PURCHASER_MIN_MERCHANT_UNANIMOUS = 2;

export interface MemberHistoryCount {
  partyId: LedgerPartyShortcode;
  partyName: string;
  count: number;
}

interface LikelyPurchaserSignals {
  /** Confirmed purchaser from linked live Purchase(s), when unanimous. */
  purchasePurchaser: {
    partyId: LedgerPartyShortcode;
    partyName: string;
  } | null;
  /** Confirmed sole cardholder on the transaction's FinancialAccount. */
  soleCardholder: {
    partyId: LedgerPartyShortcode;
    partyName: string;
  } | null;
  /** False for void rows, linked transfers, and non-purchase/refund kinds. */
  heuristicEligible: boolean;
  /** Resolved Vendor display name (linked purchase, merchantVendorId, or confirmed inference). */
  vendorName: string | null;
  /** Live member VendorAccounts for the resolved Vendor. */
  vendorAccountMembers: readonly {
    partyId: LedgerPartyShortcode;
    partyName: string;
  }[];
  /** Attributed historical Purchase counts by member for the resolved Vendor. */
  vendorHistory: readonly MemberHistoryCount[];
  /** Attributed historical settled transaction counts by member for the normalized merchant label. */
  merchantHistory: readonly MemberHistoryCount[];
}

export interface ResolvedLikelyPurchaser {
  likelyPurchaserId: LedgerPartyShortcode | null;
  likelyPurchaserCertainty: FinancialTransactionPurchaserCertainty | null;
  likelyPurchaserBasis: FinancialTransactionPurchaserBasis;
}

const sortHistory = (
  counts: readonly MemberHistoryCount[],
): FinancialTransactionPurchaserSplit[] =>
  [...counts]
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count || a.partyId.localeCompare(b.partyId));

const hasStrongMajority = (matched: number, total: number): boolean =>
  total >= LIKELY_PURCHASER_MIN_MAJORITY_TOTAL &&
  matched * LIKELY_PURCHASER_MAJORITY_DENOMINATOR >=
    total * LIKELY_PURCHASER_MAJORITY_NUMERATOR;

/**
 * Pure resolution rule for a FinancialTransaction's confirmed or likely member:
 * 1. Confirmed linked Purchase effective purchaser.
 * 2. Confirmed sole FinancialAccount cardholder on the transaction date.
 * 3. Likely sole VendorAccount on the resolved Vendor, guarded against conflicting
 *    purchase history (passes when no other member has history or the VA member
 *    holds ≥75% of attributed orders).
 * 4. Likely Vendor purchase history: unanimous (≥1) or strong majority (≥75%, N≥3).
 * 5. Likely normalized merchant-label history (when no Vendor resolved):
 *    unanimous (≥2) or strong majority (≥75%, N≥3).
 * 6. Unknown (retaining mixed-history splits when competing members exist).
 */
const confirmedResult = (
  source: "purchase_purchaser" | "sole_cardholder",
  party: { partyId: LedgerPartyShortcode; partyName: string },
  vendorName: string | null,
): ResolvedLikelyPurchaser => ({
  likelyPurchaserId: party.partyId,
  likelyPurchaserCertainty: "confirmed",
  likelyPurchaserBasis: {
    certainty: "confirmed",
    source,
    partyId: party.partyId,
    partyName: party.partyName,
    vendorName,
    matchedCount: null,
    totalCount: null,
    splits: [],
  },
});

const unknownResult = (
  vendorName: string | null,
  splits: FinancialTransactionPurchaserSplit[] = [],
): ResolvedLikelyPurchaser => {
  const isMixed = splits.length > 1;
  return {
    likelyPurchaserId: null,
    likelyPurchaserCertainty: null,
    likelyPurchaserBasis: {
      certainty: "unknown",
      source: isMixed ? "mixed_history" : "none",
      partyId: null,
      partyName: null,
      vendorName,
      matchedCount: null,
      totalCount: isMixed
        ? splits.reduce((sum, entry) => sum + entry.count, 0)
        : null,
      splits: isMixed ? splits : [],
    },
  };
};

function resolveFromSoleVendorAccount(
  signals: LikelyPurchaserSignals,
  vendorSplits: FinancialTransactionPurchaserSplit[],
  vendorTotal: number,
): ResolvedLikelyPurchaser | null {
  if (signals.vendorAccountMembers.length !== 1) return null;
  const soleVa = signals.vendorAccountMembers[0];
  if (!soleVa) return null;
  const vaCount =
    vendorSplits.find((entry) => entry.partyId === soleVa.partyId)?.count ?? 0;
  const otherCount = vendorTotal - vaCount;
  const guardPasses =
    otherCount === 0 ||
    (vendorTotal > 0 &&
      vaCount * LIKELY_PURCHASER_MAJORITY_DENOMINATOR >=
        vendorTotal * LIKELY_PURCHASER_MAJORITY_NUMERATOR);
  if (!guardPasses) return null;
  return {
    likelyPurchaserId: soleVa.partyId,
    likelyPurchaserCertainty: "likely",
    likelyPurchaserBasis: {
      certainty: "likely",
      source: "vendor_account",
      partyId: soleVa.partyId,
      partyName: soleVa.partyName,
      vendorName: signals.vendorName,
      matchedCount: vendorTotal > 0 ? vaCount : null,
      totalCount: vendorTotal > 0 ? vendorTotal : null,
      splits: vendorSplits,
    },
  };
}

function resolveFromVendorHistory(
  vendorName: string | null,
  vendorSplits: FinancialTransactionPurchaserSplit[],
  vendorTotal: number,
): ResolvedLikelyPurchaser | null {
  const top = vendorSplits[0] ?? null;
  if (
    top === null ||
    (vendorSplits.length > 1 && !hasStrongMajority(top.count, vendorTotal))
  ) {
    return null;
  }
  return {
    likelyPurchaserId: top.partyId,
    likelyPurchaserCertainty: "likely",
    likelyPurchaserBasis: {
      certainty: "likely",
      source: "vendor_history",
      partyId: top.partyId,
      partyName: top.partyName,
      vendorName,
      matchedCount: top.count,
      totalCount: vendorTotal,
      splits: vendorSplits,
    },
  };
}

function resolveFromMerchantHistory(
  vendorName: string | null,
  merchantSplits: FinancialTransactionPurchaserSplit[],
): ResolvedLikelyPurchaser | null {
  if (vendorName !== null) return null;
  const total = merchantSplits.reduce((sum, entry) => sum + entry.count, 0);
  const top = merchantSplits[0] ?? null;
  const qualifies =
    top !== null &&
    ((merchantSplits.length === 1 &&
      total >= LIKELY_PURCHASER_MIN_MERCHANT_UNANIMOUS) ||
      hasStrongMajority(top.count, total));
  if (!qualifies || top === null) return null;
  return {
    likelyPurchaserId: top.partyId,
    likelyPurchaserCertainty: "likely",
    likelyPurchaserBasis: {
      certainty: "likely",
      source: "merchant_history",
      partyId: top.partyId,
      partyName: top.partyName,
      vendorName: null,
      matchedCount: top.count,
      totalCount: total,
      splits: merchantSplits,
    },
  };
}

export function resolveLikelyPurchaser(
  signals: LikelyPurchaserSignals,
): ResolvedLikelyPurchaser {
  if (signals.purchasePurchaser) {
    return confirmedResult(
      "purchase_purchaser",
      signals.purchasePurchaser,
      signals.vendorName,
    );
  }
  if (signals.soleCardholder) {
    return confirmedResult(
      "sole_cardholder",
      signals.soleCardholder,
      signals.vendorName,
    );
  }
  if (!signals.heuristicEligible) return unknownResult(signals.vendorName);

  const vendorSplits = sortHistory(signals.vendorHistory);
  const vendorTotal = vendorSplits.reduce((sum, entry) => sum + entry.count, 0);
  const merchantSplits = sortHistory(signals.merchantHistory);

  const guessed =
    resolveFromSoleVendorAccount(signals, vendorSplits, vendorTotal) ??
    resolveFromVendorHistory(signals.vendorName, vendorSplits, vendorTotal) ??
    resolveFromMerchantHistory(signals.vendorName, merchantSplits);
  if (guessed) return guessed;

  const mixedSplits =
    vendorSplits.length > 1
      ? vendorSplits
      : signals.vendorName === null && merchantSplits.length > 1
        ? merchantSplits
        : [];
  return unknownResult(signals.vendorName, mixedSplits);
}

function describeCountedHistory(
  partyName: string,
  matchedCount: number,
  totalCount: number,
  subject: string,
  singularSubject: string,
): string {
  if (matchedCount === totalCount) {
    const noun = totalCount === 1 ? singularSubject : subject;
    return `Likely ${partyName}: all ${totalCount} ${noun} are ${partyName}'s.`;
  }
  return `Likely ${partyName}: ${matchedCount} of ${totalCount} ${subject} are ${partyName}'s.`;
}

function describeVendorAccountBasis(
  basis: FinancialTransactionPurchaserBasis,
  vendor: string,
): string | null {
  if (!basis.partyName) return null;
  const historyNote =
    basis.matchedCount !== null && basis.totalCount !== null
      ? ` (${basis.matchedCount} of ${basis.totalCount} past orders)`
      : "";
  return `Likely ${basis.partyName}: only ${basis.partyName} has a ${vendor} vendor account${historyNote}.`;
}

/** Human-readable one-line summary for tooltips, detail views, and field explanations. */
export function describeLikelyPurchaserBasis(
  basis: FinancialTransactionPurchaserBasis | null | undefined,
): string | null {
  if (!basis) return null;
  const vendor = basis.vendorName ?? "this vendor";
  switch (basis.source) {
    case "purchase_purchaser":
      return basis.partyName
        ? `Confirmed from the linked purchase (${basis.partyName}).`
        : "Confirmed from the linked purchase.";
    case "sole_cardholder":
      return basis.partyName
        ? `Confirmed: ${basis.partyName} was the sole cardholder on this account on the charge date.`
        : "Confirmed from the account's sole cardholder.";
    case "vendor_account":
      return describeVendorAccountBasis(basis, vendor);
    case "vendor_history":
      return basis.partyName &&
        basis.matchedCount !== null &&
        basis.totalCount !== null
        ? describeCountedHistory(
            basis.partyName,
            basis.matchedCount,
            basis.totalCount,
            `attributed ${vendor} orders`,
            `attributed ${vendor} order`,
          )
        : null;
    case "merchant_history":
      return basis.partyName &&
        basis.matchedCount !== null &&
        basis.totalCount !== null
        ? describeCountedHistory(
            basis.partyName,
            basis.matchedCount,
            basis.totalCount,
            "settled charges with this merchant label",
            "settled charge with this merchant label",
          )
        : null;
    case "mixed_history": {
      const splitSummary = basis.splits
        .map((split) => `${split.partyName} ${split.count}`)
        .join(", ");
      return splitSummary
        ? `Unknown: mixed order history at ${vendor} (${splitSummary}).`
        : `Unknown: mixed order history at ${vendor}.`;
    }
    case "none":
      return null;
  }
}
