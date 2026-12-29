/**
 * Which Products share a rank, and which Product a set of facts names. Both
 * read only a category's declarative rating profile.
 */
import type {
  ProductAttributes,
  ProductRatingProfile,
} from "@cubby/schemas/product-rating-profiles";

export interface RankableProduct {
  id: string;
  name: string;
  brandId: string | null;
  size: string | null;
  attributes: ProductAttributes;
}

const PRODUCT_COLUMNS = new Set(["brand", "name", "size"]);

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
  { sameRank }: ProductRatingProfile,
): FactsMatch<P> {
  const identity =
    sameRank?.filter((key) => !PRODUCT_COLUMNS.has(key)) ??
    Object.keys(facts.attributes);
  const words = (product: RankableProduct) =>
    new Set(fold(product.name)?.split(" "));
  const stated = words(facts);
  const plausible = products.filter((product) => {
    const own = words(product);
    const [fewer, more] =
      own.size < stated.size ? [own, stated] : [stated, own];
    if (fewer.size === 0 || ![...fewer].every((word) => more.has(word)))
      return false;
    return ["brand", "size", ...identity].every((key) => {
      const a = valueOf(product, key);
      const b = valueOf(facts, key);
      return a === null || b === null || a === b;
    });
  });
  const exact = plausible.filter((product) =>
    ["name", "brand", ...(facts.size ? ["size"] : []), ...identity].every(
      (key) => valueOf(product, key) === valueOf(facts, key),
    ),
  );
  const complete = ["brand", ...identity].every(
    (key) => valueOf(facts, key) !== null,
  );
  const [only] = exact;
  if (only && exact.length === 1 && (plausible.length === 1 || complete))
    return { kind: "one", product: only };
  return plausible.length > 0
    ? { kind: "several", products: plausible }
    : { kind: "none" };
}
