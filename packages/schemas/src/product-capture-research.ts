import { z } from "zod";

export const CAPTURE_PRODUCT_KIND = "product_capture_research";

const visit = z.strictObject({
  id: z.uuid(),
  kind: z.enum(["login_proof", "history", "order", "listing"]),
  url: z.url().max(2_048),
});
export type CaptureProductVisit = z.infer<typeof visit>;

export const captureProductLineBinding = z.strictObject({
  purchaseId: z.uuid(),
  expenseId: z.uuid(),
  observationId: z.uuid(),
  lineKey: z.string(),
});
export const productCaptureResult = z.enum([
  "verified",
  "unresolved",
  "sign_in",
  "challenge",
  "identity",
  "timeout",
  "stale_source",
]);
export const productCaptureInput = z.strictObject({
  kind: z.literal(CAPTURE_PRODUCT_KIND),
  productId: z.uuid(),
  revision: z.hash("sha256"),
  publicRunId: z.uuid().nullable(),
  targetGrantId: z.uuid(),
  accountId: z.uuid(),
  vendorId: z.uuid(),
  binding: captureProductLineBinding,
  evidenceKey: z.hash("sha256"),
  orderNumber: z.string(),
  historyUrl: z.url().nullable(),
  directUrl: z.url().nullable(),
  knownOrder: z.strictObject({ purchaseId: z.uuid(), url: z.url() }).optional(),
  visit,
  visitedHistory: z.array(z.url()).max(20),
  loginProvedBy: z.uuid().optional(),
  orderProvedBy: z.uuid().optional(),
  orderedAxes: z
    .strictObject({
      color: z.string().max(120).optional(),
      size: z.string().max(120).optional(),
      sku: z.string().max(120).optional(),
      gtin: z.string().max(14).optional(),
    })
    .optional(),
  orderVariantHints: z
    .strictObject({
      color: z.string().max(120).optional(),
      size: z.string().max(120).optional(),
      sku: z.string().max(120).optional(),
      ambiguous: z.literal(true).optional(),
    })
    .optional(),
  orderFoundInHistory: z.literal(true).optional(),
  restoredBy: z.uuid().optional(),
  resumeRequestedAt: z.iso.datetime().optional(),
  resumeDismissed: z.literal(true).optional(),
  recoveryOf: z.uuid().optional(),
  retryOf: z.uuid().optional(),
  result: productCaptureResult.optional(),
});
export type ProductCaptureInput = z.infer<typeof productCaptureInput>;
export type CaptureLineBinding = z.infer<typeof captureProductLineBinding>;
