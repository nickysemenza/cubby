import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";
import { RECONCILIATION_TOLERANCE } from "@cubby/schemas/purchase";
import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";

import { sameLineTitle } from "~/domains/purchase-money/server/policy/import-lines";
import {
  arePurchasersCompatible,
  isWithinForeignFxTolerance,
} from "~/domains/purchase-money/server/policy/order-match";
import { plainDateDaysBetween } from "~/lib/household-date";
import type {
  DuplicateCandidateBase,
  DuplicateCause,
} from "~/server/generic/duplicates/core";
import type { KnownDuplicateEvidenceItem } from "~/server/generic/duplicates/wording";

/** Rounding gap allowed between a USD order and its card charge: what a merge can book, so a listed match can be merged. */
export const PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR = moneyToMinor(
  RECONCILIATION_TOLERANCE,
);

/** Maximum FX drift (100 bps = 1%) for a weak foreign match. A strong same-store match uses the merge's own `isWithinForeignFxTolerance`. */
export const PURCHASE_FOREIGN_TOTAL_TOLERANCE_BPS = 100n;

/** Basis-point denominator for percentage tolerance checks. */
export const PURCHASE_TOLERANCE_BPS_DENOMINATOR = 10_000n;

/** Same-store bank charges normally post within 5 days of an unpaid order. */
export const PURCHASE_SAME_STORE_EXACT_WINDOW_DAYS = 5;

/** Across different store names, an exact-amount match within 1 day strongly indicates the same purchase. */
export const PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS = 1;

/** Across different store names, an exact-amount match 2–5 days away is weak; wider gaps are coincidence. */
export const PURCHASE_CROSS_STORE_EXACT_WEAK_WINDOW_DAYS = 5;

/** Same-store near-total (rounding or FX tolerance) match window. */
const PURCHASE_SAME_STORE_NEAR_TOTAL_WINDOW_DAYS = 2;

/** Same-store gap fully explained by recorded gift card or store credit match window. */
const PURCHASE_SAME_STORE_STORED_VALUE_WINDOW_DAYS = 5;

/** Same-store unexplained smaller charge may post up to 1 day before the order date. */
const PURCHASE_SAME_STORE_UNDERCHARGE_BEFORE_DAYS = 1;

/** Same-store unexplained smaller charge may post up to 4 days after the order date. */
const PURCHASE_SAME_STORE_UNDERCHARGE_AFTER_DAYS = 4;

/** Split-charge authorization at the same store may appear up to 3 days before the order date. */
export const PURCHASE_SPLIT_CHARGE_BEFORE_DAYS = 3;

/** Split-shipment charges at the same store can settle up to 14 days after the order date. */
export const PURCHASE_SPLIT_CHARGE_AFTER_DAYS = 14;

/** Unpaid orders with the same item and total must fall on the same civil day. */
const PURCHASE_SAME_ITEM_SAME_DAY_WINDOW_DAYS = 0;

/** A shipping-email order stub with a number and no total arrives within 3 days of its full order. */
const PURCHASE_EMPTY_ORDER_NEAR_FULL_ORDER_WINDOW_DAYS = 3;

/** Unpaid order vs already paid, itemized Purchase (same or different store, exact or foreign-priced) window. */
const PURCHASE_UNPAID_VS_PAID_ITEMIZED_WINDOW_DAYS = 1;

export type PurchaseDuplicateItem = {
  readonly productId: string | null;
  readonly title: string | null;
};

export type PurchaseDuplicateRecord = {
  readonly id: PurchaseId;
  readonly shortcode: string;
  readonly vendorId: VendorId;
  readonly vendorName: string;
  readonly date: string | null;
  readonly orderId: string | null;
  /** True when the paperwork was stated in a foreign currency (`sourceCurrency` is set); stored amounts are always USD. */
  readonly isForeignPriced: boolean;
  readonly effectivePurchaserId: string | null;
  readonly lifecycleDisposition: "active" | "cancelled" | "refunded";
  readonly isReplacementOrder: boolean;
  readonly statedTotalMinor: bigint | null;
  readonly expenseTotalMinor: bigint | null;
  /** Sum of positive bank allocations (original charge) in USD minor units, or null when none exist. */
  readonly bankOriginalChargeMinor: bigint | null;
  /** Earliest refund date (`transactionDate ?? postedDate`) on a bank-only Purchase, or null when none exist. */
  readonly firstRefundDate: string | null;
  readonly allocationCount: number;
  readonly hasItemizedLines: boolean;
  /** True when the Purchase is a bank-only record with no order evidence or itemization. */
  readonly isBankOnly: boolean;
  /** Sum of recorded gift card or store credit (`stored_value`) payment evidence in USD minor units. */
  readonly storedValueMinor: bigint;
  /** Normalized order keys extracted from Emails linked to this Purchase. */
  readonly linkedMailOrderKeys: readonly string[];
  /** Normalized tracking numbers from Shipments or linked Emails on this Purchase. */
  readonly trackingNumbers: readonly string[];
  /** Item-level evidence (Product ids and item titles) for same-item comparison. */
  readonly items: readonly PurchaseDuplicateItem[];
};

export type PurchasePairCandidate = Extract<
  DuplicateCandidateBase<PurchaseId>,
  { kind: "pair" }
> & {
  readonly left: PurchaseDuplicateRecord;
  readonly right: PurchaseDuplicateRecord;
  readonly markedDistinct: boolean;
  /** True when an explicit replacement relationship links these two Purchases. */
  readonly replacementLinked?: boolean;
  /** Populated when the two Purchases' stores are themselves a candidate Store pair. */
  readonly vendorPairCause: DuplicateCause | null;
};

/** Split-charge duplicate group; limited to exactly two same-store donors. */
export type PurchaseSplitGroupCandidate = Extract<
  DuplicateCandidateBase<PurchaseId>,
  { kind: "group" }
> & {
  readonly target: PurchaseDuplicateRecord;
  readonly donors: readonly [PurchaseDuplicateRecord, PurchaseDuplicateRecord];
  readonly markedDistinct: boolean;
};

export type PurchaseDuplicateCandidate =
  | PurchasePairCandidate
  | PurchaseSplitGroupCandidate;

export type PurchaseDuplicateEvidence = KnownDuplicateEvidenceItem<
  | "marked_distinct"
  | "different_purchaser"
  | "cancelled_purchase"
  | "replacement_order"
  | "same_order_number_same_store"
  | "same_order_number_cross_store_equal_total"
  | "own_order_number_in_other_linked_mail"
  | "shared_order_number_both_numbered"
  | "shared_linked_mail_order_number"
  | "shared_tracking_number"
  | "different_own_order_numbers_same_store"
  | "same_store_exact_total_bank_match"
  | "cross_store_exact_total_close_date"
  | "cross_store_exact_total_near_date"
  | "cross_store_foreign_near_total"
  | "unpaid_vs_paid_itemized_match"
  | "same_store_near_total"
  | "same_store_stored_value_gap"
  | "same_store_smaller_charge_unexplained"
  | "same_store_split_charges"
  | "same_item_same_total_same_day"
  | "empty_order_near_full_order"
>;

export const absBigInt = (value: bigint): bigint =>
  value < 0n ? -value : value;

/** Whether `absDiff` falls within the foreign-priced tolerance (rounding, or up to 1% of the order). */
function isWithinForeignTolerance(
  absDiffMinor: bigint,
  orderTotalMinor: bigint,
): boolean {
  return (
    absDiffMinor <= PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR ||
    absDiffMinor * PURCHASE_TOLERANCE_BPS_DENOMINATOR <=
      orderTotalMinor * PURCHASE_FOREIGN_TOTAL_TOLERANCE_BPS
  );
}

/** Effective USD minor-unit total used for duplicate comparison. */
export function effectivePurchaseTotalMinor(
  record: PurchaseDuplicateRecord,
): bigint | null {
  if (record.isBankOnly) {
    return record.bankOriginalChargeMinor !== null &&
      record.bankOriginalChargeMinor > 0n
      ? record.bankOriginalChargeMinor
      : null;
  }
  return record.statedTotalMinor ?? record.expenseTotalMinor;
}

type RefundTimingDisposition = "allow" | "cap_possible" | "block";

/** Compare an unpaid order date against a bank-only Purchase's first refund date. */
function bankRefundTiming(
  orderDate: string,
  bank: PurchaseDuplicateRecord,
): RefundTimingDisposition {
  if (!bank.isBankOnly || bank.firstRefundDate === null) return "allow";
  if (orderDate > bank.firstRefundDate) return "block";
  if (orderDate === bank.firstRefundDate) return "cap_possible";
  return "allow";
}

function applyRefundTimingCap<T extends PurchaseDuplicateEvidence>(
  item: T | null,
  timing: RefundTimingDisposition,
): T | null {
  if (item === null || timing === "block") return null;
  if (timing === "cap_possible" && item.weight === "strong") {
    return { ...item, weight: "weak" };
  }
  return item;
}

const ownOrderKey = (record: PurchaseDuplicateRecord): string =>
  normalizeOrderKey(record.orderId ?? "");

const isBankOnlyWithoutNumber = (record: PurchaseDuplicateRecord): boolean =>
  record.isBankOnly && record.allocationCount > 0 && ownOrderKey(record) === "";

const isEmptyNumberedOrder = (record: PurchaseDuplicateRecord): boolean => {
  if (ownOrderKey(record) === "") return false;
  if (record.allocationCount > 0 || record.hasItemizedLines) return false;
  const total = effectivePurchaseTotalMinor(record);
  return total === null || total === 0n;
};

const normalizedMailKeys = (record: PurchaseDuplicateRecord): Set<string> =>
  new Set(record.linkedMailOrderKeys.map(normalizeOrderKey).filter(Boolean));

const normalizedTrackingNumbers = (
  record: PurchaseDuplicateRecord,
): Set<string> =>
  new Set(
    record.trackingNumbers.map(shipmentTrackingComparisonKey).filter(Boolean),
  );

function findSharedItem(
  left: PurchaseDuplicateRecord,
  right: PurchaseDuplicateRecord,
): { productId: string | null; title: string | null } | null {
  const leftProductIds = new Set(
    left.items.flatMap((item) => (item.productId ? [item.productId] : [])),
  );
  for (const item of right.items) {
    if (item.productId && leftProductIds.has(item.productId)) {
      return { productId: item.productId, title: item.title };
    }
  }
  for (const leftItem of left.items) {
    const leftTitle = leftItem.title?.trim() ?? "";
    if (leftTitle.length < 2) continue;
    for (const rightItem of right.items) {
      const rightTitle = rightItem.title?.trim() ?? "";
      if (rightTitle.length < 2) continue;
      if (sameLineTitle(leftTitle, rightTitle)) {
        return { productId: null, title: leftTitle };
      }
    }
  }
  return null;
}

/** Each Purchase has an item the other lacks, so one shared item proves little. */
function haveDifferentItems(
  left: PurchaseDuplicateRecord,
  right: PurchaseDuplicateRecord,
): boolean {
  const hasOwnItem = (
    own: PurchaseDuplicateRecord,
    other: PurchaseDuplicateRecord,
  ) =>
    own.items.some((item) => !findSharedItem({ ...own, items: [item] }, other));
  return hasOwnItem(left, right) && hasOwnItem(right, left);
}

function collectCommonVetoes(
  records: readonly PurchaseDuplicateRecord[],
  markedDistinct: boolean,
  replacementLinked: boolean,
): PurchaseDuplicateEvidence[] {
  const items: PurchaseDuplicateEvidence[] = [];
  if (markedDistinct) {
    items.push({
      code: "marked_distinct",
      weight: "veto",
      facts: { entity: "purchase" },
    });
  }
  const first = records[0]!;
  for (const other of records.slice(1)) {
    if (
      !arePurchasersCompatible(
        first.effectivePurchaserId,
        other.effectivePurchaserId,
      )
    ) {
      items.push({
        code: "different_purchaser",
        weight: "veto",
        facts: {
          leftPurchaserId: first.effectivePurchaserId!,
          rightPurchaserId: other.effectivePurchaserId!,
        },
      });
      break;
    }
  }
  const cancelledShortcodes = records
    .filter((record) => record.lifecycleDisposition === "cancelled")
    .map((record) => record.shortcode);
  if (cancelledShortcodes.length > 0) {
    items.push({
      code: "cancelled_purchase",
      weight: "veto",
      facts: { cancelledShortcodes },
    });
  }
  const replacementShortcodes = replacementLinked
    ? records.map((record) => record.shortcode)
    : records
        .filter((record) => record.isReplacementOrder)
        .map((record) => record.shortcode);
  if (replacementShortcodes.length > 0) {
    items.push({
      code: "replacement_order",
      weight: "veto",
      facts: { shortcodes: replacementShortcodes },
    });
  }
  return items;
}

function evaluateSplitGroupEvidence(
  candidate: PurchaseSplitGroupCandidate,
): PurchaseDuplicateEvidence[] {
  const { target, donors } = candidate;
  const [donorA, donorB] = donors;
  const items = collectCommonVetoes(
    [target, donorA, donorB],
    candidate.markedDistinct,
    false,
  );

  if (target.allocationCount > 0 || target.date === null) return items;
  if (!isBankOnlyWithoutNumber(donorA) || !isBankOnlyWithoutNumber(donorB)) {
    return items;
  }
  if (donorA.id === donorB.id) return items;
  if (
    donorA.vendorId !== target.vendorId ||
    donorB.vendorId !== target.vendorId
  ) {
    return items;
  }
  if (donorA.date === null || donorB.date === null) return items;

  const targetTotal = effectivePurchaseTotalMinor(target);
  const totalA = effectivePurchaseTotalMinor(donorA);
  const totalB = effectivePurchaseTotalMinor(donorB);
  if (
    targetTotal === null ||
    totalA === null ||
    totalB === null ||
    targetTotal <= 0n ||
    totalA <= 0n ||
    totalB <= 0n ||
    totalA >= targetTotal ||
    totalB >= targetTotal
  ) {
    return items;
  }
  // Orders covered entirely by store credit expect no card charges.
  if (target.storedValueMinor >= targetTotal) return items;

  const timingA = bankRefundTiming(target.date, donorA);
  const timingB = bankRefundTiming(target.date, donorB);
  if (timingA === "block" || timingB === "block") return items;
  const combinedTiming: RefundTimingDisposition =
    timingA === "cap_possible" || timingB === "cap_possible"
      ? "cap_possible"
      : "allow";

  const offsetA = plainDateDaysBetween(target.date, donorA.date);
  const offsetB = plainDateDaysBetween(target.date, donorB.date);
  const withinWindow = (offset: number) =>
    offset >= -PURCHASE_SPLIT_CHARGE_BEFORE_DAYS &&
    offset <= PURCHASE_SPLIT_CHARGE_AFTER_DAYS;
  if (!withinWindow(offsetA) || !withinWindow(offsetB)) return items;

  const donorSum = totalA + totalB;
  const plainDiff = absBigInt(targetTotal - donorSum);
  const netTarget =
    target.storedValueMinor > 0n ? targetTotal - target.storedValueMinor : null;
  const netDiff = netTarget !== null ? absBigInt(netTarget - donorSum) : null;

  const matchedDiff =
    netDiff !== null && netDiff <= PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR
      ? netDiff
      : plainDiff <= PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR
        ? plainDiff
        : null;

  if (matchedDiff !== null) {
    const splitEvidence = applyRefundTimingCap(
      {
        code: "same_store_split_charges",
        weight: "strong",
        facts: {
          orderTotalMinor: targetTotal,
          donorTotalsMinor: [totalA, totalB],
          differenceMinor: matchedDiff,
          dayOffsets: [offsetA, offsetB],
        },
      },
      combinedTiming,
    );
    if (splitEvidence) items.push(splitEvidence);
  }
  return items;
}

function evaluateOrderAndTrackingEvidence(
  left: PurchaseDuplicateRecord,
  right: PurchaseDuplicateRecord,
  sameStore: boolean,
  leftTotal: bigint | null,
  rightTotal: bigint | null,
): PurchaseDuplicateEvidence[] {
  const items: PurchaseDuplicateEvidence[] = [];
  const leftKey = ownOrderKey(left);
  const rightKey = ownOrderKey(right);
  const leftMail = normalizedMailKeys(left);
  const rightMail = normalizedMailKeys(right);

  if (leftKey !== "" && rightKey !== "") {
    if (leftKey === rightKey) {
      if (sameStore && !(left.hasItemizedLines && right.hasItemizedLines)) {
        items.push({
          code: "same_order_number_same_store",
          weight: "proof",
          facts: { orderNumber: leftKey },
        });
      } else if (
        !sameStore &&
        leftTotal !== null &&
        rightTotal !== null &&
        leftTotal > 0n &&
        leftTotal === rightTotal
      ) {
        items.push({
          code: "same_order_number_cross_store_equal_total",
          weight: "strong",
          facts: { orderNumber: leftKey, amountMinor: leftTotal },
        });
      } else {
        items.push({
          code: "shared_order_number_both_numbered",
          weight: "weak",
          facts: {
            orderNumber: leftKey,
            sameStore,
            bothItemized: left.hasItemizedLines && right.hasItemizedLines,
          },
        });
      }
    } else if (sameStore) {
      // Two Purchases with different own order numbers get no positive email
      // evidence; at the same store they are evidence against being duplicates.
      items.push({
        code: "different_own_order_numbers_same_store",
        weight: "against",
        facts: {
          leftOrderNumber: leftKey,
          rightOrderNumber: rightKey,
        },
      });
    }
  } else if (leftKey !== "" || rightKey !== "") {
    const ownKey = leftKey !== "" ? leftKey : rightKey;
    const otherMail = leftKey !== "" ? rightMail : leftMail;
    if (otherMail.has(ownKey)) {
      items.push({
        code: "own_order_number_in_other_linked_mail",
        weight: "proof",
        facts: { orderNumber: ownKey },
      });
    } else {
      const sharedMailKey = [...leftMail].find((key) => rightMail.has(key));
      if (sharedMailKey) {
        items.push({
          code: "shared_linked_mail_order_number",
          weight: "weak",
          facts: { orderNumber: sharedMailKey },
        });
      }
    }
  } else {
    const sharedMailKey = [...leftMail].find((key) => rightMail.has(key));
    if (sharedMailKey) {
      items.push({
        code: "shared_linked_mail_order_number",
        weight: "weak",
        facts: { orderNumber: sharedMailKey },
      });
    }
  }

  const leftTracking = normalizedTrackingNumbers(left);
  const rightTracking = normalizedTrackingNumbers(right);
  const sharedTracking = [...leftTracking].find((num) =>
    rightTracking.has(num),
  );
  if (sharedTracking) {
    items.push({
      code: "shared_tracking_number",
      weight: "weak",
      facts: {
        trackingNumber: sharedTracking,
        bothNumbered: leftKey !== "" && rightKey !== "",
      },
    });
  }

  return items;
}

function evaluateUnpaidVsBankEvidence(
  order: PurchaseDuplicateRecord,
  orderTotal: bigint,
  bank: PurchaseDuplicateRecord,
  bankTotal: bigint,
  sameStore: boolean,
  daysApart: number,
): PurchaseDuplicateEvidence | null {
  // Fully covered by store credit -> no card charge is expected.
  if (order.storedValueMinor >= orderTotal) return null;

  const timing = bankRefundTiming(order.date!, bank);
  if (timing === "block") return null;

  const dayOffset = plainDateDaysBetween(order.date!, bank.date!);
  const signedDiff = orderTotal - bankTotal;
  const absDiff = absBigInt(signedDiff);

  if (absDiff === 0n) {
    if (sameStore) {
      return daysApart <= PURCHASE_SAME_STORE_EXACT_WINDOW_DAYS
        ? applyRefundTimingCap(
            {
              code: "same_store_exact_total_bank_match",
              weight: "strong",
              facts: { amountMinor: orderTotal, daysApart },
            },
            timing,
          )
        : null;
    }
    if (daysApart <= PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS) {
      return applyRefundTimingCap(
        {
          code: "cross_store_exact_total_close_date",
          weight: "strong",
          facts: { amountMinor: orderTotal, daysApart },
        },
        timing,
      );
    }
    if (daysApart <= PURCHASE_CROSS_STORE_EXACT_WEAK_WINDOW_DAYS) {
      return {
        code: "cross_store_exact_total_near_date",
        weight: "weak",
        facts: { amountMinor: orderTotal, daysApart },
      };
    }
    return null;
  }

  if (!sameStore) {
    if (
      order.isForeignPriced &&
      daysApart <= PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS &&
      isWithinForeignTolerance(absDiff, orderTotal)
    ) {
      return {
        code: "cross_store_foreign_near_total",
        weight: "weak",
        facts: {
          orderTotalMinor: orderTotal,
          chargeTotalMinor: bankTotal,
          differenceMinor: absDiff,
          daysApart,
        },
      };
    }
    return null;
  }

  const withinSameStoreNearTotal =
    absDiff <= PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR ||
    (order.isForeignPriced &&
      isWithinForeignFxTolerance(bankTotal, orderTotal));
  if (
    withinSameStoreNearTotal &&
    daysApart <= PURCHASE_SAME_STORE_NEAR_TOTAL_WINDOW_DAYS
  ) {
    return applyRefundTimingCap(
      {
        code: "same_store_near_total",
        weight: "strong",
        facts: {
          orderTotalMinor: orderTotal,
          chargeTotalMinor: bankTotal,
          differenceMinor: absDiff,
          daysApart,
        },
      },
      timing,
    );
  }
  if (
    signedDiff > PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR &&
    order.storedValueMinor > 0n &&
    absBigInt(signedDiff - order.storedValueMinor) <=
      PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR &&
    daysApart <= PURCHASE_SAME_STORE_STORED_VALUE_WINDOW_DAYS
  ) {
    return applyRefundTimingCap(
      {
        code: "same_store_stored_value_gap",
        weight: "strong",
        facts: {
          orderTotalMinor: orderTotal,
          chargeTotalMinor: bankTotal,
          storedValueMinor: order.storedValueMinor,
          daysApart,
        },
      },
      timing,
    );
  }
  if (
    signedDiff > 0n &&
    dayOffset >= -PURCHASE_SAME_STORE_UNDERCHARGE_BEFORE_DAYS &&
    dayOffset <= PURCHASE_SAME_STORE_UNDERCHARGE_AFTER_DAYS
  ) {
    return {
      code: "same_store_smaller_charge_unexplained",
      weight: "weak",
      facts: {
        orderTotalMinor: orderTotal,
        chargeTotalMinor: bankTotal,
        differenceMinor: signedDiff,
        dayOffset,
      },
    };
  }
  return null;
}

function evaluateAmountAndDateEvidence(
  left: PurchaseDuplicateRecord,
  right: PurchaseDuplicateRecord,
  sameStore: boolean,
  leftTotal: bigint | null,
  rightTotal: bigint | null,
): PurchaseDuplicateEvidence[] {
  if (left.date === null || right.date === null) return [];
  const items: PurchaseDuplicateEvidence[] = [];
  const daysApart = Math.abs(plainDateDaysBetween(left.date, right.date));

  const unpaidAndPaid =
    left.allocationCount === 0 && right.allocationCount > 0
      ? {
          order: left,
          orderTotal: leftTotal,
          paid: right,
          paidTotal: rightTotal,
        }
      : right.allocationCount === 0 && left.allocationCount > 0
        ? {
            order: right,
            orderTotal: rightTotal,
            paid: left,
            paidTotal: leftTotal,
          }
        : null;

  if (
    unpaidAndPaid &&
    unpaidAndPaid.orderTotal !== null &&
    unpaidAndPaid.paidTotal !== null &&
    unpaidAndPaid.orderTotal > 0n &&
    unpaidAndPaid.paidTotal > 0n
  ) {
    const { order, orderTotal, paid, paidTotal } = unpaidAndPaid;
    if (isBankOnlyWithoutNumber(paid)) {
      const bankMatch = evaluateUnpaidVsBankEvidence(
        order,
        orderTotal,
        paid,
        paidTotal,
        sameStore,
        daysApart,
      );
      if (bankMatch) items.push(bankMatch);
    } else if (
      paid.hasItemizedLines &&
      order.storedValueMinor < orderTotal &&
      daysApart <= PURCHASE_UNPAID_VS_PAID_ITEMIZED_WINDOW_DAYS &&
      !(ownOrderKey(order) !== "" && ownOrderKey(paid) !== "")
    ) {
      const absDiff = absBigInt(orderTotal - paidTotal);
      if (
        absDiff === 0n ||
        (order.isForeignPriced && isWithinForeignTolerance(absDiff, orderTotal))
      ) {
        items.push({
          code: "unpaid_vs_paid_itemized_match",
          weight: "weak",
          facts: {
            orderTotalMinor: orderTotal,
            paidTotalMinor: paidTotal,
            differenceMinor: absDiff,
            sameStore,
            daysApart,
          },
        });
      }
    }
  }

  if (
    left.allocationCount === 0 &&
    right.allocationCount === 0 &&
    leftTotal !== null &&
    rightTotal !== null &&
    leftTotal > 0n &&
    leftTotal === rightTotal &&
    daysApart <= PURCHASE_SAME_ITEM_SAME_DAY_WINDOW_DAYS
  ) {
    const sharedItem = findSharedItem(left, right);
    if (sharedItem && !haveDifferentItems(left, right)) {
      items.push({
        code: "same_item_same_total_same_day",
        weight: "strong",
        facts: {
          amountMinor: leftTotal,
          date: left.date,
          itemTitle: sharedItem.title,
          productId: sharedItem.productId,
        },
      });
    }
  }

  if (
    sameStore &&
    daysApart <= PURCHASE_EMPTY_ORDER_NEAR_FULL_ORDER_WINDOW_DAYS
  ) {
    const emptyOrder =
      isEmptyNumberedOrder(left) && rightTotal !== null && rightTotal > 0n
        ? { empty: left, other: right }
        : isEmptyNumberedOrder(right) && leftTotal !== null && leftTotal > 0n
          ? { empty: right, other: left }
          : null;
    if (
      emptyOrder &&
      bankRefundTiming(emptyOrder.empty.date!, emptyOrder.other) !== "block"
    ) {
      items.push({
        code: "empty_order_near_full_order",
        weight: "weak",
        facts: {
          orderNumber: ownOrderKey(emptyOrder.empty),
          daysApart,
        },
      });
    }
  }

  return items;
}

function evaluatePairEvidence(
  candidate: PurchasePairCandidate,
): PurchaseDuplicateEvidence[] {
  const { left, right } = candidate;
  const sameStore = left.vendorId === right.vendorId;
  const leftTotal = effectivePurchaseTotalMinor(left);
  const rightTotal = effectivePurchaseTotalMinor(right);
  return [
    ...collectCommonVetoes(
      [left, right],
      candidate.markedDistinct,
      candidate.replacementLinked ?? false,
    ),
    ...evaluateOrderAndTrackingEvidence(
      left,
      right,
      sameStore,
      leftTotal,
      rightTotal,
    ),
    ...evaluateAmountAndDateEvidence(
      left,
      right,
      sameStore,
      leftTotal,
      rightTotal,
    ),
  ];
}

/** Pure evidence evaluator for a Purchase duplicate pair or split-charge donor group. */
export function evaluatePurchaseDuplicateEvidence(
  candidate: PurchaseDuplicateCandidate,
): readonly PurchaseDuplicateEvidence[] {
  return candidate.kind === "group"
    ? evaluateSplitGroupEvidence(candidate)
    : evaluatePairEvidence(candidate);
}

/** Pure cause resolver: a cross-store Purchase pair points at its candidate Store pair. */
export function purchaseDuplicateCause(
  candidate: PurchaseDuplicateCandidate,
): DuplicateCause | null {
  return candidate.kind === "pair" ? candidate.vendorPairCause : null;
}
