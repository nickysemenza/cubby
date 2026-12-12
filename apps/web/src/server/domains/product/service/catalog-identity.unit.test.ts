import { describe, expect, it } from "vite-plus/test";

import { exactCatalogVariant, type CatalogVariant } from "./catalog-identity";

const URL_A = "https://shop.example.test/p/mug";
const variant = (
  variantId: string,
  inputs: CatalogVariant["inputs"],
): CatalogVariant => ({
  variantId,
  gtin: "012345678905",
  productUrl: URL_A,
  inputs,
});

describe("exactCatalogVariant", () => {
  it("takes the one variant every exact input names", () => {
    const only = variant("gid://shopify/ProductVariant/1", [
      { id: URL_A, match: "exact" },
    ]);
    expect(exactCatalogVariant(new Set([URL_A]), [only])).toEqual({
      status: "unique",
      variant: only,
    });
  });

  it("ignores featured matches and answers for other inputs", () => {
    expect(
      exactCatalogVariant(new Set([URL_A]), [
        variant("gid://shopify/ProductVariant/1", [
          { id: URL_A, match: "featured" },
        ]),
        variant("gid://shopify/ProductVariant/2", [
          { id: "https://shop.example.test/p/other", match: "exact" },
        ]),
      ]),
    ).toEqual({ status: "no_match" });
  });

  it("refuses to choose between two exact variants", () => {
    expect(
      exactCatalogVariant(new Set([URL_A]), [
        variant("gid://shopify/ProductVariant/2", [
          { id: URL_A, match: "exact" },
        ]),
        variant("gid://shopify/ProductVariant/1", [
          { id: URL_A, match: "exact" },
        ]),
      ]),
    ).toEqual({
      status: "ambiguous",
      variantIds: [
        "gid://shopify/ProductVariant/1",
        "gid://shopify/ProductVariant/2",
      ],
    });
  });
});
