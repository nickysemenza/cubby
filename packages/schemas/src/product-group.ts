import { z } from "zod";

import { productColorFact } from "./color";
import {
  productCategoryShortcode,
  productShortcode,
  runShortcode,
  vendorShortcode,
} from "./identifier-fields";
import { productRefOut } from "./product-fields";
import { productPurchased } from "./product-purchased";

/**
 * How two Products of one group may differ. The vocabulary is closed: any
 * other difference (organic, decaf, model year, a kit) is another item.
 */
export const productGroupFactKey = z.enum([
  "amount",
  "count",
  "size",
  "color",
  "flavor",
]);
export type ProductGroupFactKey = z.infer<typeof productGroupFactKey>;

export const PRODUCT_GROUP_FACT_LABELS: Record<ProductGroupFactKey, string> = {
  amount: "Amount",
  count: "Count",
  size: "Size",
  color: "Color",
  flavor: "Flavor",
};

const SIZE_ONLY_FACT_KEYS = new Set<ProductGroupFactKey>([
  "amount",
  "count",
  "size",
]);

/** Matches SQL `lower(btrim(coalesce(facts->key->>'value', '')))`. */
const normalizeGroupFactValue = (value: string | undefined): string =>
  (value ?? "").trim().toLowerCase();

/**
 * Fact columns where at least one member states a value and members differ.
 * Single TypeScript source of truth shared by Product page, list members, and search.
 */
export function differingGroupFactKeys(
  membersFacts: readonly ProductGroupFacts[],
): ProductGroupFactKey[] {
  if (membersFacts.length < 2) return [];
  const differing: ProductGroupFactKey[] = [];
  for (const key of productGroupFactKey.options) {
    const distinct = new Set<string>();
    for (const facts of membersFacts) {
      const normalized = normalizeGroupFactValue(facts[key]?.value);
      distinct.add(normalized);
    }
    if (distinct.size > 1) differing.push(key);
  }
  return differing;
}

function isSizeOnlyDiff(
  differingKeys: readonly ProductGroupFactKey[],
): boolean {
  return (
    differingKeys.length > 0 &&
    differingKeys.every((key) => SIZE_ONLY_FACT_KEYS.has(key))
  );
}

/** `"sizes"` when only amount/count/size differ; `"versions"` otherwise. */
export function productGroupFoldKind(
  membersFacts: readonly ProductGroupFacts[],
): "sizes" | "versions" {
  return isSizeOnlyDiff(differingGroupFactKeys(membersFacts))
    ? "sizes"
    : "versions";
}

export function productGroupTitle(
  differingKeys: readonly ProductGroupFactKey[],
): "Sizes" | "Versions" {
  return isSizeOnlyDiff(differingKeys) ? "Sizes" : "Versions";
}

/** Short human label of what distinguishes one member within its group (e.g. "16 oz", "Blue"). */
export function formatGroupMemberDiff(
  facts: ProductGroupFacts,
  differingKeys: readonly ProductGroupFactKey[],
): string | null {
  const parts = differingKeys
    .map((key) => facts[key]?.value?.trim())
    .filter((value): value is string => Boolean(value));
  return parts.length > 0 ? parts.join(" · ") : null;
}

const productGroupFact = z.object({
  /** The words themselves, exactly as the Product states them. */
  value: z.string().min(1),
  from: z.enum(["name", "size", "color"]),
});

export const productGroupFacts = z.partialRecord(
  productGroupFactKey,
  productGroupFact,
);
export type ProductGroupFacts = z.infer<typeof productGroupFacts>;

export const productGroupUnitPrice = z.object({
  price: z.number(),
  unit: z.literal(["oz", "fl oz", "each", "kg"]),
  label: z.string(),
});
export type ProductGroupUnitPrice = z.infer<typeof productGroupUnitPrice>;

const productGroupMember = z.object({
  id: productShortcode,
  name: z.string(),
  imageUrl: z.string().nullable(),
  facts: productGroupFacts,
  /** What the "Color" fact draws; null when it states none. */
  color: productColorFact.nullable(),
  /** This Product's own counted units; null when unknown. */
  onHandUnits: z.number().nullable(),
  /** Stock as recorded, such as `1 oz`. */
  onHandUnitsLabel: z.string().nullish(),
  lastPaid: z
    .object({
      date: z.iso.date(),
      /** Dollars for one of this Product. */
      price: z.number(),
      quantity: z.number(),
    })
    .nullable(),
  /** Each Product's average unit price in the group's comparison unit; present only when at least two members compare. */
  unitPrice: productGroupUnitPrice.nullable(),
  purchased: productPurchased.optional(),
});

const productGroupTitleSchema = z.enum(["Sizes", "Versions"]);

const productGroupDifferingFactSchema = z.object({
  key: productGroupFactKey,
  label: z.string(),
});

/** `members` is empty for an ungrouped Product; otherwise it includes it. */
export const productGroupOut = z.object({
  productId: productShortcode,
  title: productGroupTitleSchema,
  differingFacts: z.array(productGroupDifferingFactSchema),
  members: z.array(productGroupMember),
});
export type ProductGroupOut = z.infer<typeof productGroupOut>;

/** Maximum Product ids loaded per `product_enrichment_read.group` batch call. */
export const PRODUCT_GROUP_MAX_IDS = 200;

/** One Product (`{ id }`) or a set of Products (`{ ids }`, up to 200). */
export const productGroupInput = z.union([
  z.object({ id: productShortcode, ids: z.never().optional() }),
  z.object({
    ids: z.array(productShortcode).min(1).max(PRODUCT_GROUP_MAX_IDS),
    id: z.never().optional(),
  }),
]);

/** One group result per requested Product id in request order, including ungrouped Products (`members: []`). */
export const productGroupsOut = z.object({
  results: z.array(productGroupOut),
});

const productVersion = productGroupMember.extend({
  /** All stated facts, including the ones shared by every version. */
  facts: productGroupFacts.optional(),
  /** Current catalog specs keyed by their display labels. */
  specs: z.record(z.string(), z.string()).optional(),
  /** What sets it apart in its group, such as "Blue · Medium"; null when unstated. */
  label: z.string().nullable(),
  /** Labels of facts another member states and this one does not. */
  missing: z.array(z.string()),
});
export type ProductVersion = z.infer<typeof productVersion>;

const productVersionGroup = z.object({
  /** The first version's code: a stable key while the group keeps it. */
  id: productShortcode,
  title: z.string(),
  brand: z.object({ id: vendorShortcode, name: z.string() }),
  category: z
    .object({ id: productCategoryShortcode, name: z.string() })
    .nullable(),
  versions: z.array(productVersion),
});
export type ProductVersionGroup = z.infer<typeof productVersionGroup>;

/** Every group, ordered by category name (none last) and then title. */
export const productVersionsOut = z.object({
  groups: z.array(productVersionGroup),
});
export type ProductVersionsOut = z.infer<typeof productVersionsOut>;

const productGroupCorrection = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("with").describe("Belongs with this Product's group"),
    productId: productShortcode,
  }),
  z.object({
    kind: z.literal("not_with").describe("Never grouped with this Product"),
    productId: productShortcode,
  }),
  z.object({ kind: z.literal("none").describe("Belongs to no group") }),
  z.object({
    kind: z
      .literal("clear")
      .describe("Drop this Product's own corrections and let Cubby decide"),
  }),
]);
export type ProductGroupCorrection = z.infer<typeof productGroupCorrection>;

export const productGroupCorrectionInput = z.object({
  id: productShortcode,
  correction: productGroupCorrection,
});

const count = z.number().int().nonnegative();

export const groupProductsInputSchema = z.object({
  dryRun: z.boolean().default(true),
  /** Products per call, in whole brands; one larger brand is its own call. */
  batchSize: z.number().int().positive().max(200).default(50),
  brandIds: z.array(vendorShortcode).min(1).max(100).optional(),
  productIds: z.array(productShortcode).min(1).max(200).optional(),
  /** Pass the previous page's `nextAfterBrandId`. */
  afterBrandId: vendorShortcode.optional(),
});

export const groupProductsOutSchema = z.object({
  dryRun: z.boolean(),
  /** The batch to pass to `undoProductGroups`; null when nothing was written. */
  runId: runShortcode.nullable(),
  scanned: count,
  /** Products whose group or facts change; every one scanned gets an entry. */
  changed: count,
  groups: z.array(
    z.object({
      brand: z.string().nullable(),
      members: z.array(
        productRefOut.extend({
          facts: productGroupFacts,
          /** Whether this Product was already in this group. */
          already: z.boolean(),
        }),
      ),
    }),
  ),
  /** Products that lose the group they are in now. */
  ungrouped: z.array(productRefOut),
  /** Candidate sets left as they were: not answered, or changed meanwhile. */
  failures: z.array(
    z.object({ productIds: z.array(productShortcode), message: z.string() }),
  ),
  /** Products in candidate sets this page did not reach. */
  remaining: count,
  nextAfterBrandId: vendorShortcode.nullable(),
});
export type GroupProductsOut = z.infer<typeof groupProductsOutSchema>;

export const undoProductGroupsInputSchema = z.object({
  runId: runShortcode,
  dryRun: z.boolean().default(true),
});

const productGroupUndoSkip = z.enum([
  "changed_since",
  "held_by_correction",
  "product_removed",
  /** Its name or columns no longer state the facts it would get back. */
  "facts_changed",
  /** The group it would return to now holds a Product it was not with. */
  "group_changed",
]);
export type ProductGroupUndoSkip = z.infer<typeof productGroupUndoSkip>;

export const undoProductGroupsOutSchema = z.object({
  dryRun: z.boolean(),
  restored: z.array(productRefOut),
  skipped: z.array(productRefOut.extend({ reason: productGroupUndoSkip })),
});
export type UndoProductGroupsOut = z.infer<typeof undoProductGroupsOutSchema>;
