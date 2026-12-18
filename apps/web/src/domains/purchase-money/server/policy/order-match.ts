import {
  ORDER_BANK_MATCH_WINDOW_DAYS,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  type EntityId,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";

import { allocationSetViolation } from "~/domains/financial-transaction/server/policy/allocation-set";
import { bookingAction } from "~/domains/financial-transaction/server/policy/booking-action";
import {
  availableSpendingMinor,
  capacityRefundPairs,
  type CapacityRead,
} from "~/domains/financial-transaction/server/policy/recorded-spending";
import { isRefundPairedLine } from "~/domains/financial-transaction/server/policy/refund-paired";
import {
  opposesSettlementDirection,
  type SettlementDirection,
} from "~/domains/financial-transaction/server/policy/settlement-direction";
import {
  checkPurchaseMergeSet,
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
} from "~/domains/purchase-money/server/policy/order-identity";
import { plainDateDaysBetween } from "~/lib/household-date";

export function sumMinor(values: readonly bigint[]): bigint {
  return values.reduce((acc, v) => acc + v, 0n);
}

export const DEFAULT_MATCH_WINDOW_DAYS = ORDER_BANK_MATCH_WINDOW_DAYS;

/**
 * Purchasers are compatible when they match or when either side is unpinned
 * (for example, a shared household credit card with no sole cardholder).
 */
export function arePurchasersCompatible(
  leftPartyId: string | null,
  rightPartyId: string | null,
): boolean {
  if (leftPartyId === null || rightPartyId === null) return true;
  return leftPartyId === rightPartyId;
}

export type BankTxMatchInput = {
  provedPaymentId?: string | null;
  id: string;
  vendorId: string;
  kind: FinancialTransactionKind;
  amountMinor: bigint;
  date: string;
  purchaserId: string | null;
  distinctPurchaseIds: ReadonlySet<string>;
};

export type BankPurchaseMatchCandidate = {
  id: string;
  shortcode: string;
  vendorId: string;
  date: string | null;
  statedTotal: bigint | null;
  purchaserId: string | null;
  lifecycleDisposition: string;
  direction: SettlementDirection;
  capacity: CapacityRead;
  previouslySettledSameDirectionMinor: bigint;
};

/**
 * Pure bank-first matcher: finds un-settled order Purchases matching a bank
 * transaction by `(vendorId, date ± window, exact amountMinor)` and compatible
 * purchaser while respecting direction, `availableSpendingMinor`, `bookingAction`,
 * and `allocationSetViolation`.
 */
export function matchBankTransactionToPurchases(
  txInput: BankTxMatchInput,
  candidates: readonly BankPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
):
  | { kind: "unique"; purchase: BankPurchaseMatchCandidate }
  | { kind: "ambiguous"; purchases: BankPurchaseMatchCandidate[] }
  | { kind: "none" } {
  const eligible = candidates.filter((candidate) => {
    if (txInput.distinctPurchaseIds.has(candidate.id)) return false;
    if (candidate.vendorId !== txInput.vendorId) return false;
    if (candidate.lifecycleDisposition === "cancelled") return false;
    if (!candidate.date) return false;
    if (
      Math.abs(plainDateDaysBetween(candidate.date, txInput.date)) > windowDays
    ) {
      return false;
    }
    if (!arePurchasersCompatible(txInput.purchaserId, candidate.purchaserId)) {
      return false;
    }
    if (
      opposesSettlementDirection(candidate.direction, {
        amountMinor: txInput.amountMinor,
        kind: txInput.kind,
      })
    ) {
      return false;
    }
    if (
      allocationSetViolation({
        transactionAmountMinor: txInput.amountMinor,
        kind: txInput.kind,
        next: [{ purchaseId: candidate.id, amountMinor: txInput.amountMinor }],
      }) !== null
    ) {
      return false;
    }
    const available = availableSpendingMinor(
      candidate.capacity,
      txInput.amountMinor,
      txInput.id,
    );
    if (available !== txInput.amountMinor) return false;
    const refundPairs = capacityRefundPairs(candidate.capacity);
    const action = bookingAction({
      economicRole: "vendor",
      transactionAmountMinor: txInput.amountMinor,
      expenses: candidate.capacity.lines.map((line) => ({
        costMinor: line.costMinor,
        future: line.future,
        economicRole: line.economicRole,
        lineKind: line.lineKind,
        carriedElsewhere: false,
        refundPaired: isRefundPairedLine(line, refundPairs),
      })),
      previouslySettledMinor: candidate.previouslySettledSameDirectionMinor,
    });
    return action.kind === "ready" && action.action === "link_existing";
  });

  if (eligible.length === 1) {
    return { kind: "unique", purchase: eligible[0]! };
  }
  if (eligible.length > 1) {
    const proved = eligible.find((row) => row.id === txInput.provedPaymentId);
    if (proved) return { kind: "unique", purchase: proved };
    return { kind: "ambiguous", purchases: eligible };
  }
  return { kind: "none" };
}

export type OrderMatchInput = {
  vendorId: string;
  /**
   * Known sibling retailers of `vendorId`.
   * Their Purchases match only by the exact order id, for a compatible
   * purchaser, and only when this Vendor has no such Purchase.
   */
  siblingVendorIds?: readonly string[];
  canonicalOrderId: string | null;
  date: string | null;
  totalMinor: bigint | null;
  purchaserId: string | null;
  linkedPurchaseId: string | null;
  distinctPurchaseIds: ReadonlySet<string>;
};

export type OrderPurchaseMatchCandidate = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  orderId: string | null;
  date: string | null;
  statedTotal: bigint | null;
  purchaserId: string | null;
  hasItemizedLines: boolean;
  isReplaceableLump: boolean;
  lumpCostMinor: bigint | null;
  itemizedTotalMinor: bigint | null;
  settledMinor: bigint;
  allocationTransactionIds: readonly string[];
  /** Each live allocation's paying account, and whether it is stored value. */
  allocationAccounts: readonly {
    accountId: string;
    storedValue: boolean;
    amountMinor: bigint;
  }[];
};

export type OrderMatchDecision =
  | {
      kind: "merge_bank_into_itemized";
      survivor: OrderPurchaseMatchCandidate;
      bankDuplicate: OrderPurchaseMatchCandidate;
    }
  | { kind: "existing_order"; purchase: OrderPurchaseMatchCandidate }
  | { kind: "enrich_bank_purchase"; purchase: OrderPurchaseMatchCandidate }
  | {
      kind: "ambiguous";
      candidates: OrderPurchaseMatchCandidate[];
      reason: OrderMatchTieReason;
    }
  | { kind: "create_new" };

type OrderMatchTieReason =
  | "multiple_order_id_matches"
  | "multiple_itemized_matches"
  | "bank_duplicate_requires_review"
  | "multiple_bank_duplicates"
  | "multiple_bank_purchases";

function withinDateWindow(
  left: string | null,
  right: string | null,
  windowDays: number,
): boolean {
  if (!left || !right) return false;
  return Math.abs(plainDateDaysBetween(left, right)) <= windowDays;
}

function candidateMatchesBankLump(
  orderInput: OrderMatchInput,
  candidate: OrderPurchaseMatchCandidate,
  windowDays: number,
): boolean {
  if (candidate.orderId !== null) return false;
  if (!candidate.isReplaceableLump) return false;
  if (orderInput.totalMinor === null) return false;
  const bankAmount = candidate.lumpCostMinor ?? candidate.statedTotal;
  if (bankAmount !== orderInput.totalMinor) return false;
  if (!withinDateWindow(orderInput.date, candidate.date, windowDays)) {
    return false;
  }
  return arePurchasersCompatible(orderInput.purchaserId, candidate.purchaserId);
}

function candidateMatchesItemizedWithoutOrderId(
  orderInput: OrderMatchInput,
  candidate: OrderPurchaseMatchCandidate,
  windowDays: number,
): boolean {
  if (!candidate.hasItemizedLines) return false;
  if (orderInput.totalMinor === null) return false;
  const candidateTotal = candidate.itemizedTotalMinor ?? candidate.statedTotal;
  if (candidateTotal !== orderInput.totalMinor) return false;
  if (!withinDateWindow(orderInput.date, candidate.date, windowDays)) {
    return false;
  }
  return arePurchasersCompatible(orderInput.purchaserId, candidate.purchaserId);
}

function hasCompatibleMergeAllocations(
  survivor: OrderPurchaseMatchCandidate,
  bankDuplicate: OrderPurchaseMatchCandidate,
): boolean {
  if (bankDuplicate.allocationTransactionIds.length === 0) return false;
  const survivorTxs = new Set(survivor.allocationTransactionIds);
  if (
    bankDuplicate.allocationTransactionIds.some((id) => survivorTxs.has(id))
  ) {
    return false;
  }
  return survivor.settledMinor === 0n;
}

/**
 * Pure order-matching policy covering order-first, order-after-bank, and
 * Duplicate convergence (bank lump Purchase + itemized order Purchase
 * sharing vendor, date window, exact total, and compatible purchaser).
 */
export function matchOrderToExistingPurchases(
  orderInput: OrderMatchInput,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
): OrderMatchDecision {
  const live = candidates.filter(
    (c) =>
      c.vendorId === orderInput.vendorId &&
      !orderInput.distinctPurchaseIds.has(c.id),
  );
  const normKey = orderInput.canonicalOrderId
    ? normalizeOrderKey(orderInput.canonicalOrderId)
    : null;
  const exactOrder = (
    c: OrderPurchaseMatchCandidate,
    requireExplicitSameMember = false,
  ) =>
    normKey !== null &&
    c.orderId !== null &&
    normalizeOrderKey(c.orderId) === normKey &&
    (!c.date ||
      !orderInput.date ||
      Math.abs(plainDateDaysBetween(c.date, orderInput.date)) <=
        ORDER_ID_REUSE_DAYS) &&
    (requireExplicitSameMember
      ? orderInput.purchaserId !== null &&
        c.purchaserId !== null &&
        orderInput.purchaserId === c.purchaserId
      : arePurchasersCompatible(orderInput.purchaserId, c.purchaserId));
  // A sibling retailer's Purchase is reachable only through the exact order
  // id with explicit matching member ownership; never via null wildcard,
  // date/amount bank lumps, or orderless itemizations.
  const siblingVendorIds = new Set(orderInput.siblingVendorIds ?? []);
  const siblingOrders = candidates.filter(
    (c) =>
      siblingVendorIds.has(c.vendorId) &&
      !orderInput.distinctPurchaseIds.has(c.id) &&
      exactOrder(c, true),
  );

  const sameVendorOrderIdMatches = live.filter((c) => exactOrder(c, false));
  const linked = orderInput.linkedPurchaseId
    ? (live.find((c) => c.id === orderInput.linkedPurchaseId) ??
      (sameVendorOrderIdMatches.length === 0
        ? siblingOrders.find((c) => c.id === orderInput.linkedPurchaseId)
        : undefined) ??
      null)
    : null;

  const orderIdMatches =
    sameVendorOrderIdMatches.length > 0
      ? sameVendorOrderIdMatches
      : siblingOrders;

  if (!linked && orderIdMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidates: orderIdMatches,
      reason: "multiple_order_id_matches",
    };
  }

  const anchoredOrder =
    linked ??
    orderIdMatches[0] ??
    (!normKey
      ? (() => {
          const itemizedMatches = live.filter(
            (c) =>
              c.orderId === null &&
              candidateMatchesItemizedWithoutOrderId(orderInput, c, windowDays),
          );
          return itemizedMatches.length === 1 ? itemizedMatches[0]! : null;
        })()
      : null);

  if (!anchoredOrder && !normKey) {
    const itemizedMatches = live.filter((c) =>
      candidateMatchesItemizedWithoutOrderId(orderInput, c, windowDays),
    );
    if (itemizedMatches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: itemizedMatches,
        reason: "multiple_itemized_matches",
      };
    }
  }

  const bankLumpMatches = live.filter(
    (c) =>
      c.id !== anchoredOrder?.id &&
      candidateMatchesBankLump(orderInput, c, windowDays),
  );

  if (anchoredOrder) {
    if (anchoredOrder.hasItemizedLines && bankLumpMatches.length === 1) {
      const bankDuplicate = bankLumpMatches[0]!;
      const mergeViolations = checkPurchaseMergeSet(
        [anchoredOrder, bankDuplicate],
        anchoredOrder,
      );
      if (
        mergeViolations.length === 0 &&
        hasCompatibleMergeAllocations(anchoredOrder, bankDuplicate)
      ) {
        return {
          kind: "merge_bank_into_itemized",
          survivor: anchoredOrder,
          bankDuplicate,
        };
      }
      return {
        kind: "ambiguous",
        candidates: [anchoredOrder, bankDuplicate],
        reason: "bank_duplicate_requires_review",
      };
    }
    if (bankLumpMatches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: [anchoredOrder, ...bankLumpMatches],
        reason: "multiple_bank_duplicates",
      };
    }
    return { kind: "existing_order", purchase: anchoredOrder };
  }

  if (bankLumpMatches.length === 1) {
    return { kind: "enrich_bank_purchase", purchase: bankLumpMatches[0]! };
  }
  if (bankLumpMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidates: bankLumpMatches,
      reason: "multiple_bank_purchases",
    };
  }
  return { kind: "create_new" };
}

/** Only a sole, fully allocated posting can identify a bank lump. */
export function resolveBankLumpTie(
  match: Extract<OrderMatchDecision, { kind: "ambiguous" }>,
  postedTransactionId: string,
): OrderMatchDecision {
  const proved = match.candidates.filter(
    (c) =>
      c.allocationTransactionIds.length === 1 &&
      c.allocationTransactionIds[0] === postedTransactionId &&
      c.allocationAccounts.length === 1 &&
      !c.allocationAccounts[0]!.storedValue,
  );
  return match.reason === "multiple_bank_purchases" && proved.length === 1
    ? { kind: "enrich_bank_purchase", purchase: proved[0]! }
    : match;
}

export function matchOrderObservation(
  input: OrderMatchInput,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays: number,
  ownership: {
    purchaserId: LedgerPartyId | null;
    purchaserOverrideId: LedgerPartyId | null;
    vendorAccountId: EntityId<"vendorAccount"> | null;
  },
  hasExplicitReceiptTarget: boolean,
) {
  if (hasExplicitReceiptTarget) {
    // An explicitly attached receipt can describe this Purchase and its
    // payments. It supplies neither new ownership nor a second Purchase.
    // A sibling-vendor explicit target still requires exact order identity,
    // reuse-window, explicit matching member ownership, and no exact
    // same-vendor match for this order.
    const normKey = input.canonicalOrderId
      ? normalizeOrderKey(input.canonicalOrderId)
      : null;
    const sameVendorExactExists =
      normKey !== null &&
      candidates.some(
        (row) =>
          row.vendorId === input.vendorId &&
          !input.distinctPurchaseIds.has(row.id) &&
          row.orderId !== null &&
          normalizeOrderKey(row.orderId) === normKey &&
          (!row.date ||
            !input.date ||
            Math.abs(plainDateDaysBetween(row.date, input.date)) <=
              ORDER_ID_REUSE_DAYS) &&
          arePurchasersCompatible(input.purchaserId, row.purchaserId),
      );
    const target = candidates.find(
      (row) =>
        row.id === input.linkedPurchaseId &&
        (row.vendorId === input.vendorId ||
          (!sameVendorExactExists &&
            (input.siblingVendorIds ?? []).includes(row.vendorId) &&
            normKey !== null &&
            row.orderId !== null &&
            normalizeOrderKey(row.orderId) === normKey &&
            (!row.date ||
              !input.date ||
              Math.abs(plainDateDaysBetween(row.date, input.date)) <=
                ORDER_ID_REUSE_DAYS) &&
            input.purchaserId !== null &&
            row.purchaserId !== null &&
            input.purchaserId === row.purchaserId)) &&
        !input.distinctPurchaseIds.has(row.id),
    );
    if (!target) return null;
    const match = { kind: "existing_order", purchase: target } as const;
    return {
      match,
      purchaserId: target.purchaserId
        ? parseEntityId("ledgerParty", target.purchaserId)
        : null,
      purchaserOverrideId: null,
      vendorAccountId: null,
    };
  }
  const match = matchOrderToExistingPurchases(input, candidates, windowDays);
  // A proved order can still accept its own evidence while a contested bank
  // duplicate stays separate. Distance and record IDs never select a payout.
  if (
    match.kind === "ambiguous" &&
    (match.reason === "multiple_bank_duplicates" ||
      match.reason === "bank_duplicate_requires_review")
  ) {
    return {
      match: {
        kind: "existing_order",
        purchase: match.candidates[0]!,
      } as const,
      ...ownership,
    };
  }
  return { match, ...ownership };
}

export function receiptTarget(
  input: OrderMatchInput,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays: number,
  ownership: Parameters<typeof matchOrderObservation>[3],
  explicit: boolean,
  payments: readonly { tender?: string | null; amount: number }[],
) {
  const matched = matchOrderObservation(
    input,
    candidates,
    windowDays,
    ownership,
    explicit,
  );
  if (!matched)
    return {
      reason: "The selected receipt Purchase is unavailable or distinct.",
    };
  if (hasBookedCardLeg(input, matched.match, candidates, payments, windowDays))
    return {
      reason:
        "A statement Purchase may already cover this payment. Confirm the receipt target before booking.",
    };
  return matched;
}

/**
 * Whether a bank Purchase's allocations agree with a split receipt's tenders:
 * its stored-value allocations fit within the receipt's gift card tender, and
 * each card allocation is exactly one of the receipt's card charges. An
 * all-gift-card receipt agrees only with stored-value allocations, so it never
 * folds into a card-paid lump.
 */
export function allocationsAgreeWithTenders(
  allocations: OrderPurchaseMatchCandidate["allocationAccounts"],
  payments: readonly { tender?: string | null; amount: number }[],
): boolean {
  const positive = allocations.filter((a) => a.amountMinor > 0n);
  if (!positive.length) return false;
  const storedMinor = sumMinor(
    payments
      .filter((p) => p.tender === "stored_value" && p.amount > 0)
      .map((p) => moneyToMinor(p.amount)),
  );
  const cardCharges = payments
    .filter((p) => p.tender !== "stored_value" && p.amount > 0)
    .map((p) => moneyToMinor(p.amount));
  const storedAllocated = sumMinor(
    positive.filter((a) => a.storedValue).map((a) => a.amountMinor),
  );
  if (storedAllocated > storedMinor) return false;
  for (const allocation of positive.filter((a) => !a.storedValue)) {
    const index = cardCharges.indexOf(allocation.amountMinor);
    if (index < 0) return false;
    cardCharges.splice(index, 1);
  }
  return true;
}

// A date and amount alone cannot authorize folding a statement Purchase into
// a split receipt: the statement's paying accounts must agree with the
// receipt's tenders. Card-only receipts (including multi-charge mail and Shop
// orders) are never held here.
function hasBookedCardLeg(
  input: OrderMatchInput,
  match: OrderMatchDecision,
  candidates: readonly OrderPurchaseMatchCandidate[],
  payments: readonly { tender?: string | null; amount: number }[],
  windowDays: number,
) {
  if (!payments.some((p) => p.tender === "stored_value" && p.amount > 0))
    return false;
  if (match.kind === "enrich_bank_purchase")
    return !allocationsAgreeWithTenders(
      match.purchase.allocationAccounts,
      payments,
    );
  if (match.kind === "merge_bank_into_itemized")
    return !allocationsAgreeWithTenders(
      match.bankDuplicate.allocationAccounts,
      payments,
    );
  if (match.kind !== "create_new") return false;
  // A statement lump already holding one card leg of this split must not be
  // booked again by a new Purchase.
  const residual = payments.filter(
    (p) => p.tender !== "stored_value" && p.amount > 0,
  );
  return candidates.some(
    (c) =>
      c.vendorId === input.vendorId &&
      !input.distinctPurchaseIds.has(c.id) &&
      !c.allocationAccounts.some((a) => a.storedValue) &&
      residual.some((p) =>
        candidateMatchesBankLump(
          { ...input, totalMinor: moneyToMinor(p.amount) },
          c,
          windowDays,
        ),
      ),
  );
}
