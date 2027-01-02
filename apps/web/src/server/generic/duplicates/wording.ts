import type { Entity } from "@cubby/schemas/entity-core";
import { displayGtin } from "@cubby/schemas/external-id";
import { minorToMoney } from "@cubby/schemas/values/money";

import { formatCurrency } from "~/lib/number-format";

import type {
  DuplicateEvidenceItem,
  EvidenceFacts,
  EvidenceFactValue,
  EvidenceWeight,
} from "./core";

/**
 * Typed fact payloads for every declared duplicate evidence code.
 * Centralizing fact shapes and wording here keeps domain policies prose-free
 * and keeps `server/generic/duplicates/` free of upward domain imports.
 * All money facts are USD minor-unit integers.
 */
type DuplicateEvidenceFactsByCode = {
  readonly marked_distinct: { readonly entity: Entity };
  readonly different_purchaser: {
    readonly leftPurchaserId: string;
    readonly rightPurchaserId: string;
  };
  readonly cancelled_purchase: {
    readonly cancelledShortcodes: readonly string[];
  };
  readonly replacement_order: { readonly shortcodes: readonly string[] };
  readonly same_order_number_same_store: { readonly orderNumber: string };
  readonly same_order_number_cross_store_equal_total: {
    readonly orderNumber: string;
    readonly amountMinor: bigint;
  };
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
    readonly daysApart: number;
  };
  readonly cross_store_exact_total_close_date: {
    readonly amountMinor: bigint;
    readonly daysApart: number;
  };
  readonly cross_store_exact_total_near_date: {
    readonly amountMinor: bigint;
    readonly daysApart: number;
  };
  readonly cross_store_foreign_near_total: {
    readonly orderTotalMinor: bigint;
    readonly chargeTotalMinor: bigint;
    readonly differenceMinor: bigint;
    readonly daysApart: number;
  };
  readonly unpaid_vs_paid_itemized_match: {
    readonly orderTotalMinor: bigint;
    readonly paidTotalMinor: bigint;
    readonly differenceMinor: bigint;
    readonly sameStore: boolean;
    readonly daysApart: number;
  };
  readonly same_store_near_total: {
    readonly orderTotalMinor: bigint;
    readonly chargeTotalMinor: bigint;
    readonly differenceMinor: bigint;
    readonly daysApart: number;
  };
  readonly same_store_stored_value_gap: {
    readonly orderTotalMinor: bigint;
    readonly chargeTotalMinor: bigint;
    readonly storedValueMinor: bigint;
    readonly daysApart: number;
  };
  readonly same_store_smaller_charge_unexplained: {
    readonly orderTotalMinor: bigint;
    readonly chargeTotalMinor: bigint;
    readonly differenceMinor: bigint;
    readonly dayOffset: number;
  };
  readonly same_store_split_charges: {
    readonly orderTotalMinor: bigint;
    readonly donorTotalsMinor: readonly [bigint, bigint];
    readonly differenceMinor: bigint;
    readonly dayOffsets: readonly [number, number];
  };
  readonly same_item_same_total_same_day: {
    readonly amountMinor: bigint;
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
  readonly store_likely_purchase_pair: { readonly count: number };
  readonly store_name_extends: {
    readonly shorterLabel: string;
    readonly longerLabel: string;
  };
  readonly store_shared_alias: {
    readonly sharedKey: string;
    readonly leftLabel: string;
    readonly rightLabel: string;
  };
  readonly bank_shared_covered_purchase: { readonly count: number };
  readonly bank_same_statement_snapshot: { readonly snapshotCount: number };
  readonly bank_cross_snapshot_twin: {
    readonly amountMinor: bigint;
    readonly daysApart: number;
  };
  readonly bank_twin_charge: {
    readonly amountMinor: bigint;
    readonly daysApart: number;
    readonly disjointSnapshots: boolean;
  };
  readonly bank_twin_overlapping_snapshot: {
    readonly amountMinor: bigint;
    readonly daysApart: number;
  };
  readonly bank_posting_lag_twin: {
    readonly amountMinor: bigint;
    readonly daysApart: number;
  };
  readonly bank_same_day_cross_snapshot_amount: {
    readonly amountMinor: bigint;
  };
  readonly product_brand_conflict: {
    readonly leftBrand: string | null;
    readonly rightBrand: string | null;
  };
  readonly product_same_group: { readonly groupKey: string };
  readonly product_variant_conflict: { readonly conflicts: readonly string[] };
  readonly product_category_conflict: { readonly entity: "product" };
  readonly product_unstated_variant: { readonly entity: "product" };
  readonly product_shared_gtin: { readonly gtin: string };
  readonly product_shared_exact_identifier: {
    readonly kind: string;
    readonly source: string | null;
    readonly externalId: string;
  };
  readonly product_same_brand_model_variant: {
    readonly brandName: string | null;
    readonly model: string;
    readonly color: string;
    readonly size: string;
  };
  readonly product_same_brand_model: {
    readonly brandName: string | null;
    readonly model: string;
  };
  readonly product_same_brand_exact_name: {
    readonly brandName: string | null;
  };
  readonly product_same_normalized_name: { readonly normalizedName: string };
};

type DuplicateEvidenceCode = keyof DuplicateEvidenceFactsByCode;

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

const formatUsdMinor = (amountMinor: bigint): string =>
  formatCurrency(minorToMoney(amountMinor));

function formatDaysApart(daysApart: number): string {
  if (daysApart === 0) return "on the same day";
  return daysApart === 1 ? "1 day apart" : `${daysApart} days apart`;
}

function pickSharedAlias(leftLabel: string, rightLabel: string): string | null {
  const left = leftLabel.trim();
  const right = rightLabel.trim();
  if (!left && !right) return null;
  if (!left) return right;
  if (!right) return left;
  return left.length <= right.length ? left : right;
}

const formatSameTotalAndDaysApart = ({
  amountMinor,
  daysApart,
}: {
  readonly amountMinor: bigint;
  readonly daysApart: number;
}): string =>
  `Same total, ${formatUsdMinor(amountMinor)}, ${formatDaysApart(daysApart)}`;

/**
 * Single owner of human-readable wording for every duplicate evidence code.
 * Domain policies emit typed `{ code, weight, facts }` only; all display prose
 * lives here (ADR 0040).
 */
const DUPLICATE_EVIDENCE_WORDING: EvidenceFormatterMap = {
  marked_distinct: () => "Marked separate",
  different_purchaser: () => "Different buyers",
  cancelled_purchase: ({ cancelledShortcodes }) =>
    cancelledShortcodes.length === 1
      ? "Order is cancelled"
      : "Cancelled orders",
  replacement_order: () => "Replacement order",
  same_order_number_same_store: ({ orderNumber }) =>
    `Same store and order number, ${orderNumber}`,
  same_order_number_cross_store_equal_total: ({ orderNumber, amountMinor }) =>
    `Same order number, ${orderNumber}, and total, ${formatUsdMinor(amountMinor)}`,
  own_order_number_in_other_linked_mail: ({ orderNumber }) =>
    `Order number ${orderNumber} appears in a linked email`,
  shared_order_number_both_numbered: ({ orderNumber }) =>
    `Both mention order ${orderNumber}, but each has its own number`,
  shared_linked_mail_order_number: ({ orderNumber }) =>
    `Linked emails mention order ${orderNumber}`,
  shared_tracking_number: ({ trackingNumber }) =>
    `Same tracking number, ${trackingNumber}`,
  different_own_order_numbers_same_store: ({
    leftOrderNumber,
    rightOrderNumber,
  }) =>
    `Different order numbers at the same store (${leftOrderNumber} and ${rightOrderNumber})`,
  same_store_exact_total_bank_match: ({ amountMinor, daysApart }) =>
    `Same store and total, ${formatUsdMinor(amountMinor)}, ${formatDaysApart(daysApart)}`,
  cross_store_exact_total_close_date: formatSameTotalAndDaysApart,
  cross_store_exact_total_near_date: formatSameTotalAndDaysApart,
  cross_store_foreign_near_total: ({ differenceMinor, daysApart }) =>
    `Totals within ${formatUsdMinor(differenceMinor)} after currency conversion, ${formatDaysApart(daysApart)}`,
  unpaid_vs_paid_itemized_match: ({
    orderTotalMinor,
    differenceMinor,
    sameStore,
    daysApart,
  }) => {
    if (differenceMinor === 0n) {
      return sameStore
        ? `Same store and total, ${formatUsdMinor(orderTotalMinor)}, one paid and one unpaid, ${formatDaysApart(daysApart)}`
        : `Same total, ${formatUsdMinor(orderTotalMinor)}, one paid and one unpaid, ${formatDaysApart(daysApart)}`;
    }
    return sameStore
      ? `Same store, totals within ${formatUsdMinor(differenceMinor)} after currency conversion, ${formatDaysApart(daysApart)}`
      : `Totals within ${formatUsdMinor(differenceMinor)} after currency conversion, ${formatDaysApart(daysApart)}`;
  },
  same_store_near_total: ({ differenceMinor, daysApart }) =>
    `Same store, totals within ${formatUsdMinor(differenceMinor)}, ${formatDaysApart(daysApart)}`,
  same_store_stored_value_gap: ({ storedValueMinor }) =>
    `${formatUsdMinor(storedValueMinor)} gift card or store credit makes up the difference`,
  same_store_smaller_charge_unexplained: ({ differenceMinor }) =>
    `Same store, but the charge is ${formatUsdMinor(differenceMinor)} less`,
  same_store_split_charges: ({ orderTotalMinor, donorTotalsMinor }) =>
    `Two charges add up: ${formatUsdMinor(donorTotalsMinor[0])} + ${formatUsdMinor(donorTotalsMinor[1])} = ${formatUsdMinor(orderTotalMinor)}`,
  same_item_same_total_same_day: ({ amountMinor, itemTitle }) =>
    itemTitle
      ? `Same item (${itemTitle}) and total, ${formatUsdMinor(amountMinor)}, on the same day`
      : `Same item and total, ${formatUsdMinor(amountMinor)}, on the same day`,
  empty_order_near_full_order: ({ orderNumber, daysApart }) =>
    `Order ${orderNumber} has no total, ${formatDaysApart(daysApart)} from a full order`,
  two_system_stores: () => "Both are built-in stores",
  store_same_normalized_name: () =>
    "Same name, ignoring punctuation and endings like LLC",
  store_likely_purchase_pair: ({ count }) =>
    count === 1
      ? "1 purchase that looks the same"
      : `${count} purchases that look the same`,
  store_name_extends: () => "One name starts with the other",
  store_shared_alias: ({ leftLabel, rightLabel }) => {
    const shared = pickSharedAlias(leftLabel, rightLabel);
    return shared ? `Both go by "${shared}"` : "Both go by the same name";
  },
  bank_shared_covered_purchase: () =>
    "Both charges are covered by the same purchase",
  bank_same_statement_snapshot: () => "Both appear in the same bank statement",
  bank_cross_snapshot_twin: ({ amountMinor, daysApart }) =>
    `Same account, merchant, and amount (${formatUsdMinor(amountMinor)}) from two bank sources, ${formatDaysApart(daysApart)}`,
  bank_twin_charge: ({ amountMinor, daysApart, disjointSnapshots }) =>
    disjointSnapshots
      ? `Same account, merchant, and amount (${formatUsdMinor(amountMinor)}) from two bank sources, ${formatDaysApart(daysApart)}`
      : `Same account, merchant, and amount (${formatUsdMinor(amountMinor)}), ${formatDaysApart(daysApart)}`,
  bank_twin_overlapping_snapshot: ({ amountMinor, daysApart }) =>
    `Same account, merchant, and amount (${formatUsdMinor(amountMinor)}), ${formatDaysApart(daysApart)}, with overlapping statement rows`,
  bank_posting_lag_twin: ({ amountMinor, daysApart }) =>
    `Same account, merchant, and amount (${formatUsdMinor(amountMinor)}), ${formatDaysApart(daysApart)}`,
  bank_same_day_cross_snapshot_amount: ({ amountMinor }) =>
    `Same account and amount (${formatUsdMinor(amountMinor)}) on the same day from two bank sources, with different descriptions`,
  product_brand_conflict: () => "Different brands",
  product_same_group: () => "Grouped as different versions of the same item",
  product_variant_conflict: ({ conflicts }) =>
    conflicts.length > 0
      ? `Different ${conflicts.join(", ")}`
      : "Different size or variant",
  product_category_conflict: () => "Different categories",
  product_unstated_variant: () =>
    "One names a specific variant the other does not",
  product_shared_gtin: ({ gtin }) => `Same barcode, ${displayGtin(gtin)}`,
  product_shared_exact_identifier: ({ kind, externalId }) => {
    const label =
      kind === "asin"
        ? "Amazon ASIN"
        : kind === "manufacturer_part"
          ? "part number"
          : kind === "retailer_sku"
            ? "SKU"
            : "identifier";
    return `Same ${label}, ${externalId}`;
  },
  product_same_brand_model_variant: ({ model, color, size }) =>
    `Same brand, model ${model}, color ${color}, and size ${size}`,
  product_same_brand_model: ({ model }) => `Same brand and model, ${model}`,
  product_same_brand_exact_name: ({ brandName }) =>
    brandName ? `Same brand (${brandName}) and name` : "Same brand and name",
  product_same_normalized_name: () => "Same name",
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

/** JSON-safe wrapper for `bigint` evidence facts stored in JSONB. */
type StoredEvidenceBigInt = { readonly $bigint: string };

type StoredEvidenceScalar =
  | string
  | number
  | boolean
  | null
  | StoredEvidenceBigInt;

type StoredEvidenceFactValue =
  | StoredEvidenceScalar
  | readonly (string | number | StoredEvidenceBigInt)[];

type StoredEvidenceFacts = Readonly<Record<string, StoredEvidenceFactValue>>;

type StoredDuplicateEvidenceItem = {
  readonly code: string;
  readonly weight: EvidenceWeight;
  readonly facts: StoredEvidenceFacts;
};

const isStoredBigInt = (value: unknown): value is StoredEvidenceBigInt =>
  typeof value === "object" &&
  value !== null &&
  "$bigint" in value &&
  typeof value.$bigint === "string";

/** Encode live `EvidenceFacts` (with `bigint`s) into JSONB-safe facts. */
export function encodeEvidenceFacts(facts: EvidenceFacts): StoredEvidenceFacts {
  const encoded: Record<string, StoredEvidenceFactValue> = {};
  for (const [key, value] of Object.entries(facts)) {
    if (typeof value === "bigint") {
      encoded[key] = { $bigint: value.toString() };
    } else if (Array.isArray(value)) {
      encoded[key] = value.map((entry) =>
        typeof entry === "bigint" ? { $bigint: entry.toString() } : entry,
      );
    } else {
      encoded[key] = value as StoredEvidenceScalar;
    }
  }
  return encoded;
}

/** Decode JSONB-safe facts back into live `EvidenceFacts` (restoring `bigint`s). */
function decodeEvidenceFacts(stored: StoredEvidenceFacts): EvidenceFacts {
  const decoded: Record<string, EvidenceFactValue> = {};
  for (const [key, value] of Object.entries(stored)) {
    if (isStoredBigInt(value)) {
      decoded[key] = BigInt(value.$bigint);
    } else if (Array.isArray(value)) {
      decoded[key] = value.map((entry) =>
        isStoredBigInt(entry) ? BigInt(entry.$bigint) : entry,
      );
    } else {
      decoded[key] = value as Exclude<EvidenceFactValue, readonly unknown[]>;
    }
  }
  return decoded;
}

/** Format one stored JSONB evidence item through the central wording catalog. */
export function formatStoredDuplicateEvidence(
  item: StoredDuplicateEvidenceItem,
): string {
  if (Object.hasOwn(DUPLICATE_EVIDENCE_WORDING, item.code)) {
    const formatter = DUPLICATE_EVIDENCE_WORDING[
      item.code as DuplicateEvidenceCode
    ] as (facts: EvidenceFacts) => string;
    return formatter(decodeEvidenceFacts(item.facts));
  }
  return item.code.replaceAll("_", " ");
}
