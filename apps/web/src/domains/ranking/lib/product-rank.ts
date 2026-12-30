/**
 * Which Products share a rank, and which Product a set of facts names. Both
 * read only a category's declarative rating profile.
 */
import {
  type ProductAttributes,
  type ProductRatingProfile,
  variantAttributeKeys,
} from "@cubby/schemas/product-rating-profiles";

export interface RankableProduct {
  id: string;
  name: string;
  brandId: string | null;
  size: string | null;
  attributes: ProductAttributes;
}

const fold = (value: string | null | undefined): string | null =>
  value
    ?.normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim() || null;
/** `750 ml` and `750ml` are one size; `1.5 L` and `15 L` are not. */
const foldSize = (value: string | null | undefined): string | null =>
  value?.toLowerCase().replace(/\s+/gu, "") || null;

const valueOf = (product: RankableProduct, key: string): string | null => {
  switch (key) {
    case "brand":
      return product.brandId;
    case "name":
      return fold(product.name);
    case "size":
      return foldSize(product.size);
    default:
      return fold(product.attributes[key]);
  }
};

/** Equal exactly when two Products share a rank. An unknown value only matches another unknown. */
export const rankKey = (
  product: RankableProduct,
  { sameRank }: ProductRatingProfile,
): string =>
  sameRank
    ? JSON.stringify(sameRank.map((key) => valueOf(product, key)))
    : product.id;

type FactsMatch<P> =
  | { kind: "one"; product: P }
  | { kind: "several"; products: P[] }
  | { kind: "none" };

/**
 * The Product `facts` name, if that is clear. Anything that merely could be it
 * is offered as a choice; a stated difference rules a Product out.
 * `facts.brandId` is null for no brand and any unused id for one Cubby lacks.
 */
export function matchProductFacts<P extends RankableProduct>(
  products: readonly P[],
  facts: RankableProduct,
  profile: ProductRatingProfile,
): FactsMatch<P> {
  const identity = profile.sameRank
    ? variantAttributeKeys(profile)
    : Object.keys(facts.attributes);
  const statedName = fold(facts.name);
  const stated = new Set(statedName?.split(" "));
  const plausibleKeys = ["brand", "size", ...identity];
  const statedPlausible = plausibleKeys.map((key) => valueOf(facts, key));
  const checkSizeExact = Boolean(facts.size);
  const complete = ["brand", ...identity].every(
    (key) => valueOf(facts, key) !== null,
  );

  const plausible: P[] = [];
  const exact: P[] = [];
  for (const product of products) {
    const candidateName = fold(product.name);
    const own = new Set(candidateName?.split(" "));
    const [fewer, more] =
      own.size < stated.size ? [own, stated] : [stated, own];
    if (fewer.size === 0 || ![...fewer].every((word) => more.has(word)))
      continue;

    let isPlausible = true;
    let isExact = candidateName === statedName;
    for (let i = 0; i < plausibleKeys.length; i++) {
      const key = plausibleKeys[i]!;
      const a = valueOf(product, key);
      const b = statedPlausible[i] ?? null;
      if (a !== null && b !== null && a !== b) {
        isPlausible = false;
        break;
      }
      if (isExact && (key !== "size" || checkSizeExact) && a !== b) {
        isExact = false;
      }
    }
    if (!isPlausible) continue;
    plausible.push(product);
    if (isExact) exact.push(product);
  }
  const [only] = exact;
  if (only && exact.length === 1 && (plausible.length === 1 || complete))
    return { kind: "one", product: only };
  return plausible.length > 0
    ? { kind: "several", products: plausible }
    : { kind: "none" };
}
