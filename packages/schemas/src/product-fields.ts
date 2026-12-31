import { plainDate } from "./base-entity";
import {
  productCategorySummary,
  rawProductCategorySummary,
} from "./product-category-fields";
import { z } from "zod";
import { priceShortcode, productShortcode } from "./identifier-fields";
import { money, moneyNullable } from "./money";

/** A USDA food link is a positive fdc_id, shared by identity and cache policy. */
export const hasFdcLink = (fdc_id: number | null | undefined): boolean =>
  fdc_id != null && fdc_id > 0;

/** Cycle-safe Product field schemas used by generated contracts. */
export const productCategory = productCategorySummary;
export const rawProductCategory = rawProductCategorySummary;

/** Product identity in linked-record and recommendation responses. */
export const productRefOut = z.object({
  id: productShortcode,
  name: z.string(),
});

/** Thin Product identity with a thumbnail for cookbook and import review. */
export const productSummaryWithCover = productRefOut.extend({
  coverUrl: z.string().nullable(),
});

/** A measured (non-`each`) price on a Product: paid weighed rate or best saved Price per unit. */
export const productMeasuredPrice = z.object({
  price: z.number().nonnegative(),
  amount: z.object({
    value: z.number().positive(),
    unit: z.string().min(1),
  }),
  basis: z.enum(["paid", "saved"]),
  id: priceShortcode.nullable(),
  seller: z.string().nullable(),
  seenOn: plainDate.nullable(),
  estimated: z.boolean(),
  receiptCount: z.number().int().positive().nullable(),
});
export type ProductMeasuredPrice = z.infer<typeof productMeasuredPrice>;

/** One collapsed average-price group on a Product: mean unrounded rate per 1 unit. */
export const productAveragePrice = z.object({
  unit: z.string().min(1),
  price: z.number().nonnegative(),
  count: z.number().int().positive(),
  estimated: z.boolean(),
});
export type ProductAveragePrice = z.infer<typeof productAveragePrice>;

/** Descriptive Cost is separate from the derived numeric valuation price. */
export const productCost = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("item"),
    amount: z.number(),
    /** Server-composed display text (`"$12.50"`). Absent on retained rows until backfilled. */
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("service_charge"),
    amount: z.number(),
    chargeCount: z.number().int().positive(),
    latestCharge: moneyNullable,
    /** Absent on retained publications until their evidence is backfilled. */
    chargeTotal: z.number().optional(),
    /** Server-composed display text (`"$65 / charge"`). Absent on retained rows until backfilled. */
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("measured"),
    /** Per-1-unit rate (`$/lb`, `$/g`); named `rate` so `cost.amount` readers never average or display it as an item price. */
    rate: z.number().nonnegative(),
    unit: z.string().min(1),
    basis: z.enum(["paid", "saved"]),
    id: priceShortcode.nullable(),
    seller: z.string().nullable(),
    seenOn: plainDate.nullable(),
    estimated: z.boolean(),
    receiptCount: z.number().int().positive().nullable(),
    /** Server-composed display text (`"$6.99 / lb"`). Absent on retained rows until backfilled. */
    label: z.string().optional(),
  }),
]);

/** The saved Price that stands in when no purchase prices a product. */
export const productRecordedPrice = z.object({
  id: priceShortcode,
  price: money,
  estimated: z.boolean(),
  seller: z.string().nullable(),
});

export const productPricingOut = z.object({
  cost: z
    .object({
      amount: moneyNullable,
      label: z.string().nullable(),
      explanation: z.string(),
      chargeCount: z.number().int().nonnegative(),
      latestCharge: moneyNullable,
    })
    .nullish(),
  derivedPrice: moneyNullable,
  recordedPrice: productRecordedPrice.nullish(),
  effectivePrice: moneyNullable,
  // "derived" also covers a saved Price; installed clients read only these values.
  source: z.enum(["derived", "none"]),
  knownExpenseCount: z.number().int().nonnegative(),
  unknownExpenseCount: z.number().int().nonnegative(),
  // Sum of acquisition quantities, which are fractional for by-weight lines.
  knownUnitCount: z.number().nonnegative(),
  partial: z.boolean(),
  /** Paid weighed rate (first), then best saved non-`each` Price per unit. Absent on old publications. */
  measuredPrices: z.array(productMeasuredPrice).nullish(),
  /** Collapsed average-price groups for consumption and display pricing. Absent on old publications. */
  averagePrices: z.array(productAveragePrice).nullish(),
});

/** Coverage evidence does not publish a second price or Cost result. */
export const productPricingEvidence = productPricingOut.pick({
  knownExpenseCount: true,
  unknownExpenseCount: true,
  knownUnitCount: true,
  partial: true,
  measuredPrices: true,
  averagePrices: true,
});

/** Private inputs captured with the scalar valuation-price publication. */
export const productPriceFacts = z.object({
  value: moneyNullable,
  evidence: z.object({
    recordedPrice: productRecordedPrice.nullish(),
    measuredPrices: z.array(productMeasuredPrice).nullish(),
    averagePrices: z.array(productAveragePrice).nullish(),
    service: z.boolean(),
    knownCost: z.number(),
    knownUnitCount: z.number(),
    knownExpenseCount: z.number().int().nonnegative(),
    unknownExpenseCount: z.number().int().nonnegative(),
  }),
});

export { moneyNullable };

/** Strict sign of a product's expected ledger quantity (`ledgerExpectedQuantitySign`). */
export const productExpectedQuantitySign = z.enum([
  "negative",
  "zero",
  "positive",
]);

/** Shelf against ledger where both are comparable (product `quantityVarianceState`). */
export const productQuantityVarianceState = z.enum(["matched", "mismatched"]);

/**
 * Whether a Product is used up (`consumable`) or kept and reused (`durable`).
 * Independent of `stockTracked`, the choice to count stock. Unset means
 * undecided; nothing penalizes it and it never rewrites existing Expenses —
 * it only informs project suggestions and worklist filters. Adding a value
 * widens the generated CHECK: ship the migration before the code.
 */
export const productKindValues = ["consumable", "durable"] as const;
export const productKindSchema = z.enum(productKindValues);
export type ProductKind = z.infer<typeof productKindSchema>;

export const PRODUCT_KIND_LABELS = {
  consumable: "Consumable",
  durable: "Durable",
} as const satisfies Record<ProductKind, string>;

/**
 * Optional retail package form (container noun) for shopping & inventory display
 * — e.g. `"can"`, `"bottle"`, `"bag"`, `"carton"`. Unset falls back to read-time
 * derivation from unit mappings and product title; never penalized by data-quality.
 */
export const productPackageFormValues = [
  "can",
  "bottle",
  "jar",
  "bag",
  "box",
  "carton",
  "pouch",
  "tub",
  "tube",
  "pack",
  "roll",
  "container",
] as const;
export const productPackageFormSchema = z.enum(productPackageFormValues);
export type ProductPackageForm = z.infer<typeof productPackageFormSchema>;

export const PRODUCT_PACKAGE_FORM_LABELS = {
  can: "Can",
  bottle: "Bottle",
  jar: "Jar",
  bag: "Bag",
  box: "Box",
  carton: "Carton",
  pouch: "Pouch",
  tub: "Tub",
  tube: "Tube",
  pack: "Pack",
  roll: "Roll",
  container: "Container",
} as const satisfies Record<ProductPackageForm, string>;
