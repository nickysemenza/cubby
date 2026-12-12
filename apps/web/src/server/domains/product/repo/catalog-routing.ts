/**
 * Which catalog provider may fill a Product's identity, from what it already
 * holds. Pure: no lookups, no writes.
 *
 * The order follows measured identifier coverage across the household's
 * Products with open identity or food checks, and uses only providers Cubby
 * already runs, with no paid lookups:
 *
 * 1. Recorded facts first. A retained order line's own SKU or item number is
 *    learned by `external-id-learning` and retained-product reconsideration;
 *    no catalog answer outranks the line that proved the purchase.
 * 2. The Shopify catalog for an exact variant: a recorded Shopify variant id,
 *    a GTIN, or a public product page URL from order evidence. Most open
 *    identity gaps hold no identifier at all, so the page URL is their only
 *    exact input.
 * 3. A GTIN on a food Product routes to USDA branded foods (nutrition and
 *    brand by barcode); on any other Product, including an ISBN-13, to the UPC
 *    catalog cache.
 *
 * Identifiers no unpaid provider resolves wait visibly instead of entering
 * research: an ASIN has no free catalog (most open food gaps are ASIN-only),
 * and a retailer SKU, item, catalog or manufacturer part number is meaningful
 * only to its issuer. Open Food Facts, Open Library and other UPC sources were
 * assessed and are not routed: none is integrated, each would add a new
 * external dependency, and the GTIN-coded gaps they could serve are a small
 * share of open food work that the existing USDA and UPC providers already
 * reach. Add one only when its incremental unique matches over these
 * providers are measured.
 */
import type { ExternalIdKind } from "@cubby/schemas/external-id";

export type CatalogProvider =
  | "recorded_order_line"
  | "shopify_catalog"
  | "usda_branded"
  | "upc_catalog";

export type CatalogFacts = {
  gtins: readonly string[];
  shopifyVariantIds: readonly string[];
  publicUrls: readonly string[];
  /** Every identifier kind the Product holds, GTINs included. */
  kinds: readonly ExternalIdKind[];
  /** Order-line identifiers (SKU, item number) bound to this Product. */
  recordedLineIdentifiers: number;
  food: boolean;
};

export type CatalogRoute = {
  provider: CatalogProvider;
  /** Exact inputs, deduplicated, in the order they are tried. */
  identifiers: string[];
};

export type CatalogWaitReason =
  | "no_unpaid_provider"
  | "issuer_only"
  | "no_identifier";

export type CatalogWait = {
  kind: ExternalIdKind | null;
  reason: CatalogWaitReason;
};

/** Inputs one Shopify catalog call accepts (`lookupShopifyVariants`). */
export const SHOPIFY_CATALOG_BATCH = 50;

const ISSUER_ONLY_KINDS: ReadonlySet<ExternalIdKind> = new Set([
  "retailer_sku",
  "item_number",
  "internet_number",
  "catalog_number",
  "manufacturer_part",
]);

export function routeCatalogProviders(facts: CatalogFacts): {
  routes: CatalogRoute[];
  waits: CatalogWait[];
} {
  const routes: CatalogRoute[] = [];
  if (facts.recordedLineIdentifiers > 0)
    routes.push({ provider: "recorded_order_line", identifiers: [] });
  const exact = [
    ...new Set([
      ...facts.shopifyVariantIds,
      ...facts.gtins,
      ...facts.publicUrls,
    ]),
  ].slice(0, SHOPIFY_CATALOG_BATCH);
  if (exact.length > 0)
    routes.push({ provider: "shopify_catalog", identifiers: exact });
  if (facts.gtins.length > 0)
    routes.push({
      provider: facts.food ? "usda_branded" : "upc_catalog",
      identifiers: [...new Set(facts.gtins)],
    });

  const waits: CatalogWait[] = [];
  if (routes.length === 0) {
    const kinds = new Set(facts.kinds);
    if (kinds.size === 0) waits.push({ kind: null, reason: "no_identifier" });
    for (const kind of kinds) {
      if (kind === "asin") waits.push({ kind, reason: "no_unpaid_provider" });
      else if (ISSUER_ONLY_KINDS.has(kind))
        waits.push({ kind, reason: "issuer_only" });
    }
  }
  return { routes, waits };
}
