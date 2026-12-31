import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";
import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";

import { sameLineTitle } from "~/domains/purchase-money/server/policy/import-lines";
import { arePurchasersCompatible } from "~/domains/purchase-money/server/policy/order-match";
import { plainDateDaysBetween } from "~/lib/household-date";
import type {
  DuplicateCandidateBase,
  DuplicateCause,
} from "~/server/generic/duplicates/core";
import type { KnownDuplicateEvidenceItem } from "~/server/generic/duplicates/wording";

/** Small rounding or estimated-tax gap (5 cents) between an order total and its card charge. */
export const PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR = 5n;

/** Same-store unpaid order to bank-only charge exact-amount window (18/19 live precision). */
export const PURCHASE_SAME_STORE_EXACT_WINDOW_DAYS = 5;

/** Cross-store exact-amount window with ~15:1 true-to-chance ratio in live data. */
export const PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS = 1;

/** Cross-store exact-amount window with ~1:1 true-to-chance ratio; 6+ days is coincidence. */
export const PURCHASE_CROSS_STORE_EXACT_WEAK_WINDOW_DAYS = 5;

/** Same-store near-total (within 5 cents) match window. */
export const PURCHASE_SAME_STORE_NEAR_TOTAL_WINDOW_DAYS = 2;

/** Same-store gap fully explained by recorded gift card or store credit match window. */
export const PURCHASE_SAME_STORE_STORED_VALUE_WINDOW_DAYS = 5;

/** Same-store unexplained smaller charge may post up to 1 day before the order date. */
export const PURCHASE_SAME_STORE_UNDERCHARGE_BEFORE_DAYS = 1;

/** Same-store unexplained smaller charge may post up to 4 days after the order date. */
export const PURCHASE_SAME_STORE_UNDERCHARGE_AFTER_DAYS = 4;

/** Split-charge authorization at the same store may appear up to 3 days before the order date. */
export const PURCHASE_SPLIT_CHARGE_BEFORE_DAYS = 3;

/** Split-shipment charges at the same store can settle up to 14 days after the order date. */
export const PURCHASE_SPLIT_CHARGE_AFTER_DAYS = 14;

/** Unpaid orders with the same item and total must fall on the same civil day. */
export const PURCHASE_SAME_ITEM_SAME_DAY_WINDOW_DAYS = 0;

/** A shipping-email order stub with a number and no total arrives within 3 days of its full order. */
export const PURCHASE_EMPTY_ORDER_NEAR_FULL_ORDER_WINDOW_DAYS = 3;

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
  readonly currency: string;
  readonly effectivePurchaserId: string | null;
  readonly lifecycleDisposition: "active" | "cancelled" | "refunded";
  readonly isReplacementOrder: boolean;
  readonly statedTotalMinor: bigint | null;
  readonly expenseTotalMinor: bigint | null;
  readonly bankAllocationTotalMinor: bigint;
  readonly allocationCount: number;
  readonly hasItemizedLines: boolean;
  /** True when the Purchase is a bank-only record with no order evidence or itemization. */
  readonly isBankOnly: boolean;
  /** Sum of recorded gift card or store credit (`stored_value`) payment evidence in minor units. */
  readonly storedValueMinor: bigint;
  /** Order keys extracted from Emails linked to this Purchase (raw or normalized). */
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
  | "different_currency"
  | "different_purchaser"
  | "cancelled_purchase"
  | "replacement_order"
  | "same_order_number_same_store"
  | "own_order_number_in_other_linked_mail"
  | "shared_order_number_both_numbered"
  | "shared_linked_mail_order_number"
  | "shared_tracking_number"
  | "different_own_order_numbers_same_store"
  | "same_store_exact_total_bank_match"
  | "cross_store_exact_total_close_date"
  | "cross_store_exact_total_near_date"
  | "same_store_near_total"
  | "same_store_stored_value_gap"
  | "same_store_smaller_charge_unexplained"
  | "same_store_split_charges"
  | "same_item_same_total_same_day"
  | "empty_order_near_full_order"
>;

const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value);

/** Effective minor-unit total used for duplicate comparison. */
export function effectivePurchaseTotalMinor(
  record: PurchaseDuplicateRecord,
): bigint | null {
  if (record.isBankOnly) {
    if (record.bankAllocationTotalMinor > 0n) {
      return record.bankAllocationTotalMinor;
    }
    return record.expenseTotalMinor ?? record.statedTotalMinor;
  }
  return record.statedTotalMinor ?? record.expenseTotalMinor;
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
    if (other.currency !== first.currency) {
      items.push({
        code: "different_currency",
        weight: "veto",
        facts: {
          leftCurrency: first.currency,
          rightCurrency: other.currency,
        },
      });
      break;
    }
  }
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
    totalB <= 0n
  ) {
    return items;
  }

  const offsetA = plainDateDaysBetween(target.date, donorA.date);
  const offsetB = plainDateDaysBetween(target.date, donorB.date);
  const withinWindow = (offset: number) =>
    offset >= -PURCHASE_SPLIT_CHARGE_BEFORE_DAYS &&
    offset <= PURCHASE_SPLIT_CHARGE_AFTER_DAYS;
  if (!withinWindow(offsetA) || !withinWindow(offsetB)) return items;

  const diff = absBigInt(targetTotal - (totalA + totalB));
  if (diff <= PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR) {
    items.push({
      code: "same_store_split_charges",
      weight: "strong",
      facts: {
        orderTotalMinor: targetTotal,
        donorTotalsMinor: [totalA, totalB],
        differenceMinor: diff,
        currency: target.currency,
        dayOffsets: [offsetA, offsetB],
      },
    });
  }
  return items;
}

function evaluateOrderAndTrackingEvidence(
  left: PurchaseDuplicateRecord,
  right: PurchaseDuplicateRecord,
  sameStore: boolean,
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
    } else {
      if (sameStore) {
        items.push({
          code: "different_own_order_numbers_same_store",
          weight: "against",
          facts: {
            leftOrderNumber: leftKey,
            rightOrderNumber: rightKey,
          },
        });
      }
      const crossRefKey = rightMail.has(leftKey)
        ? leftKey
        : leftMail.has(rightKey)
          ? rightKey
          : [...leftMail].find((key) => rightMail.has(key));
      if (crossRefKey) {
        items.push({
          code: "shared_order_number_both_numbered",
          weight: "weak",
          facts: {
            orderNumber: crossRefKey,
            sameStore,
            bothItemized: left.hasItemizedLines && right.hasItemizedLines,
          },
        });
      }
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
  const dayOffset = plainDateDaysBetween(order.date!, bank.date!);
  const signedDiff = orderTotal - bankTotal;
  const absDiff = absBigInt(signedDiff);

  if (absDiff === 0n) {
    if (sameStore) {
      return daysApart <= PURCHASE_SAME_STORE_EXACT_WINDOW_DAYS
        ? {
            code: "same_store_exact_total_bank_match",
            weight: "strong",
            facts: {
              amountMinor: orderTotal,
              currency: order.currency,
              daysApart,
            },
          }
        : null;
    }
    if (daysApart <= PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS) {
      return {
        code: "cross_store_exact_total_close_date",
        weight: "strong",
        facts: { amountMinor: orderTotal, currency: order.currency, daysApart },
      };
    }
    if (daysApart <= PURCHASE_CROSS_STORE_EXACT_WEAK_WINDOW_DAYS) {
      return {
        code: "cross_store_exact_total_near_date",
        weight: "weak",
        facts: { amountMinor: orderTotal, currency: order.currency, daysApart },
      };
    }
    return null;
  }

  if (!sameStore) return null;

  if (
    absDiff <= PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR &&
    daysApart <= PURCHASE_SAME_STORE_NEAR_TOTAL_WINDOW_DAYS
  ) {
    return {
      code: "same_store_near_total",
      weight: "strong",
      facts: {
        orderTotalMinor: orderTotal,
        chargeTotalMinor: bankTotal,
        differenceMinor: absDiff,
        currency: order.currency,
        daysApart,
      },
    };
  }
  if (
    signedDiff > PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR &&
    order.storedValueMinor > 0n &&
    absBigInt(signedDiff - order.storedValueMinor) <=
      PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR &&
    daysApart <= PURCHASE_SAME_STORE_STORED_VALUE_WINDOW_DAYS
  ) {
    return {
      code: "same_store_stored_value_gap",
      weight: "strong",
      facts: {
        orderTotalMinor: orderTotal,
        chargeTotalMinor: bankTotal,
        storedValueMinor: order.storedValueMinor,
        currency: order.currency,
        daysApart,
      },
    };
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
        currency: order.currency,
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
): PurchaseDuplicateEvidence[] {
  if (left.date === null || right.date === null) return [];
  const items: PurchaseDuplicateEvidence[] = [];
  const leftTotal = effectivePurchaseTotalMinor(left);
  const rightTotal = effectivePurchaseTotalMinor(right);
  const daysApart = Math.abs(plainDateDaysBetween(left.date, right.date));

  const unpaidAndBank =
    left.allocationCount === 0 && isBankOnlyWithoutNumber(right)
      ? {
          order: left,
          orderTotal: leftTotal,
          bank: right,
          bankTotal: rightTotal,
        }
      : right.allocationCount === 0 && isBankOnlyWithoutNumber(left)
        ? {
            order: right,
            orderTotal: rightTotal,
            bank: left,
            bankTotal: leftTotal,
          }
        : null;

  if (
    unpaidAndBank &&
    unpaidAndBank.orderTotal !== null &&
    unpaidAndBank.bankTotal !== null &&
    unpaidAndBank.orderTotal > 0n &&
    unpaidAndBank.bankTotal > 0n
  ) {
    const bankMatch = evaluateUnpaidVsBankEvidence(
      unpaidAndBank.order,
      unpaidAndBank.orderTotal,
      unpaidAndBank.bank,
      unpaidAndBank.bankTotal,
      sameStore,
      daysApart,
    );
    if (bankMatch) items.push(bankMatch);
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
    if (sharedItem) {
      items.push({
        code: "same_item_same_total_same_day",
        weight: "strong",
        facts: {
          amountMinor: leftTotal,
          currency: left.currency,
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
        ? left
        : isEmptyNumberedOrder(right) && leftTotal !== null && leftTotal > 0n
          ? right
          : null;
    if (emptyOrder) {
      items.push({
        code: "empty_order_near_full_order",
        weight: "weak",
        facts: {
          orderNumber: ownOrderKey(emptyOrder),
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
  return [
    ...collectCommonVetoes(
      [left, right],
      candidate.markedDistinct,
      candidate.replacementLinked ?? false,
    ),
    ...evaluateOrderAndTrackingEvidence(left, right, sameStore),
    ...evaluateAmountAndDateEvidence(left, right, sameStore),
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
