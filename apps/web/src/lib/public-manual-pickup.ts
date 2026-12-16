import { z } from "zod";

export const publicManualJob = "public_product_manual";
export const publicManualRunnerPath = "/api/research-pickup";
export const publicManualToken = /^cubby_manual_[a-f0-9]{64}$/;
export const publicManualIdentity = z.strictObject({
  brand: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 &'().-]{0,59}$/),
  model: z
    .string()
    .trim()
    .max(64)
    // Preserve a two-digit variant suffix in the signed identity. Only
    // documentId is ever used to construct a catalog path.
    .regex(/^(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]+(?:\/\d{2})?$/),
});
const publicManualDocumentId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
export const publicManualCatalogEntry = publicManualIdentity.extend({
  documentId: publicManualDocumentId,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export const directManualReference = publicManualIdentity.extend({
  pdf: z
    .string()
    .max(320)
    .regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.pdf$/),
});
const claimFence = {
  job: z.literal(publicManualJob),
  claim: z.uuid(),
  generation: z.number().int().positive(),
};
export const publicManualClaim = publicManualIdentity.extend({
  ...claimFence,
  expiresAt: z.iso.datetime(),
  catalog: z.url({ protocol: /^https$/ }),
});
const publicManualReport = z.strictObject({
  action: z.literal("report"),
  ...claimFence,
  evidence: z
    .union([publicManualCatalogEntry, directManualReference])
    .nullable(),
});
export const publicManualRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("next"),
    identity: publicManualIdentity.optional(),
    job: z.literal(publicManualJob),
  }),
  publicManualReport,
]);
export type PublicManualReport = z.infer<typeof publicManualReport>;
export type PublicManualIdentity = z.infer<typeof publicManualIdentity>;

/** A configured public catalog namespace. Job input never selects a host or path. */
export function publicManualCatalogBase(input: string | undefined): URL | null {
  if (!input || !/^https:\/\/[a-z0-9.-]+\/(?:[a-z0-9-]+\/)+$/.test(input))
    return null;
  const url = URL.parse(input);
  if (!url || !url.hostname.includes(".") || /^[\d.]+$/.test(url.hostname))
    return null;
  if (
    [".localhost", ".test", ".internal", ".local"].some((suffix) =>
      url.hostname.endsWith(suffix),
    )
  )
    return null;
  return url;
}

export function samePublicManualIdentity(
  a: PublicManualIdentity,
  b: PublicManualIdentity,
) {
  return (
    a.brand.toLowerCase() === b.brand.toLowerCase() &&
    a.model.toLowerCase() === b.model.toLowerCase()
  );
}

/** Canonical bytes signed by the approved public catalog's publisher. */
export function publicManualSignedEntry(
  base: URL,
  entry: z.infer<typeof publicManualCatalogEntry>,
) {
  return JSON.stringify([
    publicManualJob,
    base.href,
    entry.brand,
    entry.model,
    entry.documentId,
  ]);
}
