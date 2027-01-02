import { vendorFilterFields as vendorBaseFilterFields } from "./generated/entity-contracts.vendor.gen";
import { vendorFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.vendor.gen";
import { z } from "zod";

import { purchaseShortcode, vendorShortcode } from "./identifiers";
import { presenceFilter } from "./pagination";
import { vendorEmailSender } from "./vendor-import-fields";

const vendorOut = vendorFieldEnvelopeSchemas.output;

/** Comparison key for photo Brand evidence, member rejections and batch choices. */
export const brandNameKey = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * Vendor — the roster of places money goes. `Vendor ──< Purchase ──< Expense`:
 * a vendor issues purchases (`purchase`), each of which carries one or more
 * categorized lines of spend (`expense`). All money lives on `expense`; a
 * vendor holds identity only.
 */

export const fetchVendorLogoInput = z.object({ id: vendorShortcode });
export const setVendorSenderInput = z.strictObject({
  sender: vendorEmailSender,
  vendorId: vendorShortcode.nullable(),
  expectedVendorIds: z.array(vendorShortcode),
});
export const setVendorSenderOut = z.object({
  sender: z.string(),
  vendorId: vendorShortcode.nullable(),
  operationId: z.uuid().optional(),
  auditEntryKeys: z.array(z.string().min(1)).optional(),
});
const undoVendorSenderAuditEntryKeys = z
  .array(z.string().min(1))
  .min(1)
  .max(50)
  .describe(
    "Complete set of AuditLog entry keys created by one sender attribution operation.",
  );

export const undoVendorSenderInput = z.union([
  z.strictObject({
    questionId: z
      .uuid()
      .describe(
        "Answered vendor_sender Needs you question ID to undo using its stored receipt.",
      ),
  }),
  z.strictObject({
    operationId: z
      .uuid()
      .describe(
        "Operation ID returned by vendor.setSender or recorded on the sender attribution AuditLog entries.",
      ),
    sender: vendorEmailSender
      .optional()
      .describe("Normalized sender email address whose attribution changed."),
    auditEntryKeys: undoVendorSenderAuditEntryKeys.optional(),
  }),
  z.strictObject({
    sender: vendorEmailSender.describe(
      "Normalized sender email address whose attribution changed.",
    ),
    auditEntryKeys: undoVendorSenderAuditEntryKeys,
  }),
]);
export const undoVendorSenderOut = z.object({
  operationId: z.uuid(),
  sender: vendorEmailSender,
  restoredVendorIds: z.array(vendorShortcode),
  replayed: z.boolean(),
});

export const vendorFilterFields = {
  ...vendorBaseFilterFields,
  latestPurchaseDatePresenceFilter: presenceFilter,
  logoPresenceFilter: presenceFilter,
};
export const vendorFiltersSchema = z.object(vendorFilterFields);

const vendorOptionsOut = z.array(
  z.object({
    id: vendorShortcode,
    name: z.string(),
  }),
);
export type VendorOptionsOut = z.infer<typeof vendorOptionsOut>;

const vendorOrderChoice = z.object({
  survivor: purchaseShortcode,
  absorbed: purchaseShortcode,
  choice: z.enum(["same", "distinct"]),
});

export const mergeVendorsInput = z.object({
  keepId: vendorShortcode,
  mergeIds: z.array(vendorShortcode).min(1),
  orderChoices: z.array(vendorOrderChoice).optional(),
});
export type MergeVendorsInput = z.infer<typeof mergeVendorsInput>;

const purchaseBookingPreview = z.object({
  purchaseId: z.string(),
  lineCount: z.number().int().nonnegative(),
  signedSum: z.number(),
  statedTotal: z.number().nullable(),
  allocations: z.array(
    z.object({ transactionId: z.string(), amount: z.number() }),
  ),
});

const vendorMergeSpend = z.array(
  z.object({ vendorId: z.string(), spend: z.number() }),
);

export const vendorMergePreviewOut = z.object({
  keepId: vendorShortcode,
  notice: z.string(),
  orderChoices: z.array(
    vendorOrderChoice.omit({ choice: true }).extend({
      orderId: z.string(),
      choice: vendorOrderChoice.shape.choice.nullable(),
    }),
  ),
  folds: z.array(
    z
      .object({
        orderId: z.string(),
        survivor: purchaseBookingPreview,
        absorbed: purchaseBookingPreview,
      })
      .and(
        z.discriminatedUnion("rule", [
          z.object({
            rule: z.literal(["a", "b"]),
            mechanism: z.enum([
              "keep_booked_lines",
              "carry_duplicate_lines",
              "source_convergence",
            ]),
            after: purchaseBookingPreview,
            preservedInheritance: z.array(
              z.object({
                expenseId: z.string(),
                projectId: z.string().optional(),
                trade: z.string().optional(),
              }),
            ),
            acceptedSourceMoves: z.array(
              z.object({
                sourceOrderId: z.string(),
                lines: z.array(
                  z.object({
                    lineIndex: z.number(),
                    fromExpenseId: z.string(),
                    toExpenseId: z.string(),
                  }),
                ),
              }),
            ),
            retiredExpenses: z.array(
              z.object({
                expenseId: z.string(),
                carriedTo: z.array(
                  z.object({
                    expenseId: z.string(),
                    fields: z.array(z.string()),
                  }),
                ),
              }),
            ),
          }),
          z.object({
            rule: z.literal("c"),
            mechanism: z.literal("blocked"),
            after: z.null(),
            reasons: z.array(z.string()),
          }),
        ]),
      ),
  ),
  blockers: z.array(z.string()),
  spendBefore: vendorMergeSpend,
  spendAfter: vendorMergeSpend,
});

export type VendorMergePreviewOut = z.infer<typeof vendorMergePreviewOut>;
export const vendorMergeOrderReviewOut = vendorMergePreviewOut
  .pick({
    orderChoices: true,
  })
  .extend({ blockedFolds: z.array(z.string()) });

/**
 * What a vendor merge actually moved or carried — populated straight from the
 * merge's own `VendorMergePlan` (`repo/vendor.ts`'s `planVendorMerge`), never
 * computed fresh for reporting. Mirrors the `{ product, mergeSummary }` shape
 * `mergeProductsOut` uses.
 */
export const vendorMergeSummaryOut = z.object({
  keepId: vendorShortcode,
  /** Merged-away vendor rows, now soft-deleted tombstones. */
  deletedIds: z.array(vendorShortcode),
  /**
   * Vendor rows the merge actually soft-deleted, read back from the write
   * itself (`finalizeMerge`) rather than assumed from `mergeIds.length`.
   */
  merged: z.number().int().nonnegative(),
  purchasesRepointed: z.number().int().nonnegative(),
  /**
   * Purchases folded into a same-order survivor instead of re-pointed — their
   * expenses and documents moved with them, and the loser purchase was
   * soft-deleted. Reported as a count, not per-purchase: the plan tracks
   * folded pairs by internal purchase id, and turning those into the
   * `PUR-` shortcodes a caller could act on would need a lookup the plan
   * doesn't already carry.
   */
  purchasesFolded: z.number().int().nonnegative(),
  /** Member accounts moved to the survivor (it had none for that member). */
  vendorAccountsMoved: z.number().int().nonnegative(),
  /** Member accounts folded into the survivor's account for the same member. */
  vendorAccountsFolded: z.number().int().nonnegative(),
  carriedFields: z.array(z.string()),
});
export type VendorMergeSummaryOut = z.infer<typeof vendorMergeSummaryOut>;

export const mergeVendorsOut = z.object({
  vendor: vendorOut,
  mergeSummary: vendorMergeSummaryOut,
});

const ORDER_ID_TOKEN = "{orderId}";

/**
 * True for the synthetic keys Cubby's importers mint when a vendor issued no
 * order number — `txn:2023-09-17/639/5201` for an in-store Home Depot receipt.
 * These are Cubby's own identifiers, not the vendor's, so no template can
 * resolve them: Home Depot's in-store lookup additionally wants a receipt
 * number, register number, and transaction type that were never captured.
 * Linking one would produce a dead link, which is worse than plain text.
 */
export const isSyntheticOrderId = (orderId: string): boolean =>
  orderId.startsWith("txn:");

/**
 * A purchase's link out to the vendor's own order page, derived from the
 * vendor's template rather than stored per purchase — the same shape as
 * `canonicalExternalIdUrl`, which derives an Amazon product link from its ASIN.
 *
 * Null whenever the link can't be trusted: no template, no order id, a
 * synthetic order id, a template missing the `{orderId}` token (a half-typed
 * value shouldn't silently link every purchase to the same page), or a result
 * that isn't an absolute http(s) URL.
 *
 * That last check is load-bearing in two directions, because `orderUrlTemplate`
 * is unvalidated free text a human pastes into the vendor page or writes over
 * MCP, while the derived `orderUrl` is `z.url()` inside `strictOutput`:
 *
 * - A scheme-less paste (`homedepot.com/orders?orderID={orderId}` — the natural
 *   thing to copy out of a browser) yields a string `z.url()` REJECTS, which
 *   would throw during output validation and 500 every `purchase.list` /
 *   `expense.list` read containing that vendor, not merely drop the one link.
 * - `z.url()` ACCEPTS `javascript:alert(1)`, so validity alone is not enough:
 *   the result is rendered into an `href`, and a non-http(s) scheme there is a
 *   script-execution vector. Hence the explicit protocol allowlist rather than
 *   a bare `URL.canParse`.
 */
export const purchaseOrderUrl = (value: {
  orderUrlTemplate?: string | null;
  orderId?: string | null;
}): string | null => {
  const template = value.orderUrlTemplate?.trim();
  const orderId = value.orderId?.trim();
  if (!template || !orderId) return null;
  if (!template.includes(ORDER_ID_TOKEN)) return null;
  if (isSyntheticOrderId(orderId)) return null;

  const url = template.replaceAll(ORDER_ID_TOKEN, encodeURIComponent(orderId));
  const protocol = URL.parse(url)?.protocol;
  return protocol === "http:" || protocol === "https:" ? url : null;
};
