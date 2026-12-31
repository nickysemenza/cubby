import { z } from "zod";

import { runShortcode } from "./identifier-fields";
import { normalizeBrowserDomain } from "./values/browser-domains";

export const CAPTURE_PRODUCT_KIND = "product_capture_research";

export const captureStopCode = z.enum([
  "denied_domain",
  "origin_not_approved",
  "host_changed",
]);

export const captureStopExplanation = {
  denied_domain: "Chrome blocked a restricted page.",
  origin_not_approved:
    "Chrome does not have permission to read the store site.",
  host_changed: "The store redirected Chrome to another site.",
} satisfies Record<z.output<typeof captureStopCode>, string>;

const httpsUrl = z.url({ protocol: /^https$/u }).max(2_048);
export const productResearchRedirectOrigin = httpsUrl.refine((value) => {
  const url = URL.parse(value);
  return (
    !!url &&
    value === url.origin &&
    !url.port &&
    !url.hostname.endsWith(".") &&
    !!normalizeBrowserDomain(url.hostname)
  );
});

export const productResearchActionInput = z.strictObject({
  runId: runShortcode,
  action: z.enum(["open_store", "approve_site", "retry"]),
  deviceId: z.uuid().optional(),
});
export type ProductResearchActionInput = z.infer<
  typeof productResearchActionInput
>;
export const productResearchActionOut = z.strictObject({
  accepted: z.boolean(),
});

export const productResearchHandoff = z.strictObject({
  id: z.uuid(),
  openUrl: httpsUrl,
  allowedProofUrls: z.array(httpsUrl).min(1).max(6),
});
export type ProductResearchHandoff = z.infer<typeof productResearchHandoff>;
export const productResearchHandoffResumeInput = z.strictObject({
  url: httpsUrl,
});
export const productResearchOriginApproval = z
  .strictObject({
    from: productResearchRedirectOrigin,
    to: productResearchRedirectOrigin,
  })
  .refine(({ from, to }) => from !== to);
export type ProductResearchOriginApproval = z.infer<
  typeof productResearchOriginApproval
>;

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
  /** Same-store redirect origin eligible for explicit member origin approval. */
  redirectOrigin: productResearchRedirectOrigin.optional(),
  /** Validated changed origin from a terminal unresolved redirect, for unattended back-off. */
  observedRedirectOrigin: productResearchRedirectOrigin.optional(),
  approvedOrigins: z.array(productResearchOriginApproval).max(8).optional(),
  handoff: productResearchHandoff
    .extend({
      expiresAt: z.iso.datetime(),
      claimedAt: z.iso.datetime().optional(),
      approvedOrigin: productResearchRedirectOrigin.optional(),
    })
    .optional(),
  recoveryOf: z.uuid().optional(),
  retryOf: z.uuid().optional(),
  result: productCaptureResult.optional(),
});
export type ProductCaptureInput = z.infer<typeof productCaptureInput>;
export type CaptureLineBinding = z.infer<typeof captureProductLineBinding>;
