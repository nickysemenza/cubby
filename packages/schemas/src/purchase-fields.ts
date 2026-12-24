import { z } from "zod";
import { imageShortcode } from "./identifier-fields";

export const purchaseReconciliation = z.enum([
  "unknown",
  "match",
  "refund_adjusted",
  "mismatch",
]);
export const purchaseExpenseStatus = z.enum(["empty", "unpriced", "priced"]);
/** Points or miles spent on one Purchase: a whole number of points, never money. */
export const pointsAmount = z.number().int().positive().max(1_000_000_000_000);
export const purchaseDocumentKindValues = [
  "order_confirmation",
  "sales_order",
  "invoice",
  "receipt",
  "payment_receipt",
  "credit_memo",
  "return_authorization",
  "quote",
  "estimate",
  "contract",
  "statement",
  "specification",
  "other",
] as const;
export const purchaseDocumentKind = z.enum(purchaseDocumentKindValues);
export const purchaseImages = z.array(
  z
    .object({
      id: imageShortcode,
      url: z.url(),
      filename: z.string(),
      contentType: z.string(),
      /**
       * The R2 object key. Nothing RENDERS it — it's here because it's part of an
       * image's identity, and because `PendingDocument` (the upload widget's row
       * type) requires it, which is what lets the document list offer a detach
       * affordance without a per-document round-trip back to `image.getByID`.
       */
      key: z.string(),
      documentKind: purchaseDocumentKind,
    })
    .meta({ "x-cubby-live-entity": "image" }),
);

/** Where a Purchase's spending category came from. */
export const purchaseSpendingCategoryOrigin = z.enum([
  "legacy",
  "manual",
  "source",
]);

/** Explicit order lifecycle disposition for a Purchase. */
export const purchaseLifecycleDisposition = z.enum([
  "active",
  "cancelled",
  "refunded",
]);
