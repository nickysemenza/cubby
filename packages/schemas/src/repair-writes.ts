import { z } from "zod";

import { browserPageRef, itemizationRef } from "./browser-repair";
import { purchaseShortcode, runShortcode } from "./identifier-fields";

/** The direct writes of a private repair Run, and their one undo and stop. */

/** Names one repair write other than an itemization, for its undo. */
const repairWriteRef = z.string().regex(/^repair_[a-f0-9]{32}$/u);

export const saveOrderPageRequest = z.strictObject({
  requestKey: z
    .string()
    .trim()
    .min(1)
    .max(96)
    .describe("Reuse on retry. The same key returns the first receipt."),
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

/** Why nothing was written. Every refusal leaves the Purchase as it was. */
const orderPageRefusal = z.enum([
  "stopped",
  "number_missing",
  "page_unusable",
  "different_purchase",
  "touches_mail",
  "needs_choice",
]);
export type OrderPageRefusal = z.infer<typeof orderPageRefusal>;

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
    reason: orderPageRefusal,
    detail: z.string(),
  }),
]);
export type SaveOrderPageResult = z.infer<typeof saveOrderPageResult>;

const undoRequest = z.strictObject({
  purchaseShortcode,
  receiptRef: z.union([itemizationRef, repairWriteRef]),
});
export const undoRepairWriteInput = undoRequest;
export const undoRepairWriteResult = undoRequest.extend({
  /** True when this receipt was already undone. */
  replayed: z.boolean(),
});

export const repairWritesSwitch = z.strictObject({ enabled: z.boolean() });
