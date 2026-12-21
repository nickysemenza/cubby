import { z } from "zod";

/**
 * Facet names a manifest check may declare. Kept apart from `data-quality.ts`
 * so `entity-definitions/definition.ts` can validate a declaration without
 * importing the generated check registry that `data-quality.ts` re-exports.
 */
export const dataQualityFacetName = z.enum([
  "identity",
  "paperwork",
  "ledger",
  "settlement",
  "provenance",
  "integrity",
  "content",
  "linkage",
]);
export type DataQualityFacetName = z.infer<typeof dataQualityFacetName>;

export const dataQualityCheckKind = z.enum(["missing", "defect"]);
export type DataQualityCheckKind = z.infer<typeof dataQualityCheckKind>;

/** Assessed check tier (ADR 0039). Defects carry weight 0 outside tiers. */
export const dataQualityCheckTier = z.enum(["essential", "core", "polish"]);
export type DataQualityCheckTier = z.infer<typeof dataQualityCheckTier>;

export const dataQualityTierWeight = {
  essential: 3,
  core: 2,
  polish: 1,
} as const satisfies Record<DataQualityCheckTier, number>;
