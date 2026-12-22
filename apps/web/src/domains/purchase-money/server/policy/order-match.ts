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
import { classifyPurchaseExpenseSides } from "~/domains/financial-transaction/server/policy/expense-side";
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
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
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
  /** Purchases whose payment evidence independently anchored this charge within `POSTING_WINDOW_DAYS` of a proved `chargedAt` or shipment invoice date. */
  provedAnchorPurchaseIds?: ReadonlySet<string>;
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

function hasEligibleUnsettledRefundLineInWindow(
  candidate: BankPurchaseMatchCandidate,
  txInput: BankTxMatchInput,
  windowDays: number,
): boolean {
  if (txInput.amountMinor >= 0n && txInput.kind !== "refund") return false;
  const refundPairs = capacityRefundPairs(candidate.capacity);
  const liveBookingKind = new Map<string, string>();
  const reimbursementCodes = new Set(
    candidate.capacity.lines
      .filter((line) => line.economicRole === "reimbursement")
      .map((line) => line.bookingTransactionCode),
  );
  const liveRefundSettlements = candidate.capacity.settlements.filter(
    (entry) =>
      entry.transactionId !== txInput.id &&
      !entry.deleted &&
      !entry.accountDeleted &&
      entry.status !== "void" &&
      entry.kind !== "income" &&
      !reimbursementCodes.has(entry.transactionCode) &&
      entry.amountMinor < 0n,
  );
  for (const entry of candidate.capacity.settlements) {
    if (!entry.deleted && !entry.accountDeleted && entry.status !== "void") {
      liveBookingKind.set(entry.transactionCode, entry.kind);
    }
  }
  const actualVendorLines = candidate.capacity.lines.filter(
    (line) => !line.future && line.economicRole === "vendor",
  );
  const adapted = actualVendorLines.map((line) => ({
    line,
    economicRole: line.economicRole,
    lineKind: line.lineKind,
    date: line.date ?? null,
    costMinor: line.costMinor,
    sourceCurrency: line.sourceCurrency ?? null,
    sourceCostMinor: line.sourceCostMinor ?? null,
    bookingTransactionCode: line.bookingTransactionCode,
    bookingTransactionKind:
      line.bookingTransactionKind ??
      (line.bookingTransactionCode
        ? (liveBookingKind.get(line.bookingTransactionCode) ?? null)
        : null),
    claimDates: line.claimDates,
  }));
  const sides = classifyPurchaseExpenseSides({
    purchase: {
      date: candidate.capacity.purchaseDate ?? candidate.date,
      statedTotalMinor:
        candidate.capacity.statedTotalMinor ?? candidate.statedTotal,
      sourceCurrency: candidate.capacity.sourceCurrency ?? null,
      sourceStatedTotalMinor: candidate.capacity.sourceStatedTotalMinor ?? null,
    },
    expenses: adapted,
    allocations: candidate.capacity.settlements.map((entry) => ({
      transactionCode: entry.transactionCode,
      transactionKind: entry.kind,
      amountMinor: entry.amountMinor,
      live: !entry.deleted && !entry.accountDeleted && entry.status !== "void",
    })),
  });
  const refundLines = adapted
    .filter(
      (entry) =>
        sides.get(entry) === "refund" &&
        entry.line.costMinor !== null &&
        entry.line.costMinor < 0n,
    )
    .map((entry) => entry.line);
  if (refundLines.length === 0) return false;

  // Exclude refund lines explicitly paired to live refund allocations first.
  const consumedSettlementIds = new Set<string>();
  const remainingUnbookedLines: typeof refundLines = [];
  for (const line of refundLines) {
    if (isRefundPairedLine(line, refundPairs)) {
      const pairedSettlement = liveRefundSettlements.find(
        (entry) =>
          !consumedSettlementIds.has(entry.transactionId) &&
          entry.transactionCode === line.bookingTransactionCode,
      );
      if (pairedSettlement) {
        consumedSettlementIds.add(pairedSettlement.transactionId);
      }
      continue;
    }
    remainingUnbookedLines.push(line);
  }
  if (remainingUnbookedLines.length === 0) return false;

  // Order-independent pairing of dated live unbooked refund settlements against
  // unbooked refund lines: only a strictly unique closest line claimed by a
  // strictly unique settlement is consumed; ties or multi-settlement collisions
  // stay unattributed so array order can never flip eligibility.
  const remainingSettlements = liveRefundSettlements.filter(
    (entry) => !consumedSettlementIds.has(entry.transactionId),
  );
  const claimantsByLineIndex = new Map<number, typeof remainingSettlements>();
  let unattributedSettledMinor = 0n;
  for (const entry of remainingSettlements) {
    if (!entry.date) {
      unattributedSettledMinor += entry.amountMinor;
      continue;
    }
    let bestDays = Number.POSITIVE_INFINITY;
    let bestIndexes: number[] = [];
    for (const [index, line] of remainingUnbookedLines.entries()) {
      if (line.costMinor !== entry.amountMinor || line.date == null) continue;
      const days = Math.abs(plainDateDaysBetween(line.date, entry.date));
      if (days > windowDays) continue;
      if (days < bestDays) {
        bestDays = days;
        bestIndexes = [index];
      } else if (days === bestDays) {
        bestIndexes.push(index);
      }
    }
    if (bestIndexes.length === 1) {
      const targetIndex = bestIndexes[0]!;
      const claimants = claimantsByLineIndex.get(targetIndex) ?? [];
      claimants.push(entry);
      claimantsByLineIndex.set(targetIndex, claimants);
    } else {
      unattributedSettledMinor += entry.amountMinor;
    }
  }
  const settledLineIndexes = new Set<number>();
  for (const [lineIndex, claimants] of claimantsByLineIndex) {
    if (claimants.length === 1) {
      settledLineIndexes.add(lineIndex);
    } else {
      for (const entry of claimants) {
        unattributedSettledMinor += entry.amountMinor;
      }
    }
  }

  const inWindowMinor = remainingUnbookedLines.reduce((sum, line, index) => {
    if (settledLineIndexes.has(index)) return sum;
    if (
      line.date != null &&
      Math.abs(plainDateDaysBetween(line.date, txInput.date)) <= windowDays
    ) {
      return sum + (line.costMinor ?? 0n);
    }
    return sum;
  }, 0n);

  // Remaining guaranteed unsettled capacity inside ±windowDays must be large
  // enough to cover the incoming credit (`<= txInput.amountMinor`, both negative).
  const remainingInWindowMinor = inWindowMinor - unattributedSettledMinor;
  return remainingInWindowMinor <= txInput.amountMinor;
}

/**
 * Pure bank-first matcher: finds un-settled order Purchases matching a bank
 * transaction by `(vendorId, date ± window, exact amountMinor)` and compatible
 * purchaser while respecting direction, `availableSpendingMinor`, `bookingAction`,
 * and `allocationSetViolation`. For negative refund credits, competing
 * Purchases whose outstanding refund capacity can plausibly absorb the credit
 * (`available <= txInput.amountMinor`) hold the match ambiguous rather than
 * letting an exact-amount candidate win alone.
 */
export function matchBankTransactionToPurchases(
  txInput: BankTxMatchInput,
  candidates: readonly BankPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
):
  | { kind: "unique"; purchase: BankPurchaseMatchCandidate }
  | { kind: "ambiguous"; purchases: BankPurchaseMatchCandidate[] }
  | { kind: "none" } {
  const isNegative = txInput.amountMinor < 0n;
  const plausible: Array<{
    candidate: BankPurchaseMatchCandidate;
    available: bigint;
  }> = [];

  for (const candidate of candidates) {
    if (txInput.distinctPurchaseIds.has(candidate.id)) continue;
    if (candidate.vendorId !== txInput.vendorId) continue;
    if (candidate.lifecycleDisposition === "cancelled") continue;
    if (!candidate.date) continue;
    const withinOrderWindow =
      Math.abs(plainDateDaysBetween(candidate.date, txInput.date)) <=
      windowDays;
    const withinNegativeExpenseWindow =
      !withinOrderWindow &&
      hasEligibleUnsettledRefundLineInWindow(candidate, txInput, windowDays);
    if (
      !withinOrderWindow &&
      !withinNegativeExpenseWindow &&
      !txInput.provedAnchorPurchaseIds?.has(candidate.id)
    ) {
      continue;
    }
    if (!arePurchasersCompatible(txInput.purchaserId, candidate.purchaserId)) {
      continue;
    }
    if (
      opposesSettlementDirection(candidate.direction, {
        amountMinor: txInput.amountMinor,
        kind: txInput.kind,
      })
    ) {
      continue;
    }
    if (
      allocationSetViolation({
        transactionAmountMinor: txInput.amountMinor,
        kind: txInput.kind,
        next: [{ purchaseId: candidate.id, amountMinor: txInput.amountMinor }],
      }) !== null
    ) {
      continue;
    }
    const available = availableSpendingMinor(
      candidate.capacity,
      txInput.amountMinor,
      txInput.id,
    );
    if (available === null) continue;
    const capacityEligible = isNegative
      ? available <= txInput.amountMinor
      : available === txInput.amountMinor;
    if (!capacityEligible) continue;
    const refundPairs = capacityRefundPairs(candidate.capacity);
    const liveBookingKind = new Map<string, string>();
    for (const entry of candidate.capacity.settlements) {
      if (!entry.deleted && !entry.accountDeleted && entry.status !== "void") {
        liveBookingKind.set(entry.transactionCode, entry.kind);
      }
    }
    const action = bookingAction({
      economicRole: "vendor",
      transactionAmountMinor: txInput.amountMinor,
      purchase: {
        date: candidate.capacity.purchaseDate ?? candidate.date,
        statedTotalMinor:
          candidate.capacity.statedTotalMinor ?? candidate.statedTotal,
        sourceCurrency: candidate.capacity.sourceCurrency ?? null,
        sourceStatedTotalMinor:
          candidate.capacity.sourceStatedTotalMinor ?? null,
      },
      allocations: candidate.capacity.settlements.map((entry) => ({
        transactionCode: entry.transactionCode,
        transactionKind: entry.kind,
        amountMinor: entry.amountMinor,
        live:
          !entry.deleted && !entry.accountDeleted && entry.status !== "void",
      })),
      expenses: candidate.capacity.lines.map((line) => ({
        costMinor: line.costMinor,
        future: line.future,
        economicRole: line.economicRole,
        lineKind: line.lineKind,
        date: line.date,
        sourceCurrency: line.sourceCurrency,
        sourceCostMinor: line.sourceCostMinor,
        bookingTransactionCode: line.bookingTransactionCode,
        bookingTransactionKind:
          line.bookingTransactionKind ??
          (line.bookingTransactionCode
            ? (liveBookingKind.get(line.bookingTransactionCode) ?? null)
            : null),
        claimDates: line.claimDates,
        carriedElsewhere: false,
        refundPaired: isRefundPairedLine(line, refundPairs),
      })),
      previouslySettledMinor: candidate.previouslySettledSameDirectionMinor,
    });
    if (action.kind === "ready" && action.action === "link_existing") {
      plausible.push({ candidate, available });
    }
  }

  if (plausible.length === 1) {
    const sole = plausible[0]!;
    if (sole.available === txInput.amountMinor) {
      return { kind: "unique", purchase: sole.candidate };
    }
    return { kind: "none" };
  }
  if (plausible.length > 1) {
    const proved = plausible.find(
      (entry) => entry.candidate.id === txInput.provedPaymentId,
    );
    if (proved) return { kind: "unique", purchase: proved.candidate };
    return {
      kind: "ambiguous",
      purchases: plausible.map((entry) => entry.candidate),
    };
  }
  return { kind: "none" };
}

export type ProvedChargeAnchor = {
  date: string;
  amountMinor: bigint;
  tender: "card" | "stored_value" | "unknown";
};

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
  /** Non-USD currency code when the order is priced in a foreign currency. */
  sourceCurrency?: string | null;
  /** Payment tenders on the order (used for split stored-value + card matching). */
  payments?: readonly { tender?: string | null; amount: number }[];
  /** Independently proved `chargedAt` / stated shipment invoice anchors bound to their payment amount & tender. */
  provedChargeAnchors?: readonly ProvedChargeAnchor[];
  purchaserId: string | null;
  linkedPurchaseId: string | null;
  /**
   * True when `linkedPurchaseId` came implicitly from prior observations in the
   * same order scope (not an explicit member target and not `observation.purchaseId`).
   * Implicit links still enforce the 60-day `ORDER_ID_REUSE_DAYS` guard when
   * both dates are present.
   */
  linkedPurchaseIsImplicit?: boolean;
  distinctPurchaseIds: ReadonlySet<string>;
  /** Purchases a member said this order is, whoever they belong to. */
  samePurchaseIds?: ReadonlySet<string>;
};

export type OrderPurchaseMatchCandidate = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  orderId: string | null;
  date: string | null;
  statedTotal: bigint | null;
  sourceCurrency?: string | null;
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
  | "unowned_sibling_order"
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

const absMinor = (value: bigint) => (value < 0n ? -value : value);
const minMinor = (left: bigint, right: bigint) => (left < right ? left : right);
const maxMinor = (left: bigint, right: bigint) => (left > right ? left : right);

export function isForeignCurrency(
  sourceCurrency: string | null | undefined,
): boolean {
  return (
    sourceCurrency != null && sourceCurrency !== "" && sourceCurrency !== "USD"
  );
}

/**
 * Allowed USD FX spread when matching a foreign-currency order against a single
 * USD bank lump: ±3% of the reference USD total, floored at $0.50 and capped at $2.00.
 */
export function foreignFxToleranceMinor(referenceUsdMinor: bigint): bigint {
  const absRef = absMinor(referenceUsdMinor);
  return minMinor(200n, maxMinor(50n, (absRef * 3n) / 100n));
}

export function isWithinForeignFxTolerance(
  bankAmountMinor: bigint,
  referenceUsdMinor: bigint,
): boolean {
  if (bankAmountMinor <= 0n || referenceUsdMinor <= 0n) return false;
  return (
    absMinor(bankAmountMinor - referenceUsdMinor) <=
    foreignFxToleranceMinor(referenceUsdMinor)
  );
}

/**
 * Extracts the exact `(storedValueMinor, cardResidualMinor)` split for a receipt
 * paid by a positive `stored_value` tender plus a single positive card residual
 * summing to `orderTotalMinor`.
 */
export function splitStoredValueCardResidual(
  payments: readonly { tender?: string | null; amount: number }[] | undefined,
  orderTotalMinor: bigint | null,
): { storedValueMinor: bigint; cardResidualMinor: bigint } | null {
  if (!payments || payments.length === 0 || orderTotalMinor === null) {
    return null;
  }
  const positive = payments.filter((p) => p.amount > 0);
  if (
    positive.some((p) => p.tender !== "stored_value" && p.tender !== "card")
  ) {
    return null;
  }
  const storedValueMinor = sumMinor(
    positive
      .filter((p) => p.tender === "stored_value")
      .map((p) => moneyToMinor(p.amount)),
  );
  const cardLegs = positive
    .filter((p) => p.tender === "card")
    .map((p) => moneyToMinor(p.amount));
  if (storedValueMinor <= 0n || cardLegs.length !== 1) return null;
  const cardResidualMinor = cardLegs[0]!;
  if (cardResidualMinor <= 0n) return null;
  if (storedValueMinor + cardResidualMinor !== orderTotalMinor) return null;
  return { storedValueMinor, cardResidualMinor };
}

function provedAnchorMatchesBankLump(
  orderInput: OrderMatchInput,
  candidate: OrderPurchaseMatchCandidate,
  bankAmount: bigint,
): boolean {
  if (!orderInput.provedChargeAnchors?.length) return false;
  return orderInput.provedChargeAnchors.some((anchor) => {
    if (!withinDateWindow(anchor.date, candidate.date, POSTING_WINDOW_DAYS)) {
      return false;
    }
    const anchorAmountMatches =
      anchor.amountMinor === bankAmount ||
      (isForeignCurrency(orderInput.sourceCurrency) &&
        isWithinForeignFxTolerance(bankAmount, anchor.amountMinor));
    if (!anchorAmountMatches) return false;
    if (anchor.tender === "stored_value") {
      return (
        candidate.allocationAccounts.length > 0 &&
        candidate.allocationAccounts.every((a) => a.storedValue)
      );
    }
    if (anchor.tender === "card") {
      return (
        candidate.allocationAccounts.length > 0 &&
        !candidate.allocationAccounts.some((a) => a.storedValue)
      );
    }
    return true;
  });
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
  if (bankAmount === null) return false;
  let amountMatches = bankAmount === orderInput.totalMinor;
  if (!amountMatches && isForeignCurrency(orderInput.sourceCurrency)) {
    amountMatches = isWithinForeignFxTolerance(
      bankAmount,
      orderInput.totalMinor,
    );
  }
  if (!amountMatches) {
    const split = splitStoredValueCardResidual(
      orderInput.payments,
      orderInput.totalMinor,
    );
    if (
      split !== null &&
      bankAmount === split.cardResidualMinor &&
      !candidate.allocationAccounts.some((a) => a.storedValue) &&
      allocationsAgreeWithTenders(
        candidate.allocationAccounts,
        orderInput.payments!,
      )
    ) {
      amountMatches = true;
    }
  }
  if (!amountMatches) return false;
  const inOrderWindow = withinDateWindow(
    orderInput.date,
    candidate.date,
    windowDays,
  );
  const inProvedChargeWindow = provedAnchorMatchesBankLump(
    orderInput,
    candidate,
    bankAmount,
  );
  if (!inOrderWindow && !inProvedChargeWindow) {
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
  const inOrderWindow = withinDateWindow(
    orderInput.date,
    candidate.date,
    windowDays,
  );
  const inProvedChargeWindow = Boolean(
    orderInput.provedChargeAnchors?.some(
      (anchor) =>
        anchor.amountMinor === candidateTotal &&
        withinDateWindow(anchor.date, candidate.date, POSTING_WINDOW_DAYS),
    ),
  );
  if (!inOrderWindow && !inProvedChargeWindow) {
    return false;
  }
  return arePurchasersCompatible(orderInput.purchaserId, candidate.purchaserId);
}

function hasCompatibleMergeAllocations(
  survivor: OrderPurchaseMatchCandidate,
  bankDuplicate: OrderPurchaseMatchCandidate,
  splitCardResidual: {
    storedValueMinor: bigint;
    cardResidualMinor: bigint;
  } | null = null,
  payments?: readonly { tender?: string | null; amount: number }[],
): boolean {
  if (bankDuplicate.allocationTransactionIds.length === 0) return false;
  const survivorTxs = new Set(survivor.allocationTransactionIds);
  if (
    bankDuplicate.allocationTransactionIds.some((id) => survivorTxs.has(id))
  ) {
    return false;
  }
  if (splitCardResidual !== null) {
    if (!payments) return false;
    if (bankDuplicate.allocationAccounts.some((a) => a.storedValue)) {
      return false;
    }
    const orderTotalMinor =
      splitCardResidual.storedValueMinor + splitCardResidual.cardResidualMinor;
    const survivorTotalMinor =
      survivor.itemizedTotalMinor ?? survivor.statedTotal;
    if (survivorTotalMinor !== orderTotalMinor) {
      return false;
    }
    const combined = [
      ...survivor.allocationAccounts,
      ...bankDuplicate.allocationAccounts,
    ];
    const combinedPositiveMinor = sumMinor(
      combined.filter((a) => a.amountMinor > 0n).map((a) => a.amountMinor),
    );
    return (
      combinedPositiveMinor <= survivorTotalMinor &&
      allocationsAgreeWithTenders(combined, payments)
    );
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
  // id with explicit matching member ownership, or a member's own answer;
  // never via null wildcard, date/amount bank lumps, or orderless itemizations.
  const siblingVendorIds = new Set(orderInput.siblingVendorIds ?? []);
  const siblings = candidates.filter(
    (c) =>
      siblingVendorIds.has(c.vendorId) &&
      !orderInput.distinctPurchaseIds.has(c.id),
  );
  const siblingOrders = siblings.filter((c) =>
    exactOrder(c, !orderInput.samePurchaseIds?.has(c.id)),
  );

  const sameVendorOrderIdMatches = live.filter((c) => exactOrder(c, false));
  const linkedCandidate = orderInput.linkedPurchaseId
    ? (live.find((c) => c.id === orderInput.linkedPurchaseId) ??
      (sameVendorOrderIdMatches.length === 0
        ? siblingOrders.find((c) => c.id === orderInput.linkedPurchaseId)
        : undefined) ??
      null)
    : null;
  const linked =
    linkedCandidate &&
    (!orderInput.linkedPurchaseIsImplicit ||
      !linkedCandidate.date ||
      !orderInput.date ||
      Math.abs(plainDateDaysBetween(linkedCandidate.date, orderInput.date)) <=
        ORDER_ID_REUSE_DAYS)
      ? linkedCandidate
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

  // The same order number at a sibling, with an owner missing on either side,
  // may be this order. Creating another Purchase would count it twice.
  const unownedSiblings =
    linked || orderIdMatches.length
      ? []
      : siblings.filter((c) => exactOrder(c, false));
  if (unownedSiblings.length)
    return {
      kind: "ambiguous",
      candidates: unownedSiblings,
      reason: "unowned_sibling_order",
    };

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

  const effectiveBankInput: OrderMatchInput =
    anchoredOrder &&
    orderInput.totalMinor === null &&
    (isForeignCurrency(orderInput.sourceCurrency) ||
      isForeignCurrency(anchoredOrder.sourceCurrency))
      ? {
          ...orderInput,
          sourceCurrency:
            orderInput.sourceCurrency ?? anchoredOrder.sourceCurrency,
          totalMinor:
            anchoredOrder.itemizedTotalMinor ?? anchoredOrder.statedTotal,
        }
      : orderInput;
  const splitCardResidual = splitStoredValueCardResidual(
    effectiveBankInput.payments,
    effectiveBankInput.totalMinor,
  );
  const bankLumpMatches = live.filter(
    (c) =>
      c.id !== anchoredOrder?.id &&
      candidateMatchesBankLump(effectiveBankInput, c, windowDays),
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
        hasCompatibleMergeAllocations(
          anchoredOrder,
          bankDuplicate,
          splitCardResidual,
          effectiveBankInput.payments,
        )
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
  const inputWithPayments =
    input.payments === undefined && payments.length > 0
      ? { ...input, payments }
      : input;
  const matched = matchOrderObservation(
    inputWithPayments,
    candidates,
    windowDays,
    ownership,
    explicit,
  );
  if (!matched)
    return {
      reason: "The selected receipt Purchase is unavailable or distinct.",
    };
  if (
    hasBookedCardLeg(
      inputWithPayments,
      matched.match,
      candidates,
      payments,
      windowDays,
    )
  )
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

const MAX_SUBSET_SUM_LUMPS = 14;
const MAX_SUBSET_SUM_STATES = 4096;

function hasSubsetSummingTo(
  amounts: readonly bigint[],
  target: bigint,
): boolean {
  if (target <= 0n) return false;
  const eligible = amounts.filter((amount) => amount > 0n && amount < target);
  if (eligible.length < 2) return false;
  const total = sumMinor(eligible);
  if (total < target) return false;
  if (total === target) return true;
  // Fail closed when more than MAX_SUBSET_SUM_LUMPS candidate lumps could sum
  // to the receipt total (never silently truncate and return `create_new`!).
  if (eligible.length > MAX_SUBSET_SUM_LUMPS) return true;

  // Sort deterministically so even a state-budget exhaustion fails closed in an
  // order-independent way.
  const sorted = [...eligible].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const reachable = new Map<bigint, number>();
  reachable.set(0n, 0);
  for (const amount of sorted) {
    const entries = [...reachable.entries()];
    for (const [sum, count] of entries) {
      const next = sum + amount;
      if (next > target) continue;
      if (next === target && count + 1 >= 2) return true;
      const prev = reachable.get(next);
      if (prev === undefined || count + 1 > prev) {
        reachable.set(next, count + 1);
        if (reachable.size > MAX_SUBSET_SUM_STATES) return true;
      }
    }
  }
  return false;
}

/**
 * Whether an unresolved replaceable bank lump already covers one of the
 * receipt's payment legs (split stored-value + card, multi-leg card arrival,
 * or a sum-only lump set summing to the receipt total without leg proof).
 * Holding `create_new` in these cases prevents duplicate live spending until
 * the complete settlement set is proved or reviewed.
 */
export function hasBookedCardLeg(
  input: OrderMatchInput,
  match: OrderMatchDecision,
  candidates: readonly OrderPurchaseMatchCandidate[],
  payments: readonly { tender?: string | null; amount: number }[],
  windowDays: number,
): boolean {
  const hasStoredValue = payments.some(
    (p) => p.tender === "stored_value" && p.amount > 0,
  );
  if (match.kind === "enrich_bank_purchase") {
    return (
      hasStoredValue &&
      !allocationsAgreeWithTenders(match.purchase.allocationAccounts, payments)
    );
  }
  if (match.kind === "merge_bank_into_itemized") {
    return (
      hasStoredValue &&
      !allocationsAgreeWithTenders(
        match.bankDuplicate.allocationAccounts,
        payments,
      )
    );
  }
  if (match.kind !== "create_new") return false;

  const cardLegs = payments.filter(
    (p) => p.tender !== "stored_value" && p.amount > 0,
  );
  if (hasStoredValue || cardLegs.length >= 2) {
    // A statement lump already holding one card leg of this split or
    // multi-charge receipt must not be booked again by a new Purchase.
    return candidates.some(
      (c) =>
        c.vendorId === input.vendorId &&
        !input.distinctPurchaseIds.has(c.id) &&
        !c.allocationAccounts.some((a) => a.storedValue) &&
        cardLegs.some((p) =>
          candidateMatchesBankLump(
            {
              ...input,
              payments: undefined,
              totalMinor: moneyToMinor(p.amount),
            },
            c,
            windowDays,
          ),
        ),
    );
  }

  // Sum-only receipt (`payments: []`): hold `create_new` when 2+ unresolved
  // replaceable bank lumps in the order's window sum to the order total so we
  // never double-count spending without payment-leg proof.
  if (
    payments.length === 0 &&
    input.totalMinor !== null &&
    input.totalMinor > 0n
  ) {
    const partialLumpAmounts = candidates
      .filter(
        (c) =>
          c.vendorId === input.vendorId &&
          !input.distinctPurchaseIds.has(c.id) &&
          c.orderId === null &&
          c.isReplaceableLump &&
          !c.allocationAccounts.some((a) => a.storedValue) &&
          withinDateWindow(input.date, c.date, windowDays) &&
          arePurchasersCompatible(input.purchaserId, c.purchaserId),
      )
      .map((c) => c.lumpCostMinor ?? c.statedTotal)
      .filter(
        (amount): amount is bigint =>
          amount !== null && amount > 0n && amount < input.totalMinor!,
      );
    return hasSubsetSummingTo(partialLumpAmounts, input.totalMinor);
  }

  return false;
}
