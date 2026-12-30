import { describe, expect, it } from "vite-plus/test";

import type { WebFetchDocument } from "~/server/generic/web-fetch/service/gateway";
import {
  extractHtmlStructuredMetadata,
  htmlToReadableMarkdown,
} from "~/server/generic/web-fetch/service/readable-markdown";

import {
  publicProductListingUrl,
  verifyPublicProductListing,
  type PublicProductListingBinding,
} from "./public-product-listing-proof";

const url = "https://store.example.com/products/trail-kettle";
const selectedUrl = `${url}?variant=20`;
const observedAt = "2026-01-01T12:00:00.000Z";
const groupName = "Synthetic Trail Kettle";
const steel = {
  "@type": "Product",
  name: `${groupName} - Steel`,
  sku: "KETTLE-STEEL",
  color: "Steel",
  size: "2 L",
  url: selectedUrl,
};
const blue = {
  "@type": "Product",
  name: `${groupName} - Blue`,
  sku: "KETTLE-BLUE",
  color: "Blue",
  size: "1 L",
  url: `${url}?variant=10`,
};
const group = {
  "@type": "ProductGroup",
  name: groupName,
  brand: { "@type": "Brand", name: "Synthetic Works" },
  category: "Kettles",
  model: "Trail 20",
  url,
  hasVariant: [blue, steel],
};
const binding = {
  productId: "product-1",
  host: "store.example.com",
  lineName: steel.name,
  sku: null,
  issuer: "synthetic-store",
  identifier: null,
  url,
} satisfies PublicProductListingBinding;

function document(
  jsonLd: unknown,
  markup: string,
  finalUrl: string,
): WebFetchDocument {
  const body = `<html><head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head><body>${markup}</body></html>`;
  return {
    ...htmlToReadableMarkdown(body),
    body,
    finalUrl,
    tier: "direct_http",
    status: 200,
    contentType: "text/html",
    format: "html",
    browserMsUsed: null,
    structured: extractHtmlStructuredMetadata(body, finalUrl),
  };
}

function proof(
  page: WebFetchDocument,
  input: Partial<Parameters<typeof verifyPublicProductListing>[0]> = {},
) {
  return verifyPublicProductListing({
    page,
    requestedUrl: page.finalUrl,
    target: {
      id: binding.productId,
      gtins: [],
      name: steel.name,
      color: "Steel",
    },
    bindings: [binding],
    observedAt,
    ...input,
  });
}

const defaultPage = () =>
  document(
    group,
    `<h1>${blue.name}</h1><p>Brand: Synthetic Works</p><p>Model: Trail 20</p><p>SKU: KETTLE-BLUE</p><p>Size: 1 L</p><p>Color: Blue</p>`,
    url,
  );
const selectedPage = (jsonLd: unknown = group) =>
  document(
    jsonLd,
    `<h1>${steel.name}</h1><p>Brand: Synthetic Works</p><p>Category: Kettles</p><p>SKU: KETTLE-STEEL</p><p>Size: 2 L</p><p>Color: Steel</p>`,
    selectedUrl,
  );

describe("first-party catalog offer SKU proof", () => {
  const title = `${groupName} - Steel / 2 L / Refill`;
  const quote = "Choose an available kettle configuration.";
  const sku = "SYN-123";
  const variant = {
    "@type": "Product",
    name: title,
    sku,
    offers: { "@type": "Offer", url: `${url}?id=${sku}` },
  };
  const siblings = Array.from({ length: 15 }, (_, i) => ({
    "@type": "Product",
    name: `${groupName} - Configuration ${i}`,
    sku: `SYN-DEFAULT-${i}`,
  }));
  const lineBinding = { ...binding, url: null, lineName: title };
  const target = { id: binding.productId, gtins: [], name: title };
  const catalog = (
    selected: typeof variant & { brand?: string } = variant,
    other = siblings,
  ) =>
    document(
      { ...group, hasVariant: [...other, selected] },
      `<h1>${groupName}</h1><h1>${groupName}</h1><p>${quote}</p>`,
      url,
    );

  it("corroborates the unique exact receipt variant beyond the flattened preview", () => {
    const page = catalog();
    expect(page.structured?.jsonLdProducts).toHaveLength(12);
    expect(page.markdown).not.toContain(title);
    expect(proof(page, { quote, target, bindings: [lineBinding] })).toEqual([
      {
        sourceUrl: url,
        observedAt,
        field: "identifier",
        proof: "exact_variant",
        excerpt: sku,
        value: {
          source: lineBinding.issuer,
          kind: "retailer_sku",
          externalId: sku,
        },
      },
    ]);
  });

  it("does not mistake a retailer named in both the title and structured brand for the maker", () => {
    const page = document(
      {
        ...group,
        brand: "Synthetic Retailer",
        hasVariant: [...siblings, variant],
      },
      `<title>${groupName} | Synthetic Retailer US Store</title><h1>${groupName}</h1><p>${quote}</p>`,
      url,
    );
    expect(
      proof(page, { quote, target, bindings: [lineBinding] }).map(
        ({ field }) => field,
      ),
    ).toEqual(["identifier"]);
  });

  it("keeps shared brand with an explicit visible Brand label on an exact offer", () => {
    const page = catalog();
    expect(
      proof(
        { ...page, markdown: page.markdown + "\nBrand: Synthetic Works" },
        {
          quote: "Brand: Synthetic Works",
          target,
          bindings: [lineBinding],
        },
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "identifier", excerpt: sku }),
        expect.objectContaining({
          field: "brand",
          proof: "product_family",
          value: "Synthetic Works",
        }),
      ]),
    );
  });

  it("holds exact SKU on a same-issuer conflict elsewhere or an unusable accepted URL", () => {
    const catalogUrl = `${url}-other`;
    for (const conflict of [
      { ...lineBinding, url: catalogUrl, sku: "SYN-OTHER" },
      {
        ...lineBinding,
        url: catalogUrl,
        lineName: null,
        identifier: {
          source: lineBinding.issuer,
          kind: "retailer_sku" as const,
          externalId: "SYN-OTHER",
        },
      },
      { ...lineBinding, unusableUrl: true },
    ]) {
      expect(
        proof(catalog(), { quote, target, bindings: [lineBinding, conflict] }),
      ).toEqual([]);
    }
    expect(
      proof(catalog(), {
        quote,
        target,
        bindings: [
          lineBinding,
          {
            ...lineBinding,
            url: catalogUrl,
            issuer: "different-issuer",
            sku: "SYN-OTHER",
          },
        ],
      }).map(({ field }) => field),
    ).toEqual(["identifier"]);
  });

  it("emits one brand when both the listing label and title establish it", () => {
    const page = {
      ...catalog(),
      title: `${groupName} | Synthetic Works Store`,
      markdown: catalog().markdown + "\nBrand: Synthetic Works",
    };
    const facts = proof(page, { target, bindings: [{ ...lineBinding, url }] });
    expect(facts.filter(({ field }) => field === "brand")).toEqual([
      expect.objectContaining({ excerpt: "Brand: Synthetic Works" }),
    ]);
  });

  it.each([
    { ...variant.offers, url: `${url}?id=OTHER` },
    { ...variant.offers, url: `${url}?id=${sku}&token=synthetic` },
    {
      ...variant.offers,
      url: `https://other.example/products/trail-kettle?id=${sku}`,
    },
    { ...variant.offers, url: `${url}-sibling?id=${sku}` },
    { ...variant.offers, "@type": "AggregateOffer" },
  ])("refuses an unsupported or mismatched offer %j", (offers) => {
    expect(
      proof(catalog({ ...variant, offers }), {
        quote,
        target,
        bindings: [lineBinding],
      }),
    ).toEqual([]);
  });

  it("refuses duplicate titles, SKUs, and selectors assigned to another variant", () => {
    for (const sibling of [
      { ...variant, sku: "SYN-OTHER" },
      { ...variant, name: title + " / Spool" },
      { ...variant, name: title + " / Spool", sku: "SYN-OTHER" },
    ]) {
      expect(
        proof(catalog(variant, [...siblings, sibling]), {
          quote,
          target,
          bindings: [lineBinding],
        }),
      ).toEqual([]);
    }
  });

  it("requires the exact receipt title and accepted issuer for the current host", () => {
    const page = catalog();
    for (const bound of [
      { ...lineBinding, issuer: null, url },
      { ...lineBinding, host: "other.example" },
      { ...lineBinding, lineName: groupName },
      { ...lineBinding, lineName: title + " / Spool" },
      { ...lineBinding, sku: "SYN-DIFFERENT" },
    ]) {
      expect(proof(page, { quote, target, bindings: [bound] })).toEqual([]);
    }
    expect(
      proof(page, {
        quote,
        target: { ...target, name: groupName },
        bindings: [{ ...lineBinding, lineName: groupName }],
      }),
    ).toEqual([]);
    expect(
      proof(page, {
        quote: "An invented catalog quote.",
        target,
        bindings: [lineBinding],
      }),
    ).toEqual([]);
  });
});

describe("public product listing proof", () => {
  it("holds the visibly printed SKU when a same-issuer catalog identifier elsewhere disagrees", () => {
    const line = { ...binding, url: selectedUrl, sku: steel.sku };
    const catalog = {
      ...binding,
      url: `${url}-other`,
      lineName: null,
      identifier: {
        source: binding.issuer,
        kind: "retailer_sku" as const,
        externalId: "SYN-OTHER",
      },
    };
    expect(proof(selectedPage(), { bindings: [line] })).toContainEqual(
      expect.objectContaining({ field: "identifier" }),
    );
    expect(
      proof(selectedPage(), { bindings: [line, catalog] }).map(
        ({ field }) => field,
      ),
    ).toEqual(["brand", "category"]);
  });

  it("does not use a bare group reference as public listing proof", () => {
    const page = selectedPage({
      ...steel,
      brand: group.brand,
      isVariantOf: { "@id": url + "#group" },
    });
    const bindings = [{ ...binding, url: selectedUrl, sku: steel.sku }];
    expect(proof(page, { bindings })).toEqual([]);
  });

  it("holds a conflicting exact variant brand while retaining independent facts", () => {
    const page = document(
      { ...group, hasVariant: [blue, { ...steel, brand: "Synthetic Rival" }] },
      `<h1>${steel.name}</h1><p>Brand: Synthetic Rival</p><p>Category: Kettles</p><p>SKU: ${steel.sku}</p><p>Color: Steel</p>`,
      selectedUrl,
    );
    const bindings = [{ ...binding, url: selectedUrl, sku: steel.sku }];
    const facts = proof(page, { bindings });
    expect(facts.map(({ field }) => field)).toEqual([
      "category",
      "color",
      "identifier",
    ]);
  });

  it("rejects a conflicting GTIN anywhere in the structured family", () => {
    const page = defaultPage();
    const structured = page.structured!;
    expect(
      proof({
        ...page,
        structured: {
          ...structured,
          jsonLdProducts: structured.jsonLdProducts.map((listing, index) =>
            index === 0 ? { ...listing, gtinConflict: true } : listing,
          ),
        },
      }),
    ).toEqual([]);
  });

  it("rejects a conflicting selected variant beyond the structured discovery cap", () => {
    const bindings = [{ ...binding, url: selectedUrl, sku: steel.sku }];
    const unrelatedVariants = Array.from({ length: 12 }, (_, index) => ({
      "@type": "Product",
      name: `${groupName} - Variant ${index}`,
      sku: `KETTLE-${index}`,
    }));
    const selected = {
      ...steel,
      gtin14: "00036000291452",
      gtin12: "036000291452",
    };
    const valid = selectedPage({
      ...group,
      hasVariant: [
        { ...blue, gtin13: "4006381333931" },
        ...unrelatedVariants,
        selected,
      ],
    });
    expect(proof(valid, { bindings }).map(({ field }) => field)).toEqual([
      "brand",
      "category",
      "size",
      "color",
      "identifier",
    ]);
    const conflicting = selectedPage({
      ...group,
      hasVariant: [
        ...unrelatedVariants,
        { ...selected, gtin13: "4006381333931" },
      ],
    });
    expect(conflicting.structured?.jsonLdProducts).toHaveLength(12);
    expect(
      conflicting.structured?.jsonLdProducts.some(
        ({ gtinConflict }) => gtinConflict,
      ),
    ).toBe(false);
    expect(proof(conflicting, { bindings })).toEqual([]);
  });

  it("uses a registered GTIN to confirm the bound variant only when it is visibly selected", () => {
    const gtin = "00036000291452";
    const jsonLd = {
      ...group,
      hasVariant: [
        { ...blue, gtin13: "4006381333931" },
        { ...steel, gtin14: gtin },
      ],
    };
    const page = document(
      jsonLd,
      `<h1>${steel.name}</h1><p>Brand: Synthetic Works</p><p>Color: Steel</p><p>UPC: 036000291452</p>`,
      selectedUrl,
    );
    const target = {
      id: binding.productId,
      gtins: [gtin],
      name: steel.name,
      color: "Steel",
    };
    const bindings = [{ ...binding, url: selectedUrl }];
    expect(proof(page, { target, bindings })).toMatchObject([
      { field: "brand", proof: "product_family" },
      { field: "color", value: "Steel", proof: "exact_variant" },
    ]);
    expect(
      proof(page, {
        target,
        bindings: [{ ...binding, url: selectedUrl, sku: blue.sku }],
      }),
    ).toMatchObject([{ field: "brand", proof: "product_family" }]);
    expect(
      proof(page, { target: { ...target, gtins: ["012345678905"] }, bindings }),
    ).toEqual([]);
  });

  it("holds exact facts when the page prints several declared sibling barcodes", () => {
    const page = document(
      {
        ...group,
        hasVariant: [
          { ...blue, gtin13: "4006381333931" },
          { ...steel, gtin12: "036000291452" },
        ],
      },
      `<h1>${steel.name}</h1><p>Brand: Synthetic Works</p><p>SKU: KETTLE-STEEL</p><p>Size: 2 L</p><p>Color: Steel</p><p>GTIN: 036000291452 / 4006381333931</p>`,
      selectedUrl,
    );
    const bindings = [{ ...binding, url: selectedUrl, sku: steel.sku }];
    expect(
      proof(page, { bindings }).map(({ field, proof: basis }) => [
        field,
        basis,
      ]),
    ).toEqual([["brand", "product_family"]]);
    expect(
      proof(
        {
          ...page,
          markdown: page.markdown.replace("4006381333931", "012345678905"),
        },
        { bindings },
      ),
    ).toEqual([]);
  });

  it("reads individual family facts directly when the rendered default is another variant", () => {
    expect(proof(defaultPage())).toEqual([
      {
        field: "brand",
        value: "Synthetic Works",
        proof: "product_family",
        excerpt: "Brand: Synthetic Works",
        sourceUrl: url,
        observedAt,
      },
      {
        field: "model",
        value: "Trail 20",
        proof: "product_family",
        excerpt: "Model: Trail 20",
        sourceUrl: url,
        observedAt,
      },
    ]);
    expect(
      proof(defaultPage(), { quote: "Brand: Synthetic Works" }),
    ).toMatchObject([{ field: "brand", proof: "product_family" }]);
  });

  it("requires a unique independently held SKU before using the selected variant and issuing its identifier", () => {
    expect(proof(selectedPage()).map(({ field }) => field)).toEqual([
      "brand",
      "category",
    ]);
    const bindings = [{ ...binding, url: selectedUrl, sku: steel.sku }];
    expect(proof(selectedPage(), { bindings })).toMatchObject([
      { field: "brand", proof: "product_family" },
      { field: "category", proof: "product_family" },
      { field: "size", value: "2 L", proof: "exact_variant" },
      { field: "color", value: "Steel", proof: "exact_variant" },
      {
        field: "identifier",
        value: {
          source: binding.issuer,
          kind: "retailer_sku",
          externalId: steel.sku,
        },
        proof: "exact_variant",
      },
    ]);
    expect(
      proof(
        selectedPage({
          ...group,
          hasVariant: [...group.hasVariant, { ...blue, sku: steel.sku }],
        }),
        { bindings },
      ).map(({ field }) => field),
    ).toEqual(["brand", "category"]);
  });

  it.each([
    { localName: blue.name, lineName: blue.name },
    { localName: blue.name, lineName: steel.name },
    { localName: steel.name, lineName: blue.name },
  ])(
    "holds exact facts when $localName or $lineName identifies a sibling",
    ({ localName, lineName }) => {
      expect(
        proof(selectedPage(), {
          target: { id: binding.productId, gtins: [], name: localName },
          bindings: [
            { ...binding, lineName, url: selectedUrl, sku: steel.sku },
          ],
        }).map(({ field, proof: basis }) => [field, basis]),
      ).toEqual([
        ["brand", "product_family"],
        ["category", "product_family"],
      ]);
    },
  );

  it("holds exact facts when only the group model contradicts the stored model", () => {
    expect(
      proof(selectedPage(), {
        target: {
          id: binding.productId,
          gtins: [],
          name: steel.name,
          model: "Stored 30",
        },
        bindings: [{ ...binding, url: selectedUrl, sku: steel.sku }],
      }).map(({ field }) => field),
    ).toEqual(["brand", "category"]);
  });

  it("rejects title-only discovery but uses an accepted store SKU to link the family", () => {
    const loose = { ...binding, url: null };
    expect(proof(defaultPage(), { bindings: [] })).toEqual([]);
    expect(proof(defaultPage(), { bindings: [loose] })).toEqual([]);
    expect(
      proof(defaultPage(), { bindings: [{ ...loose, sku: steel.sku }] }),
    ).toMatchObject([{ field: "brand" }, { field: "model" }]);
  });

  it("rejects same-title discoveries from untrusted hosts and cross-listing redirects", () => {
    const page = defaultPage();
    expect(
      proof({ ...page, finalUrl: url.replace("store.", "other.") }),
    ).toEqual([]);
    expect(
      proof(
        { ...page, finalUrl: url.replace("/trail-kettle", "/other") },
        { requestedUrl: url },
      ),
    ).toEqual([]);
    expect(proof({ ...page, tier: "browser_run" })).toEqual([]);
    expect(
      proof(page, { bindings: [{ ...binding, productId: "other-product" }] }),
    ).toEqual([]);
    expect(
      publicProductListingUrl("https://store.example.com/orders/1234"),
    ).toBeNull();
    expect(publicProductListingUrl(`${url}?variant=20&email=a`)).toBeNull();
  });

  it("keeps the complete visible label and refuses prefix and ellipsis quotes", () => {
    const page = defaultPage();
    for (const quote of [
      "Brand: Synthetic",
      "Brand: Synthetic Works...",
      "Synthetic Works",
    ])
      expect(proof(page, { quote })).toEqual([]);
    const truncated = document(
      { ...group, brand: "Synthetic" },
      `<h1>${groupName}</h1><p>Brand: Synthetic Works</p>`,
      url,
    );
    expect(proof(truncated)).toEqual([]);
  });

  it("holds individual fields when one shared value conflicts or is absent from the page", () => {
    const page = document(
      { ...group, hasVariant: [blue, { ...steel, model: "Different model" }] },
      `<h1>${groupName}</h1><p>Brand: Synthetic Works</p><p>Model: Trail 20</p>`,
      url,
    );
    expect(proof(page)).toMatchObject([{ field: "brand" }]);
    expect(
      proof(
        document(
          group,
          `<h1>${groupName}</h1><p>Brand: Synthetic Works</p><p>Brand: Rival Works</p>`,
          url,
        ),
      ),
    ).toEqual([]);
  });

  it("rejects competing product graphs, unrelated offers and incompatible canonical links", () => {
    const markup = `<h1>${groupName}</h1><p>Brand: Synthetic Works</p>`;
    expect(proof(document([group, steel], markup, url))).toEqual([]);
    expect(
      proof(document({ "@type": "Offer", itemOffered: group }, markup, url)),
    ).toEqual([]);
    const page = defaultPage();
    expect(
      proof({
        ...page,
        structured: {
          ...page.structured!,
          canonicalUrl: `${url}/other`,
        },
      }),
    ).toEqual([]);
  });

  it("holds exact facts when visible options disagree with the selected structured variant", () => {
    const bindings = [{ ...binding, sku: steel.sku, url: selectedUrl }];
    const page = selectedPage();
    expect(
      proof(
        {
          ...page,
          markdown: page.markdown.replace("Color: Steel", "Color: Blue"),
        },
        { bindings },
      ).map(({ field, proof: basis }) => [field, basis]),
    ).toEqual([
      ["brand", "product_family"],
      ["category", "product_family"],
    ]);
  });

  it("refuses variant facts when the observed code belongs to the default or the selected URL has changed", () => {
    const bindings = [{ ...binding, sku: steel.sku, url: selectedUrl }];
    expect(
      proof(defaultPage(), { bindings, requestedUrl: selectedUrl }),
    ).toMatchObject([
      { field: "brand", proof: "product_family" },
      { field: "model", proof: "product_family" },
    ]);
    expect(
      proof(selectedPage(), {
        bindings,
        target: {
          id: binding.productId,
          gtins: [],
          name: steel.name,
          color: "Blue",
        },
      }).map(({ field }) => field),
    ).toEqual(["brand", "category"]);
  });
});
