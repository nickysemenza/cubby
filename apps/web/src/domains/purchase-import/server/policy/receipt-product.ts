import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";

type GoodsLine = Pick<
  ExtractedPurchaseLine,
  "lineKind" | "costType" | "sku" | "productUrl" | "imageUrl"
>;

type PricedGoodsLine = GoodsLine & { amount: number | null };

function hasTypedGoodsEvidence(line: GoodsLine) {
  return line.costType === "materials" || line.costType === "tools";
}

export function hasGoodsEvidence(line: GoodsLine) {
  return (
    line.lineKind === "principal" &&
    (hasTypedGoodsEvidence(line) ||
      (line.costType === undefined &&
        Boolean(line.sku || line.productUrl || line.imageUrl)))
  );
}

/** A goods line can bind to a uniquely proven Product, even when it is free. */
export function canBindProvenGoods(line: PricedGoodsLine) {
  return hasGoodsEvidence(line) && (line.amount === null || line.amount >= 0);
}

/** An explicit, uniquely proven Product can identify a priced untyped principal. */
export function canBindReceiptProduct(
  line: PricedGoodsLine,
  automatic = false,
) {
  return (
    line.amount !== null &&
    (canBindProvenGoods(line) ||
      (!automatic &&
        line.amount > 0 &&
        line.lineKind === "principal" &&
        line.costType === undefined))
  );
}

/** A receipt must positively price and classify goods to create a Product. */
export function canCreateReceiptProduct(line: PricedGoodsLine) {
  return (
    line.lineKind === "principal" &&
    hasTypedGoodsEvidence(line) &&
    (line.amount ?? 0) > 0
  );
}
