import { z } from "zod";

import {
  browserPageRef,
  itemizationRef,
  repairRequestKey,
  repairWriteRef,
} from "./browser-repair";
import {
  expenseShortcode,
  imageShortcode,
  productShortcode,
  purchaseShortcode,
  runShortcode,
} from "./identifier-fields";

/** The direct writes of a private repair Run, and their one undo and stop. */

export const saveOrderPageRequest = z.strictObject({
  requestKey: repairRequestKey,
  purchaseShortcode,
  pageRef: browserPageRef.describe(
    "The completed page this Run read that shows the whole order. Its own address becomes the saved link.",
  ),
  orderId: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "The printed order number. Required when the purchase has none yet.",
    ),
});
export type SaveOrderPageRequest = z.output<typeof saveOrderPageRequest>;
export const saveOrderPageInput = saveOrderPageRequest.extend({
  runId: runShortcode.optional(),
});

const billingColumn = z.int().min(0).max(19);
/** The cells of a billing history's row that say one charge, by column. */
export const billingCells = z.strictObject({
  date: billingColumn,
  description: billingColumn.describe("Says what the charge was for."),
  amount: billingColumn,
  status: billingColumn.describe("Says the charge was paid."),
});
export type BillingCells = z.output<typeof billingCells>;
const billingRow = billingCells.extend({
  table: z.int().min(0).max(11),
  row: z.int().min(0).max(59),
});
export type BillingRow = z.output<typeof billingRow>;

export const fillFromBillingRequest = z.strictObject({
  requestKey: repairRequestKey,
  purchaseShortcode,
  pageRef: browserPageRef.describe(
    "The completed page this Run read that is the store's billing history.",
  ),
  row: billingRow.describe(
    "Where the page's `tables` print this charge. Every number counts from 0, and row 0 is the table's first, a header too.",
  ),
});
export type FillFromBillingRequest = z.output<typeof fillFromBillingRequest>;
export const fillFromBillingInput = fillFromBillingRequest.extend({
  runId: runShortcode.optional(),
});

/** Why nothing was written. A refusal leaves the Purchase, or the one line it
 * names, as it was. */
const repairRefusal = z.enum([
  "stopped",
  "page_unusable",
  "wrong_store",
  "account_conflict",
  "number_missing",
  "different_purchase",
  "touches_mail",
  "needs_choice",
  "already_saved",
  "conflict",
  // One line of a Product link.
  "not_on_purchase",
  "already_linked",
  "held",
  "not_expected",
  "failed",
  // A Product's cover.
  "wrong_listing",
  "has_cover",
  "photo_unusable",
  // A row of a billing history.
  "not_one_charge",
  "row_unclear",
]);
export type RepairRefusal = z.infer<typeof repairRefusal>;

export const saveOrderPageResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("applied"),
    receiptRef: repairWriteRef,
    purchaseShortcode,
    orderId: z.string(),
    orderUrl: z.string(),
    /** True when this key already wrote and nothing was written again. */
    replayed: z.boolean(),
    /** True when the member has since undone this receipt. */
    undone: z.boolean(),
  }),
  z.object({
    status: z.literal("refused"),
    reason: repairRefusal,
    detail: z.string(),
  }),
]);
export type SaveOrderPageResult = z.infer<typeof saveOrderPageResult>;

export const fillFromBillingResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("applied"),
    receiptRef: repairWriteRef,
    purchaseShortcode,
    expenseShortcode,
    /** What the row says the charge was for. */
    name: z.string(),
    /** The Product another charge of the same plan and price has. */
    productShortcode: productShortcode.nullable(),
    replayed: z.boolean(),
    undone: z.boolean(),
  }),
  z.object({
    status: z.literal("refused"),
    reason: repairRefusal,
    detail: z.string(),
  }),
]);
export type FillFromBillingResult = z.infer<typeof fillFromBillingResult>;

/** The Product an item should have: one there is, or a new one. */
export const productChoice = z.union([
  z.strictObject({ existing: productShortcode }),
  z.strictObject({
    create: z
      .strictObject({ brand: z.string().trim().min(1).max(120).optional() })
      .describe("A new Product, named by the item's title."),
  }),
]);
export const linkProductsRequest = z.strictObject({
  requestKey: repairRequestKey,
  purchaseShortcode,
  pageRef: browserPageRef
    .describe("The completed page this Run read that shows the whole order.")
    .optional(),
  acceptedReceipt: z
    .literal(true)
    .describe(
      "Use the verified receipt already accepted for this Purchase. Omit pageRef.",
    )
    .optional(),
  lines: z
    .array(
      z.strictObject({
        expenseShortcode,
        choices: z
          .array(productChoice)
          .min(1)
          .max(4)
          .describe("One choice when it is clear. Several ask the member."),
      }),
    )
    .min(1)
    .max(20)
    .refine(
      (lines) =>
        new Set(lines.map((line) => line.expenseShortcode)).size ===
        lines.length,
      "Give each item once.",
    ),
});
export type LinkProductsRequest = z.output<typeof linkProductsRequest>;
export const linkProductsInput = linkProductsRequest.extend({
  runId: runShortcode.optional(),
});

/** Each line is written or refused by itself. */
export const linkProductsResult = z.object({
  purchaseShortcode,
  lines: z.array(
    z.discriminatedUnion("status", [
      z.object({
        status: z.literal("applied"),
        expenseShortcode,
        receiptRef: repairWriteRef,
        productShortcode,
        created: z.boolean(),
        replayed: z.boolean(),
        undone: z.boolean(),
      }),
      z.object({
        status: z.literal("refused"),
        expenseShortcode,
        reason: repairRefusal,
        detail: z.string(),
      }),
    ]),
  ),
});
export type LinkProductsResult = z.infer<typeof linkProductsResult>;

export const saveProductCoverRequest = z.strictObject({
  requestKey: repairRequestKey,
  purchaseShortcode,
  productShortcode: productShortcode.describe(
    "A Product linked to an item of this purchase.",
  ),
  pageRef: browserPageRef.describe(
    "The completed page this Run read that is the Product's own listing.",
  ),
  coverKey: imageShortcode.describe(
    "The stagedMediaKey of one photo on that page.",
  ),
  orderPageRef: browserPageRef
    .optional()
    .describe(
      "The purchase's complete order page. Required when the Product has no saved listing at this store.",
    ),
});
export type SaveProductCoverRequest = z.output<typeof saveProductCoverRequest>;
export const saveProductCoverInput = saveProductCoverRequest.extend({
  runId: runShortcode.optional(),
});
export const saveProductCoverResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("applied"),
    receiptRef: repairWriteRef,
    productShortcode,
    imageShortcode,
    replayed: z.boolean(),
    undone: z.boolean(),
  }),
  z.object({
    status: z.literal("refused"),
    reason: repairRefusal,
    detail: z.string(),
  }),
]);
export type SaveProductCoverResult = z.infer<typeof saveProductCoverResult>;

const undoRequest = z.strictObject({
  purchaseShortcode,
  receiptRef: z.union([itemizationRef, repairWriteRef]),
});
export const undoRepairWriteInput = undoRequest;
export const undoRepairWriteResult = undoRequest.extend({
  /** True when this receipt was already undone. */
  replayed: z.boolean(),
});

export const repairWritesSwitch = z.strictObject({
  enabled: z.boolean(),
  /** Let Cubby start repair Runs by itself for the member who sets it. Left
   * out, it stays as it was. */
  unattended: z.boolean().optional(),
});
