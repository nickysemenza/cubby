import { describe, expect, it } from "vite-plus/test";

import { routeCatalogProviders, type CatalogFacts } from "./catalog-routing";

const facts = (overrides: Partial<CatalogFacts>): CatalogFacts => ({
  gtins: [],
  shopifyVariantIds: [],
  publicUrls: [],
  kinds: [],
  recordedLineIdentifiers: 0,
  food: false,
  ...overrides,
});

describe("routeCatalogProviders", () => {
  it("puts recorded order-line facts ahead of any catalog", () => {
    const { routes } = routeCatalogProviders(
      facts({
        recordedLineIdentifiers: 1,
        publicUrls: ["https://shop.example.test/p/1"],
      }),
    );
    expect(routes.map((route) => route.provider)).toEqual([
      "recorded_order_line",
      "shopify_catalog",
    ]);
  });

  it("asks the Shopify catalog for exact inputs, deduplicated", () => {
    const { routes } = routeCatalogProviders(
      facts({
        shopifyVariantIds: ["gid://shopify/ProductVariant/1"],
        publicUrls: [
          "https://shop.example.test/p/1",
          "https://shop.example.test/p/1",
        ],
      }),
    );
    expect(routes).toEqual([
      {
        provider: "shopify_catalog",
        identifiers: [
          "gid://shopify/ProductVariant/1",
          "https://shop.example.test/p/1",
        ],
      },
    ]);
  });

  it("routes a food GTIN to USDA and any other GTIN to the UPC catalog", () => {
    const gtin = "00012345678905";
    expect(
      routeCatalogProviders(facts({ gtins: [gtin], food: true })).routes.map(
        (route) => route.provider,
      ),
    ).toEqual(["shopify_catalog", "usda_branded"]);
    expect(
      routeCatalogProviders(facts({ gtins: [gtin] })).routes.map(
        (route) => route.provider,
      ),
    ).toEqual(["shopify_catalog", "upc_catalog"]);
  });

  it("leaves ASIN-only and issuer-only identifiers waiting with their reason", () => {
    expect(
      routeCatalogProviders(facts({ kinds: ["asin", "retailer_sku"] })),
    ).toEqual({
      routes: [],
      waits: [
        { kind: "asin", reason: "no_unpaid_provider" },
        { kind: "retailer_sku", reason: "issuer_only" },
      ],
    });
    expect(routeCatalogProviders(facts({}))).toEqual({
      routes: [],
      waits: [{ kind: null, reason: "no_identifier" }],
    });
  });
});
