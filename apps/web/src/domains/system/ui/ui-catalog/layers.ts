/**
 * Layer IDs for the `/system/ui` catalog, kept free of React, specimen, and
 * catalog metadata so route search validation stays out of the SSR closure.
 */
export const UI_CATALOG_LAYER_IDS = [
  "examples",
  "tokens",
  "primitives",
  "surfaces",
  "data-ink",
  "machinery",
  "domain",
  "forms",
  "entity-chrome",
  "domain-widgets",
] as const;

export type UiCatalogLayer = (typeof UI_CATALOG_LAYER_IDS)[number];
