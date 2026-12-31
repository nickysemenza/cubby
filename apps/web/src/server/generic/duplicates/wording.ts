import type { Entity } from "@cubby/schemas/entity-core";

import type { DuplicateEvidenceItem } from "./core";

/**
 * Typed fact payloads for every declared duplicate evidence code.
 * Centralizing fact shapes and wording here keeps domain policies prose-free
 * and keeps `server/generic/duplicates/` free of upward domain imports.
 */
export type DuplicateEvidenceFactsByCode = {
  readonly marked_distinct: { readonly entity: Entity };
  readonly different_currency: {
    readonly leftCurrency: string;
    readonly rightCurrency: string;
  };
  readonly different_purchaser: {
    readonly leftPurchaserId: string;
    readonly rightPurchaserId: string;
  };
  readonly cancelled_purchase: {
    readonly cancelledShortcodes: readonly string[];
  };
  readonly replacement_order: { readonly shortcodes: readonly string[] };
  readonly same_order_number_same_store: { readonly orderNumber: string };
  readonly own_order_number_in_other_linked_mail: {
    readonly orderNumber: string;
  };
  readonly shared_order_number_both_numbered: {
    readonly orderNumber: string;
    readonly sameStore: boolean;
    readonly bothItemized: boolean;
  };
  readonly shared_linked_mail_order_number: { readonly orderNumber: string };
  readonly shared_tracking_number: {
    readonly trackingNumber: string;
    readonly bothNumbered: boolean;
  };
  readonly different_own_order_numbers_same_store: {
    readonly leftOrderNumber: string;
    readonly rightOrderNumber: string;
  };
  readonly same_store_exact_total_bank_match: {
    readonly amountMinor: bigint;
    readonly currency: string;
    readonly daysApart: number;
  };
  readonly cross_store_exact_total_close_date: {
    readonly amountMinor: bigint;
    readonly currency: string;
    readonly daysApart: number;
  };
  readonly cross_store_exact_total_near_date: {
    readonly amountMinor: bigint;
    readonly currency: string;
    readonly daysApart: number;
  };
  readonly same_store_near_total: {
    readonly orderTotalMinor: bigint;
    readonly chargeTotalMinor: bigint;
    readonly differenceMinor: bigint;
    readonly currency: string;
    readonly daysApart: number;
  };
  readonly same_store_stored_value_gap: {
    readonly orderTotalMinor: bigint;
    readonly chargeTotalMinor: bigint;
    readonly storedValueMinor: bigint;
    readonly currency: string;
    readonly daysApart: number;
  };
  readonly same_store_smaller_charge_unexplained: {
    readonly orderTotalMinor: bigint;
    readonly chargeTotalMinor: bigint;
    readonly differenceMinor: bigint;
    readonly currency: string;
    readonly dayOffset: number;
  };
  readonly same_store_split_charges: {
    readonly orderTotalMinor: bigint;
    readonly donorTotalsMinor: readonly [bigint, bigint];
    readonly differenceMinor: bigint;
    readonly currency: string;
    readonly dayOffsets: readonly [number, number];
  };
  readonly same_item_same_total_same_day: {
    readonly amountMinor: bigint;
    readonly currency: string;
    readonly date: string;
    readonly itemTitle: string | null;
    readonly productId: string | null;
  };
  readonly empty_order_near_full_order: {
    readonly orderNumber: string;
    readonly daysApart: number;
  };
  readonly two_system_stores: {
    readonly leftSystemKey: string;
    readonly rightSystemKey: string;
  };
  readonly store_same_normalized_name: {
    readonly normalizedName: string;
    readonly leftLabel: string;
    readonly rightLabel: string;
  };
  readonly store_name_contains: {
    readonly leftLabel: string;
    readonly rightLabel: string;
  };
  readonly store_small_spelling_difference: {
    readonly leftLabel: string;
    readonly rightLabel: string;
    readonly editDistance: number;
  };
  readonly store_shared_email_sender: {
    readonly senders: readonly string[];
  };
  readonly store_shared_site_domain: {
    readonly domains: readonly string[];
  };
  readonly store_likely_purchase_pair: { readonly count: number };
  readonly store_likely_purchase_pairs: { readonly count: number };
};

export type DuplicateEvidenceCode = keyof DuplicateEvidenceFactsByCode;

export type KnownDuplicateEvidenceItem<
  Code extends DuplicateEvidenceCode = DuplicateEvidenceCode,
> = {
  readonly [C in Code]: DuplicateEvidenceItem<
    C,
    DuplicateEvidenceFactsByCode[C]
  >;
}[Code];

type EvidenceFormatterMap = {
  readonly [C in DuplicateEvidenceCode]: (
    facts: DuplicateEvidenceFactsByCode[C],
  ) => string;
};

function formatMinorAmount(amountMinor: bigint, currency: string): string {
  const negative = amountMinor < 0n;
  const abs = negative ? -amountMinor : amountMinor;
  const whole = abs / 100n;
  const cents = (abs % 100n).toString().padStart(2, "0");
  const formattedWhole = whole
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  const sign = negative ? "\u2212" : "";
  return currency === "USD"
    ? `${sign}$${formattedWhole}.${cents}`
    : `${sign}${currency} ${formattedWhole}.${cents}`;
}

function formatDaysApart(daysApart: number): string {
  if (daysApart === 0) return "same day";
  return daysApart === 1 ? "1 day apart" : `${daysApart} days apart`;
}

function formatDayOffset(offset: number): string {
  if (offset === 0) return "same day";
  const abs = Math.abs(offset);
  const unit = abs === 1 ? "day" : "days";
  return offset < 0 ? `${abs} ${unit} earlier` : `${abs} ${unit} later`;
}

/**
 * Single owner of human-readable wording for every duplicate evidence code.
 * Domain policies emit typed `{ code, weight, facts }` only; all display prose
 * lives here (ADR 0040).
 */
export const DUPLICATE_EVIDENCE_WORDING: EvidenceFormatterMap = {
  marked_distinct: () => "Marked separate by a member",
  different_currency: ({ leftCurrency, rightCurrency }) =>
    `Different currencies (${leftCurrency} vs ${rightCurrency})`,
  different_purchaser: () => "Different purchasers",
  cancelled_purchase: ({ cancelledShortcodes }) =>
    cancelledShortcodes.length === 1
      ? "Order is cancelled"
      : "Cancelled orders",
  replacement_order: () => "Replacement order",
  same_order_number_same_store: ({ orderNumber }) =>
    `Same order number ${orderNumber} at the same store`,
  own_order_number_in_other_linked_mail: ({ orderNumber }) =>
    `Order number ${orderNumber} appears in linked email`,
  shared_order_number_both_numbered: ({ orderNumber }) =>
    `Shared order number ${orderNumber} while both records have their own numbers`,
  shared_linked_mail_order_number: ({ orderNumber }) =>
    `Linked emails mention the same order number ${orderNumber}`,
  shared_tracking_number: ({ trackingNumber }) =>
    `Shared tracking number ${trackingNumber}`,
  different_own_order_numbers_same_store: ({
    leftOrderNumber,
    rightOrderNumber,
  }) =>
    `Different order numbers at the same store (${leftOrderNumber} vs ${rightOrderNumber})`,
  same_store_exact_total_bank_match: ({ amountMinor, currency, daysApart }) =>
    `Exact total ${formatMinorAmount(amountMinor, currency)} at the same store (${formatDaysApart(daysApart)})`,
  cross_store_exact_total_close_date: ({ amountMinor, currency, daysApart }) =>
    `Exact total ${formatMinorAmount(amountMinor, currency)} across stores (${formatDaysApart(daysApart)})`,
  cross_store_exact_total_near_date: ({ amountMinor, currency, daysApart }) =>
    `Exact total ${formatMinorAmount(amountMinor, currency)} across stores (${formatDaysApart(daysApart)})`,
  same_store_near_total: ({ differenceMinor, currency, daysApart }) =>
    `Same store within ${formatMinorAmount(differenceMinor, currency)} (${formatDaysApart(daysApart)})`,
  same_store_stored_value_gap: ({ storedValueMinor, currency, daysApart }) =>
    `Gap explained by ${formatMinorAmount(storedValueMinor, currency)} gift card or store credit (${formatDaysApart(daysApart)})`,
  same_store_smaller_charge_unexplained: ({
    differenceMinor,
    currency,
    dayOffset,
  }) =>
    `Same-store charge is ${formatMinorAmount(differenceMinor, currency)} smaller (${formatDayOffset(dayOffset)})`,
  same_store_split_charges: ({ orderTotalMinor, donorTotalsMinor, currency }) =>
    `Two same-store charges (${formatMinorAmount(donorTotalsMinor[0], currency)} + ${formatMinorAmount(donorTotalsMinor[1], currency)}) add up to ${formatMinorAmount(orderTotalMinor, currency)}`,
  same_item_same_total_same_day: ({ amountMinor, currency, itemTitle }) =>
    itemTitle
      ? `Same item (${itemTitle}), same total ${formatMinorAmount(amountMinor, currency)}, same day`
      : `Same item, same total ${formatMinorAmount(amountMinor, currency)}, same day`,
  empty_order_near_full_order: ({ orderNumber, daysApart }) =>
    `Numbered order ${orderNumber} with no total near a full order (${formatDaysApart(daysApart)})`,
  two_system_stores: () => "Both records are system stores",
  store_same_normalized_name: ({ normalizedName }) =>
    `Same normalized store name (${normalizedName})`,
  store_name_contains: ({ leftLabel, rightLabel }) =>
    `One store name contains the other (${leftLabel} / ${rightLabel})`,
  store_small_spelling_difference: ({ leftLabel, rightLabel }) =>
    `Similar store spelling (${leftLabel} / ${rightLabel})`,
  store_shared_email_sender: ({ senders }) =>
    senders.length === 1
      ? `Exclusive email sender ${senders[0]}`
      : `Exclusive email senders ${senders.join(", ")}`,
  store_shared_site_domain: ({ domains }) =>
    domains.length === 1
      ? `Exclusive website domain ${domains[0]}`
      : `Exclusive website domains ${domains.join(", ")}`,
  store_likely_purchase_pair: ({ count }) =>
    `${count} likely duplicate purchase across these stores`,
  store_likely_purchase_pairs: ({ count }) =>
    `${count} likely duplicate purchases across these stores`,
};

/** Format one structured evidence item using the central wording catalog. */
export function formatDuplicateEvidence(
  item: KnownDuplicateEvidenceItem,
): string {
  const formatter = DUPLICATE_EVIDENCE_WORDING[item.code] as (
    facts: KnownDuplicateEvidenceItem["facts"],
  ) => string;
  return formatter(item.facts);
}

/** Format a candidate's evidence list into display lines. */
export function formatDuplicateEvidenceList(
  items: readonly KnownDuplicateEvidenceItem[],
): readonly string[] {
  return items.map(formatDuplicateEvidence);
}
