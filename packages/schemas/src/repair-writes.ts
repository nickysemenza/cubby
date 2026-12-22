import { z } from "zod";

import {
  browserPageRef,
  itemizationRef,
  repairRequestKey,
  repairWriteRef,
} from "./browser-repair";
import { purchaseShortcode, runShortcode } from "./identifier-fields";

/** The direct writes of a private repair Run, and their one undo and stop. */

const saveOrderPageRequest = z.strictObject({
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

/** Why nothing was written. Every refusal leaves the Purchase as it was. */
const repairRefusal = z.enum([
  "stopped",
  "page_unusable",
  "wrong_store",
  "account_conflict",
  "number_missing",
  "different_purchase",
  "touches_mail",
  "needs_choice",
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
  /** Let Cubby start repair Runs by itself. Left out, it stays as it was. */
  unattended: z.boolean().optional(),
});
