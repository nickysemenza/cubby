import type {
  ExpenseId,
  OutingId,
  ProductId,
} from "@cubby/schemas/identifiers";
import type { Trade } from "@cubby/schemas/task-fields";
import { isEqual } from "es-toolkit";

import { pointsConflict } from "~/domains/purchase/server/policy/purchase-points";
import {
  bookingSum,
  type Booking,
  type BookingFoldCarriedDefaults,
} from "~/domains/purchase/server/repo/booking-fold";
import {
  planBookingLineRetirement,
  receiptLineBlocker,
  type BookingLine,
  type BookingLineCarry,
  type LineDecision,
} from "~/domains/purchase/server/repo/booking-fold-lines";

export const SHOP_RESTATEMENT_REFUSAL_PREFIX =
  "Purchase bookings require review before merging:\n";

export function formatShopRestatementRefusal(
  paidShortcode: string,
  copyShortcode: string,
  reasons: readonly string[],
): string {
  const unique = [...new Set(reasons)];
  return `${SHOP_RESTATEMENT_REFUSAL_PREFIX}${unique
    .map((reason) => `${paidShortcode} ← ${copyShortcode}: ${reason}`)
    .join("\n")}`;
}

export type ShopRestatementCopyExtras = {
  vendorAccountConflict: boolean;
  copyHasMemberDefaultTrade?: boolean;
  hasAttachmentsOnCopy: boolean;
  hasInventoryOnCopy: boolean;
  hasUtilityBillsOnCopy: boolean;
  hasEntityLinksOnCopy: boolean;
  hasExceptionsOnCopy: boolean;
  /** Live Expense IDs on either side referenced by live InventoryEntry rows. */
  inventoryExpenseIds: ReadonlySet<ExpenseId>;
  /** Live Expense IDs on either side participating in offsets (either direction). */
  offsetExpenseIds: ReadonlySet<ExpenseId>;
  /** Live Expense IDs on either side that have DataExceptionRecord rows. */
  exceptionExpenseIds: ReadonlySet<ExpenseId>;
  /** Explicit Expense.outingId for lines on both sides (`readPurchaseBookings` omits outings). */
  lineOutings: ReadonlyMap<ExpenseId, OutingId | null>;
  /** Effective trade (including Project.defaultTrade) for lines on the paid side. */
  effectiveTrades: ReadonlyMap<ExpenseId, Trade | null>;
  /** Proven ShopOrder total in minor units (null when absent). */
  shopOrderTotal: bigint | null;
};

type ExpectedSurvivingLine = {
  id: ExpenseId;
  cost: bigint;
  productId: ProductId | null;
};

export type ShopRestatementPlan =
  | {
      ok: true;
      mode: "pair";
      paid: Booking;
      copy: Booking;
      pairs: Array<{
        paid: BookingLine;
        copy: BookingLine;
        carry: BookingLineCarry;
      }>;
      unmatchedRetiredCopyLines: BookingLine[];
      retiredExpenseIds: ExpenseId[];
      expectedSurvivingLines: ExpectedSurvivingLine[];
      carriedDefaults: BookingFoldCarriedDefaults;
      totalMinor: bigint;
    }
  | {
      ok: true;
      mode: "split";
      paid: Booking;
      copy: Booking;
      retiredPaidLine: BookingLine;
      keptCopyLines: BookingLine[];
      carries: BookingLineCarry[];
      retiredExpenseIds: ExpenseId[];
      expectedSurvivingLines: ExpectedSurvivingLine[];
      carriedDefaults: BookingFoldCarriedDefaults;
      totalMinor: bigint;
    }
  | {
      ok: false;
      reasons: string[];
    };

const ALLOWED_COPY_MEMBER_FIELDS = new Set([
  "productId",
  "productQuantity",
  "productQuantityUnit",
]);

const SPLIT_SUPERSEDED_ASSIGNMENT_FIELDS = new Set([
  "name",
  "cost",
  "costType",
  "lineKind",
  "lineBasis",
  "economicRole",
  "future",
  "date",
  "quantity",
  "productQuantity",
  "productQuantityUnit",
  "outingId",
]);

const differs = <T>(left: T | null, right: T | null) =>
  left !== null && right !== null && left !== right;

const absBigInt = (value: bigint) => (value < 0n ? -value : value);

const normalizeLineName = (name: string) =>
  name.trim().toLowerCase().replace(/\s+/gu, " ");

const isMemberDecision = (choice: LineDecision) =>
  choice.actorKind === "member" || choice.actorKind === undefined;

const isRefundLine = (line: BookingLine) => {
  if (line.cost === null || line.cost >= 0n) return false;
  return line.lineKind !== "discount" && line.lineKind !== "other_adjustment";
};

const isRatioCompatible = (
  paidCost: bigint,
  shopCost: bigint,
  paidPrincipalSum: bigint,
  shopPrincipalSum: bigint,
): boolean => {
  if (paidCost === 0n || shopCost === 0n) {
    return paidCost === 0n && shopCost === 0n;
  }
  return (
    absBigInt(paidCost * shopPrincipalSum - shopCost * paidPrincipalSum) <=
    shopPrincipalSum
  );
};

const MATCHING_INF = 1e9;

function solveMinCostMatching(costs: readonly (readonly number[])[]): {
  assignment: number[];
  totalCost: number;
} | null {
  const n = costs.length;
  const u = Array.from({ length: n + 1 }, () => 0);
  const v = Array.from({ length: n + 1 }, () => 0);
  const p = Array.from({ length: n + 1 }, () => 0);
  const way = Array.from({ length: n + 1 }, () => 0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = Array.from({ length: n + 1 }, () => Number.POSITIVE_INFINITY);
    const used = Array.from({ length: n + 1 }, () => false);
    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = costs[i0 - 1]![j - 1]! - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = Array.from({ length: n }, () => -1);
  let totalCost = 0;
  for (let j = 1; j <= n; j++) {
    const row = p[j]! - 1;
    const col = j - 1;
    const edgeCost = costs[row]![col]!;
    if (edgeCost >= MATCHING_INF) return null;
    assignment[row] = col;
    totalCost += edgeCost;
  }
  return { assignment, totalCost };
}

function matchPrincipalLines(
  paidPrincipals: readonly BookingLine[],
  copyPrincipals: readonly BookingLine[],
): Array<[BookingLine, BookingLine]> | null {
  const n = paidPrincipals.length;
  if (n !== copyPrincipals.length || n === 0) return null;
  if (n === 1) {
    const paidLine = paidPrincipals[0]!;
    const copyLine = copyPrincipals[0]!;
    if ((paidLine.cost === 0n) !== (copyLine.cost === 0n)) return null;
    return [[paidLine, copyLine]];
  }

  const paidSum = bookingSum([...paidPrincipals]);
  const shopSum = bookingSum([...copyPrincipals]);
  const costs: number[][] = paidPrincipals.map((paidLine) => {
    const paidName = normalizeLineName(paidLine.name);
    return copyPrincipals.map((copyLine) => {
      if (
        !isRatioCompatible(paidLine.cost!, copyLine.cost!, paidSum, shopSum)
      ) {
        return MATCHING_INF;
      }
      return paidName === normalizeLineName(copyLine.name) ? 0 : 1;
    });
  });

  const best = solveMinCostMatching(costs);
  if (!best) return null;

  for (let row = 0; row < n; row++) {
    const col = best.assignment[row]!;
    const saved = costs[row]![col]!;
    costs[row]![col] = MATCHING_INF;
    const alternate = solveMinCostMatching(costs);
    costs[row]![col] = saved;
    if (alternate && alternate.totalCost <= best.totalCost) {
      return null;
    }
  }

  return best.assignment.map((col, row) => [
    paidPrincipals[row]!,
    copyPrincipals[col]!,
  ]);
}

function isBlockedOnPaid(
  paidLine: BookingLine,
  field: string,
  incomingValue: unknown,
): boolean {
  return paidLine.decisions.some(
    (choice) =>
      (choice.channel === "assignment" &&
        choice.field === field &&
        choice.kind === "none") ||
      (choice.channel === "veto" &&
        choice.field === field &&
        isEqual(choice.value, incomingValue)),
  );
}

function isValidQuantityForCost(cost: bigint, quantity: number): boolean {
  if (quantity === 0 && cost >= 0n) return false;
  if (cost > 0n && quantity < 0) return false;
  if (cost < 0n && quantity > 0) return false;
  return true;
}

function collectHeaderRefusals(
  paid: Booking,
  copy: Booking,
  extras: ShopRestatementCopyExtras,
): string[] {
  const reasons: string[] = [];
  if (
    paid.lifecycleDisposition !== "active" ||
    copy.lifecycleDisposition !== "active"
  ) {
    reasons.push("Both Purchases must be active.");
  }
  if (paid.hasDrift || copy.hasDrift) {
    reasons.push("A Purchase has a pending Drift proposal.");
  }
  if (paid.sourceCurrency !== null || copy.sourceCurrency !== null) {
    reasons.push("Foreign-currency Shop restatement requires review.");
  }
  if (differs(paid.itemizationExpectation, copy.itemizationExpectation)) {
    reasons.push("The Purchases have conflicting itemization expectations.");
  }
  if (differs(paid.spendingCategoryId, copy.spendingCategoryId)) {
    reasons.push("The Purchases have conflicting spending categories.");
  }
  if (differs(paid.purchaserOverrideId, copy.purchaserOverrideId)) {
    reasons.push("The Purchases have conflicting purchaser overrides.");
  }
  if (extras.vendorAccountConflict) {
    reasons.push("The Purchases belong to different vendor accounts.");
  }
  const pointsReason = pointsConflict(paid, copy);
  if (pointsReason) reasons.push(pointsReason);

  if (
    copy.defaultProjectId !== null &&
    copy.defaultProjectId !== paid.defaultProjectId
  ) {
    reasons.push("The Shop copy has a conflicting default project.");
  }
  if (
    copy.defaultOutingId !== null &&
    copy.defaultOutingId !== paid.defaultOutingId
  ) {
    reasons.push("The Shop copy has a conflicting default outing.");
  }
  const copyDefaultTradeBlank =
    copy.defaultTrade === null ||
    (copy.defaultTrade === "other" && !extras.copyHasMemberDefaultTrade);
  if (!copyDefaultTradeBlank && copy.defaultTrade !== paid.defaultTrade) {
    reasons.push("The Shop copy has a conflicting default trade.");
  }
  if (copy.allocations.length > 0) {
    reasons.push("The Shop copy already has settlement allocations.");
  }
  if (extras.hasAttachmentsOnCopy) {
    reasons.push("The Shop copy has attachments.");
  }
  if (extras.hasInventoryOnCopy) {
    reasons.push("The Shop copy has linked inventory.");
  }
  if (extras.hasUtilityBillsOnCopy) {
    reasons.push("The Shop copy has linked utility bills.");
  }
  if (extras.hasEntityLinksOnCopy) {
    reasons.push("The Shop copy has entity links.");
  }
  if (extras.hasExceptionsOnCopy) {
    reasons.push("The Shop copy has recorded data exceptions.");
  }
  return reasons;
}

function collectLineRefusals(
  paid: Booking,
  copy: Booking,
  extras: ShopRestatementCopyExtras,
): string[] {
  const reasons: string[] = [];
  if (paid.lines.length === 0 || copy.lines.length === 0) {
    reasons.push("Both Purchases must have live Expense lines.");
  }

  for (const line of [...paid.lines, ...copy.lines]) {
    if (line.economicRole !== "vendor") {
      reasons.push(`${line.shortcode} is not a vendor-role Expense.`);
    }
    if (line.future) {
      reasons.push(`${line.shortcode} is a planned future Expense.`);
    }
    if (line.cost === null) {
      reasons.push(`${line.shortcode} is unpriced.`);
    }
    if (isRefundLine(line)) {
      reasons.push(`${line.shortcode} is a refund or credit line.`);
    }
    if (extras.offsetExpenseIds.has(line.id)) {
      reasons.push(`${line.shortcode} is part of a cancellation offset.`);
    }
  }

  for (const line of copy.lines) {
    if (line.lineKind === "unclassified") {
      reasons.push(`${line.shortcode} is unclassified.`);
    }
    if (line.shares.length > 0) {
      reasons.push(`${line.shortcode} on the Shop copy has recorded shares.`);
    }
    if ((extras.lineOutings.get(line.id) ?? null) !== null) {
      reasons.push(
        `${line.shortcode} on the Shop copy has an explicit outing.`,
      );
    }
    for (const choice of line.decisions) {
      if (choice.channel === "identity" || choice.channel === "rejection") {
        reasons.push(
          `${line.shortcode} on the Shop copy has a recorded ${choice.channel} decision.`,
        );
        continue;
      }
      if (!isMemberDecision(choice)) continue;
      if (
        choice.channel === "veto" ||
        !choice.field ||
        !ALLOWED_COPY_MEMBER_FIELDS.has(choice.field)
      ) {
        reasons.push(
          `${line.shortcode} on the Shop copy has a member decision on ${choice.field ?? choice.channel}.`,
        );
      }
    }
  }

  const paidSum = bookingSum(paid.lines);
  const copySum = bookingSum(copy.lines);
  if (paidSum <= 0n || copySum <= 0n) {
    reasons.push("Both Purchases must sum to a positive total.");
  } else if (paidSum !== copySum) {
    reasons.push("The two Purchases do not sum to the same total.");
  }
  if (paid.statedTotal !== null && paid.statedTotal !== paidSum) {
    reasons.push("The paid Purchase stated total does not match its lines.");
  }
  if (copy.statedTotal !== null && copy.statedTotal !== copySum) {
    reasons.push("The Shop copy stated total does not match its lines.");
  }
  if (
    extras.shopOrderTotal !== null &&
    (extras.shopOrderTotal !== paidSum || extras.shopOrderTotal !== copySum)
  ) {
    reasons.push("The Shop order total does not match both Purchases' lines.");
  }
  return reasons;
}

function collectRetiredLineRefusals(
  retired: readonly BookingLine[],
  extras: ShopRestatementCopyExtras,
): string[] {
  const reasons: string[] = [];
  for (const line of retired) {
    for (const blocker of line.retirementBlockers) {
      if (blocker !== receiptLineBlocker) {
        reasons.push(`${line.shortcode} ${blocker}.`);
      }
    }
    if (extras.inventoryExpenseIds.has(line.id)) {
      reasons.push(
        `${line.shortcode} has linked inventory that blocks retirement.`,
      );
    }
    if (extras.exceptionExpenseIds.has(line.id)) {
      reasons.push(
        `${line.shortcode} has recorded data exceptions that block retirement.`,
      );
    }
  }
  return reasons;
}

function buildPairCarryValues(
  paidLine: BookingLine,
  copyLine: BookingLine,
): BookingLineCarry["values"] {
  const values: BookingLineCarry["values"] = {};
  if (
    paidLine.productId === null &&
    copyLine.productId !== null &&
    !isBlockedOnPaid(paidLine, "productId", copyLine.productId)
  ) {
    values.productId = copyLine.productId;
  }
  const resultingProductId = values.productId ?? paidLine.productId;
  const productIsShops =
    copyLine.productId !== null && resultingProductId === copyLine.productId;
  if (productIsShops) {
    if (
      paidLine.productQuantity === null &&
      copyLine.productQuantity !== null &&
      isValidQuantityForCost(paidLine.cost!, copyLine.productQuantity) &&
      !isBlockedOnPaid(paidLine, "productQuantity", copyLine.productQuantity)
    ) {
      values.productQuantity = copyLine.productQuantity;
    }
    const resultingQuantity =
      values.productQuantity ?? paidLine.productQuantity;
    const copyUnit = copyLine.productQuantityUnit ?? null;
    if (
      resultingQuantity !== null &&
      (paidLine.productQuantityUnit ?? null) === null &&
      copyUnit !== null &&
      !isBlockedOnPaid(paidLine, "productQuantityUnit", copyUnit)
    ) {
      values.productQuantityUnit = copyUnit;
    }
  }
  if (
    paidLine.url === null &&
    copyLine.url !== null &&
    !isBlockedOnPaid(paidLine, "url", copyLine.url)
  ) {
    values.url = copyLine.url;
  }
  return values;
}

function planPairRestatement(
  paid: Booking,
  copy: Booking,
  paidPrincipals: readonly BookingLine[],
  copyPrincipals: readonly BookingLine[],
  extras: ShopRestatementCopyExtras,
  totalMinor: bigint,
): ShopRestatementPlan {
  const retiredReasons = collectRetiredLineRefusals(copy.lines, extras);
  if (retiredReasons.length > 0) {
    return { ok: false, reasons: [...new Set(retiredReasons)] };
  }

  const matched = matchPrincipalLines(paidPrincipals, copyPrincipals);
  if (!matched) {
    return {
      ok: false,
      reasons: [
        "Principal Expense lines could not be paired unambiguously by proportional price and name.",
      ],
    };
  }

  const pairs = matched.map(([paidLine, copyLine]) => ({
    paid: paidLine,
    copy: copyLine,
    carry: {
      from: copyLine,
      to: paidLine,
      values: buildPairCarryValues(paidLine, copyLine),
      shares: [],
      vetoes: [],
    },
  }));

  const pairByPaidId = new Map(pairs.map((p) => [p.paid.id, p]));
  const unmatchedRetiredCopyLines = copy.lines.filter(
    (line) => line.lineKind !== "principal",
  );
  const expectedSurvivingLines: ExpectedSurvivingLine[] = paid.lines.map(
    (line) => {
      const pair = pairByPaidId.get(line.id);
      return {
        id: line.id,
        cost: line.cost!,
        productId: pair?.carry.values.productId ?? line.productId,
      };
    },
  );

  return {
    ok: true,
    mode: "pair",
    paid,
    copy,
    pairs,
    unmatchedRetiredCopyLines,
    retiredExpenseIds: copy.lines.map((line) => line.id),
    expectedSurvivingLines,
    carriedDefaults: {},
    totalMinor,
  };
}

function planSplitRestatement(
  paid: Booking,
  copy: Booking,
  extras: ShopRestatementCopyExtras,
  totalMinor: bigint,
): ShopRestatementPlan {
  const paidLine = paid.lines[0]!;
  const reasons = collectRetiredLineRefusals([paidLine], extras);
  if (paidLine.productId !== null) {
    reasons.push(
      `${paidLine.shortcode} has a Product acquisition that cannot be split across items.`,
    );
  }
  if (paidLine.shares.length > 0) {
    reasons.push(
      `${paidLine.shortcode} has recorded shares that cannot be split across these items.`,
    );
  }
  const paidExplicitOutingId = extras.lineOutings.get(paidLine.id) ?? null;
  for (const choice of paidLine.decisions) {
    if (choice.field !== "outingId") continue;
    if (
      choice.channel === "assignment" &&
      choice.kind === "none" &&
      paid.defaultOutingId !== null
    ) {
      reasons.push(
        `${paidLine.shortcode} clears the Purchase default outing and cannot be split automatically.`,
      );
    } else if (choice.channel === "veto") {
      reasons.push(
        `${paidLine.shortcode} has an outing veto that cannot be split automatically.`,
      );
    }
  }
  if (reasons.length > 0) {
    return { ok: false, reasons: [...new Set(reasons)] };
  }

  const paidEffectiveTrade =
    paidLine.trade ??
    paidLine.fallback.trade ??
    extras.effectiveTrades.get(paidLine.id) ??
    null;

  const sanitizedPaidLine: BookingLine = {
    ...paidLine,
    fallback: {
      ...paidLine.fallback,
      trade: paidLine.fallback.trade ?? paidEffectiveTrade,
    },
    retirementBlockers: paidLine.retirementBlockers.filter(
      (blocker) => blocker !== receiptLineBlocker,
    ),
    decisions: paidLine.decisions.filter(
      (choice) =>
        !(
          choice.channel === "assignment" &&
          choice.field !== null &&
          SPLIT_SUPERSEDED_ASSIGNMENT_FIELDS.has(choice.field)
        ),
    ),
  };

  const originalCopyById = new Map(copy.lines.map((line) => [line.id, line]));
  const normalizedCopyLines: BookingLine[] = copy.lines.map((line) => {
    const hasTradeDecision = line.decisions.some(
      (choice) => choice.channel === "assignment" && choice.field === "trade",
    );
    return {
      ...line,
      trade: line.trade === "other" && !hasTradeDecision ? null : line.trade,
      fallback: {
        ...line.fallback,
        trade:
          line.fallback.trade === "other" && !extras.copyHasMemberDefaultTrade
            ? null
            : line.fallback.trade,
      },
    };
  });

  const retirement = planBookingLineRetirement(
    [sanitizedPaidLine],
    normalizedCopyLines,
    paid.parties,
  );
  if (retirement.reasons.length > 0) {
    return { ok: false, reasons: retirement.reasons };
  }

  const paidHasTradeChoice = paidLine.decisions.some(
    (choice) => choice.channel === "assignment" && choice.field === "trade",
  );
  const carries: BookingLineCarry[] = retirement.carries.map((carry) => {
    const originalCopy = originalCopyById.get(carry.to.id)!;
    const values: BookingLineCarry["values"] = { ...carry.values };
    if (
      "trade" in values &&
      values.trade === originalCopy.trade &&
      !paidHasTradeChoice
    ) {
      delete values.trade;
    }
    if (paidLine.date !== originalCopy.date) {
      values.date = paidLine.date;
    }
    if (
      originalCopy.lineKind === "principal" &&
      paidLine.costType !== originalCopy.costType
    ) {
      values.costType = paidLine.costType;
    }
    if (paidExplicitOutingId !== null) {
      values.outingId = paidExplicitOutingId;
    }
    return {
      ...carry,
      from: paidLine,
      to: originalCopy,
      values,
    };
  });

  return {
    ok: true,
    mode: "split",
    paid,
    copy,
    retiredPaidLine: paidLine,
    keptCopyLines: copy.lines,
    carries,
    retiredExpenseIds: [paidLine.id],
    expectedSurvivingLines: copy.lines.map((line) => ({
      id: line.id,
      cost: line.cost!,
      productId: line.productId,
    })),
    carriedDefaults: {},
    totalMinor,
  };
}

/**
 * Pure planner for merging a Shop copy Purchase into its numbered paid Purchase.
 * Supports PAIR (1-to-1 principal lines, retiring Shop's adjustment) and SPLIT
 * (one bundled paid line replaced by 2+ Shop principal lines plus adjustment).
 */
export function planShopRestatement(
  paid: Booking,
  copy: Booking,
  extras: ShopRestatementCopyExtras,
): ShopRestatementPlan {
  const reasons = [
    ...collectHeaderRefusals(paid, copy, extras),
    ...collectLineRefusals(paid, copy, extras),
  ];
  if (reasons.length > 0) {
    return { ok: false, reasons: [...new Set(reasons)] };
  }

  const paidSum = bookingSum(paid.lines);
  const paidPrincipals = paid.lines.filter(
    (line) => line.lineKind === "principal",
  );
  const copyPrincipals = copy.lines.filter(
    (line) => line.lineKind === "principal",
  );

  if (
    paidPrincipals.length >= 1 &&
    paidPrincipals.length === copyPrincipals.length
  ) {
    return planPairRestatement(
      paid,
      copy,
      paidPrincipals,
      copyPrincipals,
      extras,
      paidSum,
    );
  }
  if (
    paid.lines.length === 1 &&
    paidPrincipals.length === 1 &&
    copyPrincipals.length >= 2
  ) {
    return planSplitRestatement(paid, copy, extras, paidSum);
  }
  return {
    ok: false,
    reasons: [
      "The paid and Shop line counts do not fit a 1-to-1 pair or single-line split.",
    ],
  };
}
