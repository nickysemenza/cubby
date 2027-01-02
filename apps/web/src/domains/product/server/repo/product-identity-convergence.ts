import {
  comparableModel,
  type ProductIdentityProofTier,
  type ProductIdentityProvenBasis,
} from "@cubby/schemas/external-id";
import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { imageSourceEvidence } from "@cubby/schemas/image-capture-fields";
import type { ProductVariantComparison } from "@cubby/schemas/product-variant-comparison";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";

import {
  compareNetQuantities,
  compareVariantQualifiers,
  extractNetQuantities,
  extractVariantQualifiers,
  isNetQuantityText,
  type NetQuantities,
} from "~/domains/product/server/policy/product-identity-variant-guards";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId, product, vendor } from "~/server/db/schema";
import { liveAliasSqlText } from "~/server/lib/live-row";

import {
  PRODUCT_NON_IDENTITY_QUALIFIERS,
  productIdentityWords,
} from "./product-identity-overlap";
import {
  compareNormalizedColor,
  compareNormalizedSize,
  evaluateProvenIdentityMatch,
  extractColorFromText,
  groupVerifiedIdentifiers,
  extractSizeFromText,
  normalizeColorValue,
  normalizeSizeSystem,
  normalizeSizeValue,
  stripBrandFromText,
  verifiedIdentifierBucketKeys,
  type ProvenIdentityFields,
  type VariantRelation,
  type VerifiedProductIdentifiers,
} from "./proven-identity";

/** High-confidence visual ANN similarity threshold for inferred review when brand/category align. */
export const CONVERGENCE_VISUAL_INFERRED_THRESHOLD = 0.88;
/** Visual similarity threshold for inferred review when brandId, categoryId, and color all corroborate. */
const CONVERGENCE_VISUAL_CORROBORATED_INFERRED_THRESHOLD = 0.82;
/** Visual ANN similarity threshold for surfacing a candidate in the review queue. */
export const CONVERGENCE_VISUAL_REVIEW_THRESHOLD = 0.72;
/** Minimum distinctive-token Jaccard similarity for inferred review within a brand. */
const CONVERGENCE_TITLE_INFERRED_JACCARD = 0.75;
/** Minimum distinctive-token Jaccard similarity for review-queue surfacing within a brand. */
const CONVERGENCE_TITLE_REVIEW_JACCARD = 0.4;

export const CONVERGENCE_AUTO_MATCH_REASON =
  "Proven match: shared GTIN, exact variant identifier, or the same brand, model, color and size";
export const CONVERGENCE_INFERRED_MATCH_REASON =
  "Strong but unproven match (title, visual, or partial variant); review before binding";
export const CONVERGENCE_REVIEW_MATCH_REASON =
  "Review plausible same-brand/category catalog match before creating a duplicate Product";

export type ConvergenceTier =
  | "auto_merge"
  | "review_queue"
  | "distinct_variant"
  | "none";

export type ProductIdentityInput = {
  id?: string | null;
  shortcode?: string | null;
  name: string;
  aliases?: readonly string[];
  /** Explicit Product brand UUID (a mismatch with another explicit brandId is a brandConflict). */
  brandId?: string | null;
  brandName?: string | null;
  /** Purchase seller Vendor UUID hint (matches brandId for direct-to-consumer orders without creating false conflicts for multi-brand retailers). */
  sellerVendorId?: string | null;
  sellerVendorName?: string | null;
  categoryId?: string | null;
  model?: string | null;
  size?: string | null;
  sizeSystem?: string | null;
  color?: string | null;
  fit?: string | null;
  materialComposition?: string | null;
  /** Stated on a stored Product; see {@link evaluateProvenIdentityMatch}. */
  attributes?: Readonly<Record<string, string>> | null;
  ratingProfile?: ProvenIdentityFields["ratingProfile"];
  /** Supplementary text (e.g. OCR label text) used only as fallback when structured fields are absent. */
  evidenceTexts?: readonly string[];
  /** Canonical external identifier tokens (ranking signal only; never proof). */
  externalIds?: readonly string[];
  /** Verified identifiers typed by kind; the only identifiers that can prove a match. */
  verifiedIdentifiers?: VerifiedProductIdentifiers;
};

type NormalizedProductIdentity = {
  brandId: string | null;
  brandName: string | null;
  brandTokens: Set<string>;
  sellerVendorId: string | null;
  sellerVendorName: string | null;
  categoryId: string | null;
  normalizedNames: Set<string>;
  titleTokens: Set<string>;
  distinctiveTokens: Set<string>;
  modelTokens: Set<string>;
  explicitModel: string | null;
  color: string | null;
  colorTokens: Set<string>;
  size: string | null;
  sizeSystem: string | null;
  /** Structured fit, size system, or a non-quantity size mark the Product as apparel-like. */
  hasApparelSignals: boolean;
  netQuantities: NetQuantities;
  variantQualifiers: Set<string>;
  externalIds: Set<string>;
};

export type ProductConvergenceEvaluation = {
  tier: ConvergenceTier;
  /** `proven` iff `tier === "auto_merge"`; fuzzy/visual/partial-variant strength is `inferred`. */
  proofTier: ProductIdentityProofTier;
  /** Non-null only when `proofTier === "proven"`. */
  provenBasis: ProductIdentityProvenBasis | null;
  /** The identifier (or `model / color / size`) that proved the match. */
  provenIdentifier: string | null;
  score: number;
  exactIdentifierMatch: boolean;
  exactNameMatch: boolean;
  brandMatch: boolean;
  brandMentionMatch: boolean;
  brandConflict: boolean;
  categoryMatch: boolean;
  categoryCompatible: boolean;
  categoryConflict: boolean;
  exactModelMatch: boolean;
  sharedTitleTokens: string[];
  sharedDistinctiveTokens: string[];
  distinctiveJaccard: number;
  distinctiveOverlapMin: number;
  colorRelation: VariantRelation;
  sizeRelation: VariantRelation;
  /** Declared net weight / volume / pack count from titles and structured size. */
  quantityRelation: VariantRelation;
  /** Flavor / scent / formulation qualifiers; always `unknown` for apparel-like pairs. */
  flavorRelation: VariantRelation;
  hasVariantConflict: boolean;
  visualSimilarity: number | null;
  reasons: string[];
};

function normalizeFullName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractModelCodeTokens(value: string): Set<string> {
  const tokens = new Set<string>();
  for (const part of value.split(/[^\p{L}\p{N}-]+/gu)) {
    if (!part) continue;
    const collapsed = part.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (
      collapsed.length >= 3 &&
      /\d/.test(collapsed) &&
      /[a-z]/.test(collapsed) &&
      // `12oz` / `24pk` are package quantities, not style or model codes.
      !isNetQuantityText(part)
    ) {
      tokens.add(collapsed);
    }
  }
  return tokens;
}

function normalizeExternalId(value: string): string {
  return value.trim().toLowerCase();
}

/** Extract a normalized, order-independent ProductIdentity profile from either a photo group, purchase line, or catalog Product. */
function normalizeProductIdentity(
  input: ProductIdentityInput,
): NormalizedProductIdentity {
  const brandName = input.brandName?.trim() || null;
  const sellerVendorName = input.sellerVendorName?.trim() || null;
  const effectiveBrandForText = brandName ?? sellerVendorName;
  const brandTokens = brandName
    ? productIdentityWords(brandName)
    : new Set<string>();

  const names = [input.name, ...(input.aliases ?? [])]
    .map((entry) => entry.trim())
    .filter(Boolean);
  const normalizedNames = new Set(names.map(normalizeFullName).filter(Boolean));
  const combinedTitleText = [input.name, ...(input.aliases ?? []), input.model]
    .filter(Boolean)
    .join(" ");
  const titleTokens = productIdentityWords(combinedTitleText);

  const explicitModel = comparableModel(input.model);
  const modelTokens = extractModelCodeTokens(combinedTitleText);
  if (explicitModel) modelTokens.add(explicitModel);

  // Structured color takes precedence; fall back to title/aliases, then explicit OCR color labels.
  let colorResult = normalizeColorValue(input.color);
  if (!colorResult.color) {
    colorResult = extractColorFromText(
      [input.name, ...(input.aliases ?? [])].join(" "),
      effectiveBrandForText,
    );
  }
  if (!colorResult.color && input.evidenceTexts?.length) {
    for (const evidence of input.evidenceTexts) {
      const labeled = evidence.match(
        /\b(?:color|colour|colorway)\s*[:#-]?\s*([a-z]+(?:\s*[/&-]\s*[a-z]+)?)/i,
      );
      if (labeled?.[1]) {
        const parsed = normalizeColorValue(labeled[1]);
        if (parsed.color) {
          colorResult = parsed;
          break;
        }
      }
    }
  }

  // Structured size takes precedence; fall back to title/aliases, then explicit OCR size labels.
  let sizeResult = normalizeSizeValue(input.size, input.sizeSystem);
  const hasStructuredSize = sizeResult.size !== null;
  if (!sizeResult.size) {
    sizeResult = extractSizeFromText(
      [input.name, ...(input.aliases ?? [])].join(" "),
    );
  }
  if (!sizeResult.size && input.evidenceTexts?.length) {
    for (const evidence of input.evidenceTexts) {
      const parsed = extractSizeFromText(evidence);
      if (parsed.size) {
        sizeResult = parsed;
        break;
      }
    }
  }

  const fit = input.fit?.trim().toLowerCase() || null;
  const structuredSizeIsQuantity = isNetQuantityText(input.size);
  const hasApparelSignals =
    fit !== null ||
    normalizeSizeSystem(input.sizeSystem) !== null ||
    (hasStructuredSize && !structuredSizeIsQuantity);
  const netQuantities = extractNetQuantities([
    ...names,
    structuredSizeIsQuantity ? input.size : null,
  ]);
  const variantQualifiers = extractVariantQualifiers(
    names.map((name) =>
      stripBrandFromText(stripBrandFromText(name, brandName), sellerVendorName),
    ),
  );
  const variantExclusionTokens = new Set<string>([
    ...colorResult.tokens,
    ...(sizeResult.size ? productIdentityWords(sizeResult.size) : []),
    ...(fit ? productIdentityWords(fit) : []),
  ]);

  const distinctiveTokens = new Set(
    [...titleTokens].filter(
      (word) =>
        !brandTokens.has(word) &&
        !PRODUCT_NON_IDENTITY_QUALIFIERS.has(word) &&
        !variantExclusionTokens.has(word),
    ),
  );

  const externalIds = new Set(
    (input.externalIds ?? [])
      .map(normalizeExternalId)
      .filter((entry) => entry.length > 0),
  );

  return {
    brandId: input.brandId ?? null,
    brandName,
    brandTokens,
    sellerVendorId: input.sellerVendorId ?? null,
    sellerVendorName,
    categoryId: input.categoryId ?? null,
    normalizedNames,
    titleTokens,
    distinctiveTokens,
    modelTokens,
    explicitModel,
    color: colorResult.color,
    colorTokens: colorResult.tokens,
    size: sizeResult.size,
    sizeSystem: sizeResult.sizeSystem,
    hasApparelSignals,
    netQuantities,
    variantQualifiers,
    externalIds,
  };
}

function brandMentionedInProfile(
  brandName: string | null,
  profile: NormalizedProductIdentity,
): boolean {
  if (!brandName) return false;
  const normalizedBrand = normalizeFullName(brandName);
  if (normalizedBrand.length < 3) return false;
  if (
    profile.brandName &&
    normalizeFullName(profile.brandName) === normalizedBrand
  ) {
    return true;
  }
  const tokens = normalizedBrand.split(" ").filter((word) => word.length >= 2);
  if (tokens.length === 0) return false;
  const paddedNames = [...profile.normalizedNames].map((n) => ` ${n} `);
  return paddedNames.some((padded) => padded.includes(` ${normalizedBrand} `));
}

function profileContainsModel(
  explicitModel: string | null,
  other: NormalizedProductIdentity,
): boolean {
  if (!explicitModel) return false;
  if (other.modelTokens.has(explicitModel)) return true;
  for (const name of other.normalizedNames) {
    const tokens = name.split(" ");
    for (let i = 0; i < tokens.length; i++) {
      const current = tokens[i] ?? "";
      const next = tokens[i + 1] ?? "";
      if (current === explicitModel || current + next === explicitModel) {
        return true;
      }
    }
  }
  return false;
}

function computeEffectiveDistinctive(
  profile: NormalizedProductIdentity,
  sharedBrandTokens: ReadonlySet<string>,
  sharedVariantTokens: ReadonlySet<string>,
): Set<string> {
  return new Set(
    [...profile.distinctiveTokens].filter(
      (token) =>
        !sharedBrandTokens.has(token) && !sharedVariantTokens.has(token),
    ),
  );
}

function evaluateBrandRelation(
  a: NormalizedProductIdentity,
  b: NormalizedProductIdentity,
) {
  const brandConflict =
    a.brandId !== null && b.brandId !== null && a.brandId !== b.brandId;
  const brandMatch =
    !brandConflict &&
    ((a.brandId !== null && b.brandId !== null && a.brandId === b.brandId) ||
      (a.sellerVendorId !== null &&
        b.brandId !== null &&
        a.sellerVendorId === b.brandId) ||
      (b.sellerVendorId !== null &&
        a.brandId !== null &&
        b.sellerVendorId === a.brandId));
  const brandMentionMatch =
    !brandConflict &&
    !brandMatch &&
    (brandMentionedInProfile(a.brandName, b) ||
      brandMentionedInProfile(b.brandName, a) ||
      brandMentionedInProfile(a.sellerVendorName, b) ||
      brandMentionedInProfile(b.sellerVendorName, a));
  return {
    brandConflict,
    brandMatch,
    brandMentionMatch,
    hasBrandAlignment: brandMatch || brandMentionMatch,
  };
}

function evaluateVariantRelation(
  a: NormalizedProductIdentity,
  b: NormalizedProductIdentity,
  external: ProductVariantComparison | null | undefined,
  verifiedBarcodeMatch: boolean,
) {
  const deterministicColor = compareNormalizedColor(
    { color: a.color, tokens: a.colorTokens },
    { color: b.color, tokens: b.colorTokens },
  );
  const deterministicSize = compareNormalizedSize(
    { size: a.size, sizeSystem: a.sizeSystem },
    { size: b.size, sizeSystem: b.sizeSystem },
  );
  const colorRelation: VariantRelation =
    deterministicColor !== "unknown"
      ? deterministicColor
      : (external?.color.relation ?? "unknown");
  const sizeRelation: VariantRelation =
    deterministicSize !== "unknown"
      ? deterministicSize
      : (external?.size.relation ?? "unknown");
  const quantityRelation = compareNetQuantities(
    a.netQuantities,
    b.netQuantities,
  );
  // Flavor vocabulary overlaps apparel colorways (`lavender`, `mint`), so the
  // qualifier guard only speaks for consumable-like pairs.
  const flavorRelation: VariantRelation =
    a.hasApparelSignals || b.hasApparelSignals
      ? "unknown"
      : compareVariantQualifiers(a.variantQualifiers, b.variantQualifiers);
  // Verified GTIN/ASIN proof already checked stated variants. Inferred title
  // details and an advisory comparison cannot override that check.
  return {
    colorRelation,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict:
      !verifiedBarcodeMatch &&
      (colorRelation === "different" ||
        sizeRelation === "different" ||
        quantityRelation === "different" ||
        flavorRelation === "different"),
  };
}

type ConvergenceSignals = {
  exactIdentifierMatch: boolean;
  exactNameMatch: boolean;
  brandMatch: boolean;
  brandMentionMatch: boolean;
  brandConflict: boolean;
  hasBrandAlignment: boolean;
  categoryMatch: boolean;
  categoryCompatible: boolean;
  categoryConflict: boolean;
  exactModelMatch: boolean;
  sharedDistinctiveCount: number;
  distinctiveJaccard: number;
  colorRelation: VariantRelation;
  sizeRelation: VariantRelation;
  quantityRelation: VariantRelation;
  flavorRelation: VariantRelation;
  hasVariantConflict: boolean;
  visualSimilarity: number | null;
  /** Deterministic proof basis after every conflict guard. */
  provenBasis: ProductIdentityProvenBasis | null;
  highVisualMatch: boolean;
  corroboratedVisualMatch: boolean;
  reviewVisualMatch: boolean;
};

function scoreConvergenceSignals(signals: ConvergenceSignals): number {
  const brandPoints = signals.brandMatch
    ? 55
    : signals.brandMentionMatch
      ? 35
      : signals.brandConflict
        ? -120
        : 0;
  const categoryPoints = signals.categoryMatch
    ? 25
    : signals.categoryConflict
      ? -60
      : 0;
  const variantPoints =
    (signals.colorRelation === "same" ? 20 : 0) +
    (signals.sizeRelation === "same" ? 20 : 0) -
    (signals.colorRelation === "different" ? 140 : 0) -
    (signals.sizeRelation === "different" ? 140 : 0) -
    (signals.quantityRelation === "different" ? 140 : 0) -
    (signals.flavorRelation === "different" ? 140 : 0);
  const visualPoints =
    signals.visualSimilarity !== null && signals.visualSimilarity > 0
      ? signals.visualSimilarity * 65
      : 0;
  return Math.round(
    (signals.exactIdentifierMatch ? 220 : 0) +
      (signals.exactNameMatch ? 95 : 0) +
      brandPoints +
      categoryPoints +
      (signals.exactModelMatch ? 50 : 0) +
      signals.sharedDistinctiveCount * 24 +
      signals.distinctiveJaccard * 60 +
      variantPoints +
      visualPoints,
  );
}

function classifyConvergenceTier(signals: ConvergenceSignals): {
  tier: ConvergenceTier;
  proofTier: ProductIdentityProofTier;
} {
  if (signals.hasVariantConflict) {
    return { tier: "distinct_variant", proofTier: "none" };
  }
  if (signals.brandConflict) return { tier: "none", proofTier: "none" };

  // Only deterministic proof binds or merges without a member.
  if (signals.provenBasis !== null && signals.categoryCompatible) {
    return { tier: "auto_merge", proofTier: "proven" };
  }

  const strongTitleMatch =
    signals.sharedDistinctiveCount >= 2 &&
    signals.distinctiveJaccard >= CONVERGENCE_TITLE_INFERRED_JACCARD;
  const strongModelMatch =
    signals.exactModelMatch &&
    (signals.distinctiveJaccard >= CONVERGENCE_TITLE_INFERRED_JACCARD ||
      signals.colorRelation === "same" ||
      signals.sizeRelation === "same");

  // Strong but unproven: ranks first, but a member reviews it before binding.
  if (
    signals.categoryCompatible &&
    (signals.exactIdentifierMatch ||
      (signals.hasBrandAlignment &&
        (signals.exactNameMatch ||
          strongTitleMatch ||
          strongModelMatch ||
          signals.highVisualMatch ||
          signals.corroboratedVisualMatch)))
  ) {
    return { tier: "review_queue", proofTier: "inferred" };
  }

  const brandReviewMatch =
    signals.hasBrandAlignment &&
    signals.categoryCompatible &&
    (signals.exactModelMatch ||
      (signals.sharedDistinctiveCount >= 1 &&
        signals.distinctiveJaccard >= CONVERGENCE_TITLE_REVIEW_JACCARD) ||
      signals.sharedDistinctiveCount >= 2 ||
      (signals.categoryMatch && signals.sharedDistinctiveCount >= 1));
  const crossBrandReviewMatch =
    signals.categoryCompatible &&
    ((signals.sharedDistinctiveCount >= 2 &&
      signals.distinctiveJaccard >= 0.5) ||
      signals.reviewVisualMatch);

  if (signals.exactNameMatch || brandReviewMatch || crossBrandReviewMatch) {
    return { tier: "review_queue", proofTier: "candidate" };
  }
  return { tier: "none", proofTier: "none" };
}

function buildConvergenceReasons(
  signals: ConvergenceSignals,
  a: NormalizedProductIdentity,
  b: NormalizedProductIdentity,
): string[] {
  const reasons: string[] = [];
  if (signals.provenBasis === "gtin") reasons.push("proven: shared GTIN");
  else if (signals.provenBasis === "exact_variant_id")
    reasons.push("proven: shared exact variant identifier");
  else if (signals.provenBasis === "brand_model_color_size")
    reasons.push("proven: same brand, model, color and size");
  if (signals.exactIdentifierMatch)
    reasons.push("exact external identifier match");
  if (signals.exactNameMatch) reasons.push("exact normalized name/alias match");
  if (signals.brandMatch) reasons.push("matching brandId");
  else if (signals.brandMentionMatch) reasons.push("brand name matches title");
  if (signals.categoryMatch) reasons.push("matching categoryId");
  else if (signals.categoryConflict) reasons.push("conflicting categoryId");
  if (signals.exactModelMatch) reasons.push("matching model/style token");
  if (signals.sharedDistinctiveCount > 0) {
    reasons.push(
      `shared title tokens (${signals.sharedDistinctiveCount}, jaccard ${Math.round(signals.distinctiveJaccard * 100)}%)`,
    );
  }
  if (signals.colorRelation === "same") reasons.push("matching color");
  if (signals.sizeRelation === "same") reasons.push("matching size");
  if (signals.colorRelation === "different")
    reasons.push(`color conflict (${a.color ?? "?"} vs ${b.color ?? "?"})`);
  if (signals.sizeRelation === "different")
    reasons.push(`size conflict (${a.size ?? "?"} vs ${b.size ?? "?"})`);
  if (signals.quantityRelation === "different")
    reasons.push("net quantity / pack size conflict");
  if (signals.flavorRelation === "different") {
    reasons.push(
      `flavor/variant conflict (${[...a.variantQualifiers].sort().join(", ")} vs ${[...b.variantQualifiers].sort().join(", ")})`,
    );
  }
  if (signals.visualSimilarity !== null && signals.reviewVisualMatch) {
    reasons.push(
      `visual similarity ${Math.round(signals.visualSimilarity * 100)}%`,
    );
  }
  return reasons;
}

type ProductConvergenceOptions = {
  /** A shared identifier token found by the caller: ranking signal, never proof. */
  exactIdentifierMatch?: boolean;
  exactNameMatch?: boolean;
  visualSimilarity?: number | null;
  externalVariantComparison?: ProductVariantComparison | null;
  /**
   * Proof the caller already established (e.g. `findProvenProducts`). Every
   * convergence conflict guard still applies; omit to let the inputs prove it.
   */
  provenBasis?: ProductIdentityProvenBasis | null;
  provenIdentifier?: string | null;
};

const provenFieldsOf = (input: ProductIdentityInput) => ({
  name: input.name,
  aliases: input.aliases,
  brandId: input.brandId,
  brandName: input.brandName,
  categoryId: input.categoryId,
  model: input.model,
  color: input.color,
  size: input.size,
  sizeSystem: input.sizeSystem,
  fit: input.fit,
  attributes: input.attributes,
  ratingProfile: input.ratingProfile,
  ...input.verifiedIdentifiers,
});

/**
 * Symmetrically evaluate convergence between any two Product identities
 * (photo group <-> catalog Product, purchase line <-> catalog Product,
 * or existing photo-first Product <-> purchase-second Product).
 */
export function evaluateProductIdentityConvergence(
  firstInput: ProductIdentityInput,
  secondInput: ProductIdentityInput,
  options: ProductConvergenceOptions = {},
): ProductConvergenceEvaluation {
  return evaluateNormalizedProductIdentityConvergence(
    firstInput,
    secondInput,
    normalizeProductIdentity(firstInput),
    normalizeProductIdentity(secondInput),
    options,
  );
}

function evaluateNormalizedProductIdentityConvergence(
  firstInput: ProductIdentityInput,
  secondInput: ProductIdentityInput,
  a: NormalizedProductIdentity,
  b: NormalizedProductIdentity,
  options: ProductConvergenceOptions = {},
): ProductConvergenceEvaluation {
  const proven = evaluateProvenIdentityMatch(
    provenFieldsOf(firstInput),
    provenFieldsOf(secondInput),
  );
  const candidateBasis =
    options.provenBasis ?? (proven.proven ? proven.basis : null);
  const provenIdentifier =
    options.provenBasis != null
      ? (options.provenIdentifier ?? null)
      : proven.matchedIdentifier;
  const exactIdentifierMatch =
    Boolean(options.exactIdentifierMatch) ||
    candidateBasis === "gtin" ||
    candidateBasis === "exact_variant_id" ||
    [...a.externalIds].some((id) => b.externalIds.has(id));
  const exactNameMatch =
    Boolean(options.exactNameMatch) ||
    [...a.normalizedNames].some((name) => b.normalizedNames.has(name));

  const { brandConflict, brandMatch, brandMentionMatch, hasBrandAlignment } =
    evaluateBrandRelation(a, b);
  const categoryMatch =
    a.categoryId !== null &&
    b.categoryId !== null &&
    a.categoryId === b.categoryId;
  const categoryConflict =
    a.categoryId !== null &&
    b.categoryId !== null &&
    a.categoryId !== b.categoryId;
  const categoryCompatible = !categoryConflict;

  const {
    colorRelation,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict,
  } = evaluateVariantRelation(
    a,
    b,
    options.externalVariantComparison,
    proven.proven &&
      (proven.basis === "gtin" ||
        proven.matchedIdentifier?.startsWith("asin:") === true),
  );
  // An injected basis skips `evaluateProvenIdentityMatch`'s own guards, so
  // only its verdict on these inputs (not an absent proof) may veto.
  const provenConflict =
    options.provenBasis != null ? proven.variantConflict : false;
  const provenBasis =
    candidateBasis !== null &&
    !provenConflict &&
    !hasVariantConflict &&
    !brandConflict &&
    !categoryConflict
      ? candidateBasis
      : null;

  const sharedBrandTokens = brandConflict
    ? new Set<string>()
    : new Set([...a.brandTokens, ...b.brandTokens]);
  const sharedVariantTokens = new Set<string>([
    ...a.colorTokens,
    ...b.colorTokens,
  ]);
  const aDistinctive = computeEffectiveDistinctive(
    a,
    sharedBrandTokens,
    sharedVariantTokens,
  );
  const bDistinctive = computeEffectiveDistinctive(
    b,
    sharedBrandTokens,
    sharedVariantTokens,
  );
  const sharedTitleTokens = [...a.titleTokens]
    .filter((token) => b.titleTokens.has(token))
    .sort();
  const sharedDistinctiveTokens = [...aDistinctive]
    .filter((token) => bDistinctive.has(token))
    .sort();
  const distinctiveUnionSize = new Set([...aDistinctive, ...bDistinctive]).size;
  const distinctiveMinSize = Math.min(aDistinctive.size, bDistinctive.size);
  const distinctiveJaccard =
    distinctiveUnionSize > 0
      ? sharedDistinctiveTokens.length / distinctiveUnionSize
      : 0;
  const distinctiveOverlapMin =
    distinctiveMinSize > 0
      ? sharedDistinctiveTokens.length / distinctiveMinSize
      : 0;

  const exactModelMatch =
    profileContainsModel(a.explicitModel, b) ||
    profileContainsModel(b.explicitModel, a) ||
    [...a.modelTokens].some((token) => b.modelTokens.has(token));

  const visualSimilarity =
    options.visualSimilarity !== undefined &&
    options.visualSimilarity !== null &&
    Number.isFinite(options.visualSimilarity)
      ? options.visualSimilarity
      : null;

  const hasSharedColorToken = [...a.colorTokens].some((token) =>
    b.colorTokens.has(token),
  );

  const signals: ConvergenceSignals = {
    exactIdentifierMatch,
    exactNameMatch,
    brandMatch,
    brandMentionMatch,
    brandConflict,
    hasBrandAlignment,
    categoryMatch,
    categoryCompatible,
    categoryConflict,
    exactModelMatch,
    sharedDistinctiveCount: sharedDistinctiveTokens.length,
    distinctiveJaccard,
    colorRelation,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict,
    visualSimilarity,
    provenBasis,
    highVisualMatch:
      visualSimilarity !== null &&
      visualSimilarity >= CONVERGENCE_VISUAL_INFERRED_THRESHOLD,
    corroboratedVisualMatch:
      brandMatch &&
      categoryMatch &&
      (colorRelation === "same" || hasSharedColorToken) &&
      visualSimilarity !== null &&
      visualSimilarity >= CONVERGENCE_VISUAL_CORROBORATED_INFERRED_THRESHOLD,
    reviewVisualMatch:
      visualSimilarity !== null &&
      visualSimilarity >= CONVERGENCE_VISUAL_REVIEW_THRESHOLD,
  };

  const { tier, proofTier } = classifyConvergenceTier(signals);
  return {
    tier,
    proofTier,
    provenBasis: proofTier === "proven" ? provenBasis : null,
    provenIdentifier: proofTier === "proven" ? provenIdentifier : null,
    score: scoreConvergenceSignals(signals),
    exactIdentifierMatch,
    exactNameMatch,
    brandMatch,
    brandMentionMatch,
    brandConflict,
    categoryMatch,
    categoryCompatible,
    categoryConflict,
    exactModelMatch,
    sharedTitleTokens,
    sharedDistinctiveTokens,
    distinctiveJaccard,
    distinctiveOverlapMin,
    colorRelation,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict,
    visualSimilarity,
    reasons: buildConvergenceReasons(signals, a, b),
  };
}

type EvaluatedConvergenceCandidate<T extends ProductIdentityInput> = {
  candidate: T;
  evaluation: ProductConvergenceEvaluation;
};

type ConvergenceCandidateDecision<T extends ProductIdentityInput> =
  | {
      decision: "auto_bind";
      target: EvaluatedConvergenceCandidate<T>;
      candidates: EvaluatedConvergenceCandidate<T>[];
    }
  | {
      decision: "review_queue";
      target: null;
      candidates: EvaluatedConvergenceCandidate<T>[];
      reason: string;
    }
  | {
      decision: "new";
      target: null;
      candidates: EvaluatedConvergenceCandidate<T>[];
    };

/**
 * Resolve an incoming Product (from photo import or purchase import) against
 * a set of catalog candidates symmetrically:
 * - auto_bind: exactly one proven `auto_merge` winner
 * - review_queue: any inferred or plausible candidate, or several proven ones (never silently mint `new`)
 * - new: no plausible non-conflicting candidates exist
 */
export function decideProductConvergence<T extends ProductIdentityInput>(
  incoming: ProductIdentityInput,
  candidates: readonly ({ candidate: T } & ProductConvergenceOptions)[],
): ConvergenceCandidateDecision<T> {
  const evaluated = candidates
    .map(({ candidate, ...options }) => ({
      candidate,
      evaluation: evaluateProductIdentityConvergence(
        incoming,
        candidate,
        options,
      ),
    }))
    .filter(({ evaluation }) => evaluation.tier !== "none")
    .sort(
      (left, right) =>
        right.evaluation.score - left.evaluation.score ||
        (left.candidate.shortcode ?? left.candidate.id ?? "").localeCompare(
          right.candidate.shortcode ?? right.candidate.id ?? "",
        ),
    );

  const autoCandidates = evaluated.filter(
    ({ evaluation }) => evaluation.tier === "auto_merge",
  );
  const reviewCandidates = evaluated.filter(
    ({ evaluation }) => evaluation.tier === "review_queue",
  );

  // Proof is deterministic, so an unproven rival's score cannot outrank it.
  const [winner] = autoCandidates;
  if (autoCandidates.length === 1 && winner) {
    return {
      decision: "auto_bind",
      target: winner,
      candidates: evaluated,
    };
  }

  if (autoCandidates.length > 1) {
    return {
      decision: "review_queue",
      target: null,
      candidates: evaluated,
      reason:
        "Multiple catalog Products are proven matches; review before binding.",
    };
  }

  if (reviewCandidates.length > 0) {
    return {
      decision: "review_queue",
      target: null,
      candidates: evaluated,
      reason: reviewCandidates.some(
        ({ evaluation }) => evaluation.proofTier === "inferred",
      )
        ? CONVERGENCE_INFERRED_MATCH_REASON
        : CONVERGENCE_REVIEW_MATCH_REASON,
    };
  }

  return {
    decision: "new",
    target: null,
    candidates: evaluated,
  };
}

export type CatalogConvergenceProduct = ProductIdentityInput & {
  id: ProductId;
  shortcode: string;
  hasOwnPhoto: boolean;
  hasPhotoImport: boolean;
  hasPurchase: boolean;
};

type DuplicatePairProductSummary = {
  id: ProductId;
  shortcode: string;
  name: string;
  brandId: string | null;
  brandName: string | null;
  categoryId: string | null;
  model: string | null;
  size: string | null;
  sizeSystem: string | null;
  color: string | null;
  fit: string | null;
  hasOwnPhoto: boolean;
  hasPhotoImport: boolean;
  hasPurchase: boolean;
};

type ProductDuplicatePair = {
  tier: "auto_merge" | "review_queue";
  score: number;
  reasons: string[];
  photoProduct: DuplicatePairProductSummary;
  purchaseProduct: DuplicatePairProductSummary;
  evaluation: ProductConvergenceEvaluation;
};

export type CatalogDuplicateWindow = {
  leftAfter: ProductId | null;
  rightAfter: ProductId | null;
};

export type VisualDuplicateCursor = {
  photoProductId: ProductId;
  purchaseProductId: ProductId;
};

type FindPhotoPurchaseDuplicatePairsOptions = {
  brandId?: string;
  categoryId?: string;
  /** Optional precomputed visual similarities keyed by sorted `${idA}:${idB}`. */
  visualSimilarities?: ReadonlyMap<string, number>;
  /** Maximum catalog Products to load from the database. */
  limit?: number;
  /** Two catalog windows to compare. Null means only the visual pairs remain. */
  catalogWindow?: CatalogDuplicateWindow | null;
  includePair?: (left: string, right: string) => boolean;
};

export type FindPhotoPurchaseDuplicatePairsResult = {
  autoMerge: ProductDuplicatePair[];
  reviewQueue: ProductDuplicatePair[];
  scannedProductCount: number;
  nextCatalogWindow?: CatalogDuplicateWindow | null;
};

const MAX_TOKEN_BUCKET_SIZE = 100;

function toPairSummary(
  item: CatalogConvergenceProduct,
): DuplicatePairProductSummary {
  return {
    id: item.id,
    shortcode: item.shortcode,
    name: item.name,
    brandId: item.brandId ?? null,
    brandName: item.brandName ?? null,
    categoryId: item.categoryId ?? null,
    model: item.model ?? null,
    size: item.size ?? null,
    sizeSystem: item.sizeSystem ?? null,
    color: item.color ?? null,
    fit: item.fit ?? null,
    hasOwnPhoto: item.hasOwnPhoto,
    hasPhotoImport: item.hasPhotoImport,
    hasPurchase: item.hasPurchase,
  };
}

function pairLookupKey(idA: string, idB: string): string {
  return idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
}

function orientPhotoPurchasePair<T extends CatalogConvergenceProduct>(
  first: { item: T; profile: NormalizedProductIdentity },
  second: { item: T; profile: NormalizedProductIdentity },
): {
  photo: { item: T; profile: NormalizedProductIdentity };
  purchase: { item: T; profile: NormalizedProductIdentity };
} | null {
  const firstPhoto = first.item.hasOwnPhoto || first.item.hasPhotoImport;
  const secondPhoto = second.item.hasOwnPhoto || second.item.hasPhotoImport;
  const firstPhotoOnly = firstPhoto && !first.item.hasPurchase;
  const secondPhotoOnly = secondPhoto && !second.item.hasPurchase;
  const firstPurchaseOnly = first.item.hasPurchase && !firstPhoto;
  const secondPurchaseOnly = second.item.hasPurchase && !secondPhoto;

  if (firstPhotoOnly && second.item.hasPurchase) {
    return { photo: first, purchase: second };
  }
  if (secondPhotoOnly && first.item.hasPurchase) {
    return { photo: second, purchase: first };
  }
  if (firstPhoto && secondPurchaseOnly) {
    return { photo: first, purchase: second };
  }
  if (secondPhoto && firstPurchaseOnly) {
    return { photo: second, purchase: first };
  }
  return null;
}

/**
 * Pure catalog duplicate pair detector used by `findPhotoPurchaseDuplicatePairs`.
 * Buckets candidates by brandId, normalized brandName, externalIds, model, and
 * selective distinctive tokens to stay fast on large catalogs while finding
 * cross-provenance splits (including purchase products with null brandId).
 */
export function findDuplicatePairsFromCatalog(
  products: readonly CatalogConvergenceProduct[],
  options: Omit<FindPhotoPurchaseDuplicatePairsOptions, "limit"> = {},
): FindPhotoPurchaseDuplicatePairsResult {
  const filtered = products.filter(
    (item) =>
      (!options.brandId || item.brandId === options.brandId) &&
      (!options.categoryId || item.categoryId === options.categoryId),
  );

  const normalized = filtered.map((item) => ({
    item,
    profile: normalizeProductIdentity(item),
  }));

  const buckets = new Map<string, number[]>();
  const tokenBuckets = new Map<string, number[]>();
  const addBucket = (map: Map<string, number[]>, key: string, idx: number) => {
    const list = map.get(key);
    if (list) list.push(idx);
    else map.set(key, [idx]);
  };

  normalized.forEach(({ item, profile }, idx) => {
    if (item.brandId) addBucket(buckets, `brand:${item.brandId}`, idx);
    if (profile.brandName) {
      addBucket(
        buckets,
        `brandName:${normalizeFullName(profile.brandName)}`,
        idx,
      );
    }
    if (profile.explicitModel) {
      addBucket(buckets, `model:${profile.explicitModel}`, idx);
    }
    for (const key of verifiedIdentifierBucketKeys(item.verifiedIdentifiers)) {
      addBucket(buckets, key, idx);
    }
    for (const externalId of profile.externalIds) {
      addBucket(buckets, `ext:${externalId}`, idx);
    }
    for (const token of profile.distinctiveTokens) {
      addBucket(tokenBuckets, `tok:${token}`, idx);
    }
  });

  const seenPairs = new Set<string>();
  const rawPairs: ProductDuplicatePair[] = [];

  const considerBucket = (indices: readonly number[]) => {
    for (let i = 0; i < indices.length; i++) {
      for (let j = i + 1; j < indices.length; j++) {
        const left = normalized[indices[i]!]!;
        const right = normalized[indices[j]!]!;
        if (
          options.includePair &&
          !options.includePair(left.item.id, right.item.id)
        )
          continue;
        const key = pairLookupKey(left.item.id, right.item.id);
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);

        const oriented = orientPhotoPurchasePair(left, right);
        if (!oriented) continue;

        const visualSimilarity =
          options.visualSimilarities?.get(key) ?? undefined;
        const evaluation = evaluateNormalizedProductIdentityConvergence(
          oriented.photo.item,
          oriented.purchase.item,
          oriented.photo.profile,
          oriented.purchase.profile,
          { visualSimilarity },
        );
        if (
          evaluation.tier !== "auto_merge" &&
          evaluation.tier !== "review_queue"
        ) {
          continue;
        }
        rawPairs.push({
          tier: evaluation.tier,
          score: evaluation.score,
          reasons: evaluation.reasons,
          photoProduct: toPairSummary(oriented.photo.item),
          purchaseProduct: toPairSummary(oriented.purchase.item),
          evaluation,
        });
      }
    }
  };

  for (const indices of buckets.values()) {
    if (indices.length >= 2) considerBucket(indices);
  }
  for (const indices of tokenBuckets.values()) {
    if (indices.length >= 2 && indices.length <= MAX_TOKEN_BUCKET_SIZE) {
      considerBucket(indices);
    }
  }

  // Safety invariant: if one Product participates in multiple auto_merge pairs,
  // demote all of its auto_merge pairs to reviewQueue so autoMerge is strictly 1-to-1.
  const autoMergeCounts = new Map<string, number>();
  for (const pair of rawPairs) {
    if (pair.tier !== "auto_merge") continue;
    autoMergeCounts.set(
      pair.photoProduct.id,
      (autoMergeCounts.get(pair.photoProduct.id) ?? 0) + 1,
    );
    autoMergeCounts.set(
      pair.purchaseProduct.id,
      (autoMergeCounts.get(pair.purchaseProduct.id) ?? 0) + 1,
    );
  }

  const autoMerge: ProductDuplicatePair[] = [];
  const reviewQueue: ProductDuplicatePair[] = [];
  for (const pair of rawPairs) {
    if (
      pair.tier === "auto_merge" &&
      (autoMergeCounts.get(pair.photoProduct.id) ?? 0) === 1 &&
      (autoMergeCounts.get(pair.purchaseProduct.id) ?? 0) === 1
    ) {
      autoMerge.push(pair);
    } else if (pair.tier === "auto_merge") {
      reviewQueue.push({
        ...pair,
        tier: "review_queue",
        reasons: [
          ...pair.reasons,
          "multiple high-confidence candidates match this Product; review before merging",
        ],
      });
    } else {
      reviewQueue.push(pair);
    }
  }

  const byScoreDesc = (a: ProductDuplicatePair, b: ProductDuplicatePair) =>
    b.score - a.score ||
    a.photoProduct.shortcode.localeCompare(b.photoProduct.shortcode) ||
    a.purchaseProduct.shortcode.localeCompare(b.purchaseProduct.shortcode);

  autoMerge.sort(byScoreDesc);
  reviewQueue.sort(byScoreDesc);

  return {
    autoMerge,
    reviewQueue,
    scannedProductCount: filtered.length,
  };
}

const OWN_IMAGE_SOURCE = imageSourceEvidence.shape.value.enum.own;

const hasOwnPhotoSql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityAttachment" dup_ea
  JOIN "Image" dup_i ON dup_i."id" = dup_ea."imageId" AND ${sql.raw(liveAliasSqlText("dup_i"))}
  WHERE dup_ea."entityId" = ${productIdRef}
    AND ${sql.raw(liveAliasSqlText("dup_ea"))} AND dup_i."source" = ${OWN_IMAGE_SOURCE}
)`;

const hasPhotoImportSql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityAttachment" dup_ea
  JOIN "Image" dup_i ON dup_i."id" = dup_ea."imageId" AND ${sql.raw(liveAliasSqlText("dup_i"))}
  JOIN "PhotoRunImage" dup_t ON dup_t."imageId" = dup_i."id"
  JOIN "Run" dup_r ON dup_r."id" = dup_t."runId"
  WHERE dup_ea."entityId" = ${productIdRef}
    AND ${sql.raw(liveAliasSqlText("dup_ea"))} AND ${sql.raw(liveAliasSqlText("dup_r"))}
    AND dup_r."purpose" = 'photo_inventory'
)`;

const hasPurchaseSql = (productIdRef: SQLWrapper) => sql<boolean>`(EXISTS (
  SELECT 1 FROM "EntityLink" dup_pp
  JOIN "Purchase" dup_p ON dup_p."id" = dup_pp."fromEntityId" AND ${sql.raw(liveAliasSqlText("dup_p"))}
  WHERE dup_pp."toEntityId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("dup_pp"))} AND dup_pp."kind" = 'purchaseProduct'
) OR EXISTS (
  SELECT 1 FROM "Expense" dup_e
  JOIN "Purchase" dup_p ON dup_p."id" = dup_e."purchaseId" AND ${sql.raw(liveAliasSqlText("dup_p"))}
  WHERE dup_e."productId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("dup_e"))}
))`;

/**
 * Identify already-split existing photo-first <-> purchase-second catalog pairs
 * classified as `autoMerge` vs `reviewQueue` using symmetric ProductIdentity convergence.
 */
export async function findPhotoPurchaseDuplicatePairs(
  db: Database,
  options: FindPhotoPurchaseDuplicatePairsOptions = {},
): Promise<FindPhotoPurchaseDuplicatePairsResult> {
  const windowSize = Math.max(
    1,
    Math.min(Math.floor((options.limit ?? 15_000) / 2), 10_000),
  );
  const conditions = [notDeleted(product)];
  if (options.brandId) {
    conditions.push(
      eq(product.brandId, parseEntityId("vendor", options.brandId)),
    );
  }
  if (options.categoryId) {
    conditions.push(
      eq(
        product.categoryId,
        parseEntityId("productCategory", options.categoryId),
      ),
    );
  }
  const crossProvenance = or(
    hasOwnPhotoSql(product.id),
    hasPhotoImportSql(product.id),
    hasPurchaseSql(product.id),
  );
  if (crossProvenance) conditions.push(crossProvenance);

  const catalogWindow =
    options.catalogWindow === undefined
      ? { leftAfter: null, rightAfter: null }
      : options.catalogWindow;
  const sameWindow = catalogWindow?.leftAfter === catalogWindow?.rightAfter;
  const readWindow = (after: ProductId | null) =>
    getDb(db)
      .select({ id: product.id })
      .from(product)
      .where(and(...conditions, after ? gt(product.id, after) : undefined))
      .orderBy(asc(product.id))
      .limit(windowSize + 1);
  const [left, right] = catalogWindow
    ? await Promise.all([
        readWindow(catalogWindow.leftAfter),
        sameWindow ? Promise.resolve([]) : readWindow(catalogWindow.rightAfter),
      ])
    : [[], []];
  const leftIds = new Set<string>(
    left.slice(0, windowSize).map(({ id }) => id),
  );
  const rightIds = sameWindow
    ? leftIds
    : new Set<string>(right.slice(0, windowSize).map(({ id }) => id));
  const afterLeft = left.length > windowSize ? left[windowSize - 1]!.id : null;
  const afterRight =
    right.length > windowSize
      ? right[windowSize - 1]!.id
      : sameWindow
        ? afterLeft
        : null;
  // Visit the upper triangle of window pairs, including the diagonal. Just
  // advancing one window would miss a duplicate on either side of its boundary.
  const nextCatalogWindow =
    catalogWindow && afterRight && leftIds.size
      ? { leftAfter: catalogWindow.leftAfter, rightAfter: afterRight }
      : afterLeft
        ? { leftAfter: afterLeft, rightAfter: afterLeft }
        : null;

  const visualIds = [...(options.visualSimilarities?.keys() ?? [])].flatMap(
    (key) => key.split(":"),
  );
  const candidateIds = [
    ...new Set([...leftIds, ...rightIds, ...visualIds]),
  ].map((id) => parseEntityId("product", id));
  if (candidateIds.length === 0)
    return {
      autoMerge: [],
      reviewQueue: [],
      scannedProductCount: 0,
      nextCatalogWindow,
    };

  const rows = await getDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      aliases: product.aliases,
      brandId: product.brandId,
      brandName: vendor.name,
      categoryId: product.categoryId,
      model: product.model,
      size: product.size,
      color: product.color,
      fit: product.fit,
      attributes: product.attributes,
      hasOwnPhoto: hasOwnPhotoSql(product.id),
      hasPhotoImport: hasPhotoImportSql(product.id),
      hasPurchase: hasPurchaseSql(product.id),
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(and(...conditions, inArray(product.id, candidateIds)))
    .orderBy(asc(product.id));

  if (rows.length === 0) {
    return {
      autoMerge: [],
      reviewQueue: [],
      scannedProductCount: 0,
      nextCatalogWindow,
    };
  }

  const productIds = rows.map((row) => row.id);
  const externalIdRows = await getDb(db)
    .select({
      entityId: entityExternalId.entityId,
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      externalId: entityExternalId.externalId,
    })
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityKind, "product"),
        inArray(entityExternalId.entityId, productIds),
        notDeleted(entityExternalId),
      ),
    );

  const externalIdsByProduct = new Map<string, string[]>();
  for (const row of externalIdRows) {
    const token = `${row.source.toLowerCase()}:${row.kind}:${row.externalId.trim().toLowerCase()}`;
    const list = externalIdsByProduct.get(row.entityId);
    if (list) list.push(token);
    else externalIdsByProduct.set(row.entityId, [token]);
  }
  const verifiedByProduct = groupVerifiedIdentifiers(externalIdRows);

  const catalogProducts: CatalogConvergenceProduct[] = rows.map((row) => ({
    ...row,
    aliases: row.aliases ?? [],
    externalIds: externalIdsByProduct.get(row.id) ?? [],
    verifiedIdentifiers: verifiedByProduct.get(row.id),
  }));

  return {
    ...findDuplicatePairsFromCatalog(catalogProducts, {
      ...options,
      includePair: (leftId, rightId) =>
        (leftIds.has(leftId) && rightIds.has(rightId)) ||
        (leftIds.has(rightId) && rightIds.has(leftId)) ||
        (options.visualSimilarities?.has(pairLookupKey(leftId, rightId)) ??
          false),
    }),
    nextCatalogWindow,
  };
}

type EmbeddedPhotoPurchaseCandidate = {
  photoProductId: ProductId;
  purchaseProductId: ProductId;
  photoImageIds: string[];
  purchaseImageIds: string[];
};

/**
 * Load same-brand cross-provenance photo-only <-> purchase-only Product pairs
 * whose attached Images already have stored visual embeddings (`photoEmbeddedAt`),
 * so `convergePhotoPurchaseDuplicatesPage` can score exact visual cosine similarity
 * via Vectorize `getByIds` without scanning unrelated products.
 */
export async function loadEmbeddedSameBrandPhotoPurchaseCandidates(
  db: Database,
  after: VisualDuplicateCursor | null = null,
  limit = 2000,
): Promise<EmbeddedPhotoPurchaseCandidate[]> {
  const embeddedImageIdsSql = sql`(
    SELECT array_agg(i.id::text ORDER BY i.id)
    FROM "EntityAttachment" ea
    JOIN "Image" i ON i.id = ea."imageId" AND ${sql.raw(liveAliasSqlText("i"))}
    WHERE ea."entityId" = p.id
      AND ${sql.raw(liveAliasSqlText("ea"))}
      AND i."photoEmbeddedAt" IS NOT NULL
  )`;
  const result = await getDb(db).execute<{
    photoProductId: string;
    purchaseProductId: string;
    photoImageIds: string[];
    purchaseImageIds: string[];
  }>(sql`
    WITH photo_only AS (
      SELECT
        p.id,
        p."brandId",
        ${embeddedImageIdsSql} AS "imageIds"
      FROM "Product" p
      WHERE ${sql.raw(liveAliasSqlText("p"))}
        AND p."brandId" IS NOT NULL
        AND (${hasOwnPhotoSql(sql`p.id`)} OR ${hasPhotoImportSql(sql`p.id`)})
        AND NOT ${hasPurchaseSql(sql`p.id`)}
    ),
    purchase_only AS (
      SELECT
        p.id,
        p."brandId",
        ${embeddedImageIdsSql} AS "imageIds"
      FROM "Product" p
      WHERE ${sql.raw(liveAliasSqlText("p"))}
        AND p."brandId" IS NOT NULL
        AND ${hasPurchaseSql(sql`p.id`)}
        AND NOT (${hasOwnPhotoSql(sql`p.id`)} OR ${hasPhotoImportSql(sql`p.id`)})
    )
    SELECT
      po.id::text AS "photoProductId",
      pu.id::text AS "purchaseProductId",
      po."imageIds" AS "photoImageIds",
      pu."imageIds" AS "purchaseImageIds"
    FROM photo_only po
    JOIN purchase_only pu ON pu."brandId" = po."brandId"
    WHERE po."imageIds" IS NOT NULL
      AND pu."imageIds" IS NOT NULL
      ${
        after
          ? sql`AND (po.id, pu.id) > (${after.photoProductId}::uuid, ${after.purchaseProductId}::uuid)`
          : sql``
      }
    ORDER BY po.id ASC, pu.id ASC
    LIMIT ${limit}
  `);
  return result.rows.map((row) => ({
    photoProductId: parseEntityId("product", row.photoProductId),
    purchaseProductId: parseEntityId("product", row.purchaseProductId),
    photoImageIds: row.photoImageIds ?? [],
    purchaseImageIds: row.purchaseImageIds ?? [],
  }));
}
