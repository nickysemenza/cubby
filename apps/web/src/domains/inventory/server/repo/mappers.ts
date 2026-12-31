import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import {
  type ProductId,
  type PurchaseShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { EffectiveInventoryOwnership } from "@cubby/schemas/inventory-ownership";
import type { RawInventoryDetail } from "@cubby/schemas/inventory-raw-read";
import type { ProductColorFact } from "@cubby/schemas/product-color";

import type { InventoryEntryDeepDB } from "~/domains/inventory/server/repo/types";
import {
  mapDbProductToInventoryEmbed,
  mapProductExternalIds,
  mapProductUnitMappings,
  primaryGtinOf,
} from "~/domains/product/server/repo/mappers";
import type { ProductPricing } from "~/domains/product/server/repo/pricing";
import { mapImages } from "~/server/db/helpers/transform";

import {
  type InventoryOwnershipStep,
  inventoryAcquisitionPurchaseResolution,
  inventoryOwnerResolution,
} from "./ownership";

export type InventoryOwnershipTrace = {
  ownership: EffectiveInventoryOwnership;
  steps: InventoryOwnershipStep[];
};

/** Map loaded ownership; list callers omit this block when evidence is unloaded. */
export const inventoryEntryOwnershipFields = (
  { ownership, steps }: InventoryOwnershipTrace,
  explicitPurchaseShortcode: PurchaseShortcode | null = null,
) => ({
  ownerLedgerPartyId: ownership.effectiveOwner?.id ?? null,
  effectiveOwnership: ownership,
  fieldResolutions: {
    ownerLedgerPartyId: inventoryOwnerResolution(ownership, steps),
    sourcePurchaseId: inventoryAcquisitionPurchaseResolution({
      explicitPurchaseShortcode,
      inferredPurchaseShortcode: ownership.evidence?.purchaseId ?? null,
    }),
  },
});

/** `loadProductPricing` returns one row per requested Product; fail loudly if
 * an inventory relation and that batch ever fall out of sync. */
export const requireLoadedProductPricing = (
  pricing: ReadonlyMap<ProductId, ProductPricing>,
  productId: ProductId,
): ProductPricing => {
  const value = pricing.get(productId);
  if (!value) {
    throw new Error(`Missing pricing for inventory product ${productId}`);
  }
  return value;
};

/** A record read's embedded product: gallery, identifiers and unit mappings. */
export const inventoryDetailProduct = (
  product: InventoryEntryDeepDB["product"],
  pricing: ProductPricing,
  displayImages: DisplayImageSummary[],
  colorFact?: ProductColorFact | null,
): RawInventoryDetail["product"] => ({
  displayImages,
  ...mapDbProductToInventoryEmbed({
    ...product,
    effectivePrice: pricing.effectivePrice,
    primaryGtin: primaryGtinOf(product.externalIds),
    colorFact,
  }),
  images: mapImages(product.images),
  externalIds: mapProductExternalIds(product.externalIds),
  unitMappings: mapProductUnitMappings(
    parseShortcodeFor("product", product.shortcode),
    product.unitMappings,
  ),
});
