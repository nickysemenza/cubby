import {
  GTIN_KIND,
  normalizeGtin,
  type ExternalIdKind,
} from "@cubby/schemas/external-id";
import type { ProductId, VendorId } from "@cubby/schemas/identifiers";
import type { ProductRatingProfileKey } from "@cubby/schemas/product-rating-profiles";
import { isMiscProduct } from "@cubby/schemas/values/constants";

import {
  readProductGroupFacts,
  statesVersions,
} from "~/domains/product/server/repo/product-group-facts";
import {
  evaluateProductIdentityConvergence,
  type ProductIdentityInput,
} from "~/domains/product/server/repo/product-identity-convergence";
import {
  compareNormalizedSize,
  evaluateProvenIdentityMatch,
  groupVerifiedIdentifiers,
  normalizeExactColor,
  normalizeProvenModel,
  normalizeSizeValue,
} from "~/domains/product/server/repo/proven-identity";
import {
  isSeparatePackage,
  isSeparatePhotoVariant,
} from "~/domains/product/server/repo/separate-package";
import type { DuplicateCandidateBase } from "~/server/generic/duplicates/core";
import type { KnownDuplicateEvidenceItem } from "~/server/generic/duplicates/wording";

const ASIN_RE = /^[A-Z0-9]{10}$/u;

export type ProductDuplicateExternalId = {
  readonly source: string;
  readonly kind: ExternalIdKind;
  readonly externalId: string;
};

export type ProductDuplicateRecord = {
  readonly id: ProductId;
  readonly shortcode: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly brandId: VendorId | null;
  readonly brandName: string | null;
  readonly categoryId: string | null;
  readonly model: string | null;
  readonly size: string | null;
  readonly color: string | null;
  readonly fit: string | null;
  readonly attributes: Readonly<Record<string, string>>;
  readonly ratingProfile: ProductRatingProfileKey | null;
  readonly groupKey: string | null;
  readonly externalIds: readonly ProductDuplicateExternalId[];
};

export type ProductDuplicateCandidate = Extract<
  DuplicateCandidateBase<ProductId>,
  { kind: "pair" }
> & {
  readonly left: ProductDuplicateRecord;
  readonly right: ProductDuplicateRecord;
  readonly markedDistinct: boolean;
};

export type ProductDuplicateEvidence = KnownDuplicateEvidenceItem<
  | "marked_distinct"
  | "product_brand_conflict"
  | "product_same_group"
  | "product_variant_conflict"
  | "product_category_conflict"
  | "product_unstated_variant"
  | "product_shared_gtin"
  | "product_shared_exact_identifier"
  | "product_same_brand_model_variant"
  | "product_same_brand_model"
  | "product_same_brand_exact_name"
  | "product_same_normalized_name"
>;

const normName = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();

const exactNameKeys = (r: ProductDuplicateRecord) =>
  new Set(
    [r.name, ...r.aliases, ...(r.brandName ? [`${r.brandName} ${r.name}`] : [])]
      .map(normName)
      .filter(Boolean),
  );

type SharedId = {
  readonly kind: ExternalIdKind;
  readonly source: string | null;
  readonly externalId: string;
  readonly isProof: boolean;
};

function idMatchKey(
  r: ProductDuplicateExternalId,
  crossSourceMpn = false,
): string | null {
  const val = r.externalId.trim();
  if (!val) return null;
  if (r.kind === GTIN_KIND) {
    const g = normalizeGtin(val);
    return g ? `gtin:${g}` : null;
  }
  if (r.kind === "asin") {
    const a = val.toUpperCase();
    return ASIN_RE.test(a) ? `asin:${a}` : null;
  }
  if (crossSourceMpn) {
    return r.kind === "manufacturer_part" ? `mpn:${val.toUpperCase()}` : null;
  }
  return `${r.kind}:${r.source.trim().toLowerCase()}:${val.toUpperCase()}`;
}

function findSharedIdentifier(
  left: ProductDuplicateRecord,
  right: ProductDuplicateRecord,
  exactNameMatch: boolean,
): SharedId | null {
  const leftKeys = new Set(
    left.externalIds.map((r) => idMatchKey(r)).filter(Boolean),
  );
  const candidates: SharedId[] = [];
  for (const r of right.externalIds) {
    const key = idMatchKey(r);
    if (!key || !leftKeys.has(key)) continue;
    const gtin =
      r.kind === GTIN_KIND ? normalizeGtin(r.externalId.trim())! : null;
    candidates.push({
      kind: r.kind,
      source:
        r.kind === GTIN_KIND || r.kind === "asin"
          ? null
          : r.source.trim().toLowerCase(),
      externalId:
        gtin ??
        (r.kind === "asin"
          ? r.externalId.trim().toUpperCase()
          : r.externalId.trim()),
      isProof:
        r.kind === GTIN_KIND ||
        r.kind === "asin" ||
        r.kind === "manufacturer_part" ||
        (r.kind === "retailer_sku" && exactNameMatch),
    });
  }
  if (candidates.length > 0) {
    candidates.sort(
      (a, b) =>
        Number(b.kind === GTIN_KIND) - Number(a.kind === GTIN_KIND) ||
        Number(b.isProof) - Number(a.isProof),
    );
    return candidates[0]!;
  }
  const leftMpns = new Set(
    left.externalIds.map((r) => idMatchKey(r, true)).filter(Boolean),
  );
  for (const r of right.externalIds) {
    const key = idMatchKey(r, true);
    if (key && leftMpns.has(key)) {
      return {
        kind: "manufacturer_part",
        source: null,
        externalId: r.externalId.trim(),
        isProof: false,
      };
    }
  }
  return null;
}

function toIdentityInput(r: ProductDuplicateRecord): ProductIdentityInput {
  return {
    ...r,
    attributes: Object.keys(r.attributes).length ? r.attributes : null,
    externalIds: r.externalIds.map(
      (e) =>
        `${e.source.trim().toLowerCase()}:${e.kind}:${e.externalId.trim().toLowerCase()}`,
    ),
    verifiedIdentifiers: groupVerifiedIdentifiers(
      r.externalIds.map((e) => ({ entityId: r.id, ...e })),
    ).get(r.id),
  };
}

function collectVariantConflicts(
  left: ProductDuplicateRecord,
  right: ProductDuplicateRecord,
  provenConflicts: readonly string[],
  conv: ReturnType<typeof evaluateProductIdentityConvergence>,
  isBarcodeMatch: boolean,
): readonly string[] {
  const conflicts = new Set(
    provenConflicts.filter(
      (c) => c !== "brand" && c !== "category" && c !== "unstated variant",
    ),
  );
  if (isBarcodeMatch) return [...conflicts].sort();
  if (conv.colorRelation === "different") conflicts.add("color");
  if (conv.sizeRelation === "different") conflicts.add("size");
  if (conv.quantityRelation === "different") conflicts.add("net quantity");
  if (conv.flavorRelation === "different") conflicts.add("flavor");
  if (
    !conflicts.has("net quantity") &&
    !conflicts.has("size") &&
    isSeparatePackage(left, right)
  ) {
    conflicts.add("pack size");
  }
  if (conflicts.size === 0 && isSeparatePhotoVariant(left, right)) {
    conflicts.add("variant");
  }
  if (conv.sizeRelation === "unknown" && !conflicts.has("size")) {
    const lf = readProductGroupFacts({ ...left, facts: {} });
    const rf = readProductGroupFacts({ ...right, facts: {} });
    if (
      lf.size &&
      rf.size &&
      statesVersions([{ size: lf.size }, { size: rf.size }])
    ) {
      conflicts.add("size");
    }
  }
  return [...conflicts].sort();
}

/** Pure evidence evaluator for a Product duplicate pair, reusing Cubby's Product identity rules. */
export function evaluateProductDuplicateEvidence(
  candidate: ProductDuplicateCandidate,
): readonly ProductDuplicateEvidence[] {
  const { left, right } = candidate;
  if (isMiscProduct(left.name) || isMiscProduct(right.name)) return [];

  const items: ProductDuplicateEvidence[] = [];
  if (candidate.markedDistinct) {
    items.push({
      code: "marked_distinct",
      weight: "veto",
      facts: { entity: "product" },
    });
  }
  if (
    left.brandId &&
    left.brandId === right.brandId &&
    left.groupKey &&
    left.groupKey === right.groupKey
  ) {
    items.push({
      code: "product_same_group",
      weight: "veto",
      facts: { groupKey: left.groupKey },
    });
  }

  const leftIn = toIdentityInput(left);
  const rightIn = toIdentityInput(right);
  const proven = evaluateProvenIdentityMatch(
    { ...leftIn, ...leftIn.verifiedIdentifiers },
    { ...rightIn, ...rightIn.verifiedIdentifiers },
  );
  const conv = evaluateProductIdentityConvergence(leftIn, rightIn);

  if (proven.conflicts.includes("brand") || conv.brandConflict) {
    items.push({
      code: "product_brand_conflict",
      weight: "veto",
      facts: { leftBrand: left.brandName, rightBrand: right.brandName },
    });
  }

  const rightKeys = exactNameKeys(right);
  const sharedNameKey =
    [...exactNameKeys(left)].find((k) => rightKeys.has(k)) ?? null;
  const sharedId = findSharedIdentifier(
    left,
    right,
    sharedNameKey !== null || conv.exactNameMatch,
  );
  const conflicts = collectVariantConflicts(
    left,
    right,
    proven.conflicts,
    conv,
    sharedId?.kind === GTIN_KIND || sharedId?.kind === "asin",
  );
  if (conflicts.length > 0) {
    items.push({
      code: "product_variant_conflict",
      weight: "veto",
      facts: { conflicts },
    });
  }
  if (proven.conflicts.includes("category") || conv.categoryConflict) {
    items.push({
      code: "product_category_conflict",
      weight: "against",
      facts: { entity: "product" },
    });
  }
  if (proven.conflicts.includes("unstated variant")) {
    items.push({
      code: "product_unstated_variant",
      weight: "against",
      facts: { entity: "product" },
    });
  }

  let hasStrong = false;
  if (sharedId?.kind === GTIN_KIND) {
    hasStrong = true;
    items.push({
      code: "product_shared_gtin",
      weight: "proof",
      facts: { gtin: sharedId.externalId },
    });
  } else if (sharedId) {
    hasStrong = true;
    items.push({
      code: "product_shared_exact_identifier",
      weight: sharedId.isProof ? "proof" : "strong",
      facts: {
        kind: sharedId.kind,
        source: sharedId.source,
        externalId: sharedId.externalId,
      },
    });
  }

  const leftModel = normalizeProvenModel(left.model);
  if (
    left.brandId &&
    left.brandId === right.brandId &&
    leftModel &&
    leftModel === normalizeProvenModel(right.model)
  ) {
    hasStrong = true;
    const lc = normalizeExactColor(left.color);
    const ls = normalizeSizeValue(left.size);
    if (
      lc &&
      lc === normalizeExactColor(right.color) &&
      ls.size &&
      compareNormalizedSize(ls, normalizeSizeValue(right.size)) === "same"
    ) {
      items.push({
        code: "product_same_brand_model_variant",
        weight: "proof",
        facts: {
          brandName: left.brandName,
          model: left.model!.trim(),
          color: left.color!.trim(),
          size: left.size!.trim(),
        },
      });
    } else {
      items.push({
        code: "product_same_brand_model",
        weight: "strong",
        facts: { brandName: left.brandName, model: left.model!.trim() },
      });
    }
  }

  const hasBrandAlignment = conv.brandMatch || conv.brandMentionMatch;
  if (!hasStrong && sharedNameKey) {
    if (hasBrandAlignment) {
      items.push({
        code: "product_same_brand_exact_name",
        weight: "strong",
        facts: { brandName: left.brandName ?? right.brandName },
      });
    } else if (!left.brandId && !right.brandId) {
      items.push({
        code: "product_same_normalized_name",
        weight: "weak",
        facts: { normalizedName: sharedNameKey },
      });
    }
  }

  return items;
}
