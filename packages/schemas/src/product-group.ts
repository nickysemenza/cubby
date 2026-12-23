import { z } from "zod";

import {
  productShortcode,
  runShortcode,
  vendorShortcode,
} from "./identifier-fields";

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

const productGroupMember = z.object({
  id: productShortcode,
  name: z.string(),
  imageUrl: z.string().nullable(),
  facts: productGroupFacts,
  /** This Product's own counted units; null when unknown. */
  onHandUnits: z.number().nullable(),
  lastPaid: z
    .object({
      date: z.iso.date(),
      /** Dollars for one of this Product. */
      price: z.number(),
      quantity: z.number(),
    })
    .nullable(),
  /** Present only when the group states comparable amounts. */
  unitPrice: z
    .object({
      price: z.number(),
      unit: z.literal(["oz", "fl oz", "each"]),
      label: z.string(),
    })
    .nullable(),
});

/** `members` is empty for an ungrouped Product; otherwise it includes it. */
export const productGroupOut = z.object({
  productId: productShortcode,
  members: z.array(productGroupMember),
});
export type ProductGroupOut = z.infer<typeof productGroupOut>;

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
const namedProduct = z.object({ id: productShortcode, name: z.string() });

export const groupProductsInputSchema = z.object({
  dryRun: z.boolean().default(true),
  /** Products per call, rounded up to whole candidate sets. */
  batchSize: z.number().int().positive().max(200).default(50),
  brandIds: z.array(vendorShortcode).min(1).max(100).optional(),
  productIds: z.array(productShortcode).min(1).max(200).optional(),
  /** Pass the previous page's `nextAfterProductId`. */
  afterProductId: productShortcode.optional(),
});

export const groupProductsOutSchema = z.object({
  dryRun: z.boolean(),
  /** The batch to pass to `undoProductGroups`; null when nothing was written. */
  runId: runShortcode.nullable(),
  scanned: count,
  /** Entries written, or that would be written. */
  changed: count,
  groups: z.array(
    z.object({
      brand: z.string().nullable(),
      members: z.array(
        namedProduct.extend({
          facts: productGroupFacts,
          /** Whether this Product was already in this group. */
          already: z.boolean(),
        }),
      ),
    }),
  ),
  /** Products that lose the group they are in now. */
  ungrouped: z.array(namedProduct),
  /** Candidate sets that could not be answered or changed while being read. */
  failures: z.array(
    z.object({ productIds: z.array(productShortcode), message: z.string() }),
  ),
  /** Products in candidate sets this page did not reach. */
  remaining: count,
  nextAfterProductId: productShortcode.nullable(),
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
]);
export type ProductGroupUndoSkip = z.infer<typeof productGroupUndoSkip>;

export const undoProductGroupsOutSchema = z.object({
  dryRun: z.boolean(),
  restored: z.array(namedProduct),
  skipped: z.array(namedProduct.extend({ reason: productGroupUndoSkip })),
});
export type UndoProductGroupsOut = z.infer<typeof undoProductGroupsOutSchema>;
