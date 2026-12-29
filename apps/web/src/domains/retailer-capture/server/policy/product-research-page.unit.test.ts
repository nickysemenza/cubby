import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { browserJsonLdSummary } from "@cubby/schemas/values/browser-order";
import { describe, expect, it } from "vite-plus/test";

import {
  exactListingFacts,
  exactProductHistoryOrder,
  observedProductHistoryViews,
  orderedProductListing,
  orderVariantHints,
} from "./product-research-page";

const home = "https://store.example";
const history = home + "/orders";
const listing = home + "/products/kettle";
const order = home + "/orders/SYN-22";
const title = "Synthetic Trail Kettle";
const gtin = "00036000291452";
const observedAt = "2026-08-11T18:00:00.000Z";
const ordered = { title, color: "Steel", size: "2 L", sku: null, gtin: null };

function page(
  url: string,
  fields: Partial<BrowserCommandObservation> = {},
): BrowserCommandObservation {
  return {
    url,
    finalUrl: url,
    origin: home,
    title,
    kind: "product",
    headings: [title],
    text: "",
    tables: [],
    identifiers: {},
    links: [],
    images: [],
    challenge: { detected: false },
    truncated: false,
    observedAt,
    ...fields,
  };
}

const node = {
  "@type": "Product",
  name: title,
  brand: { name: "Synthetic Gear" },
  sku: "SKU-2",
  color: "Steel",
  size: "2 L",
  gtin14: gtin,
  model: "K-2",
};
const proofText = [
  "Brand: Synthetic Gear",
  "Color: Steel",
  "Size: 2 L",
  "UPC: 036000291452",
  "SKU: SKU-2",
  "Model: K-2",
].join("\n");

describe("Capture Product evidence", () => {
  it("takes only the exact history row and exposes verified history views", () => {
    const first = page(history, {
      kind: "order_list",
      links: [
        { ref: "l1", label: "Next", href: history + "?page=2", kind: "other" },
        {
          ref: "l2",
          label: "Order SYN-221",
          href: home + "/orders/SYN-221",
          kind: "order",
        },
        { ref: "l3", label: "Shop", href: listing, kind: "product" },
        {
          ref: "l5",
          label: "2024",
          href: history + "?timeFilter=year-2024",
          kind: "other",
        },
        {
          ref: "l8",
          label: "Next orders",
          href: history + "?startIndex=10",
          kind: "other",
        },
        {
          ref: "l6",
          label: "Other store",
          href: "https://other.example/orders?page=3",
          kind: "other",
        },
        {
          ref: "l7",
          label: "Change",
          href: history + "?page=3&action=cancel",
          kind: "other",
        },
      ],
      visibleOrders: [{ orderId: "SYN-221", linkRef: "l2" }],
    });
    expect(exactProductHistoryOrder(first, history, "SYN-22")).toBeUndefined();
    expect(observedProductHistoryViews(first, history, [history])).toEqual([
      { url: history + "?page=2", view: { page: "2" } },
      {
        url: history + "?timeFilter=year-2024",
        view: { timefilter: "year-2024" },
      },
      { url: history + "?startIndex=10", view: { startindex: "10" } },
    ]);
    expect(
      observedProductHistoryViews(first, history, [history + "?page=2"]),
    ).toHaveLength(2);
    expect(
      observedProductHistoryViews({ ...first, truncated: true }, history, []),
    ).toEqual([]);
    const matching = {
      ...first,
      visibleOrders: [{ orderId: "SYN-22", linkRef: "l4" }],
      links: [
        ...first.links,
        {
          ref: "l4",
          label: "Order SYN-22",
          href: order,
          kind: "order" as const,
        },
      ],
    };
    expect(exactProductHistoryOrder(matching, history, "SYN-22")).toBe(order);
    matching.visibleOrders.push({ orderId: "SYN-22", linkRef: "l2" });
    expect(exactProductHistoryOrder(matching, history, "SYN-22")).toBeNull();
  });

  it("requires a listing linked by only this purchased line on the same storefront", () => {
    const link = {
      ref: "1",
      label: title,
      href: listing,
      kind: "product" as const,
    };
    expect(
      orderedProductListing(page(order, { links: [link] }), title, [
        "Synthetic Mug",
      ]),
    ).toBe(listing);
    expect(
      orderedProductListing(page(order, { links: [link] }), title, [title]),
    ).toBeNull();
    const foreign = { ...link, href: "https://other.example/products/kettle" };
    expect(
      orderedProductListing(page(order, { links: [foreign] }), title, []),
    ).toBeNull();
  });

  it("holds default variant facts even when the page repeats the purchased color", () => {
    const observed = page(listing, {
      text: proofText,
      jsonLdSummary: JSON.stringify(node),
    });
    expect(exactListingFacts(observed, listing, ordered)).toEqual([
      {
        field: "brand",
        proof: "product_family",
        value: "Synthetic Gear",
        excerpt: "Brand: Synthetic Gear",
        sourceUrl: listing,
        observedAt,
      },
    ]);
    expect(
      exactListingFacts(observed, listing, { ...ordered, color: "Red" }),
    ).toEqual([
      expect.objectContaining({ field: "brand", proof: "product_family" }),
    ]);
    expect(
      exactListingFacts(observed, listing, {
        ...ordered,
        title: "Synthetic Rival Kettle",
      }),
    ).toEqual([]);
  });

  it("rejects malformed structured identity and contradicting listing addresses", () => {
    for (const claims of [
      { gtin12: "012345678905" },
      { gtin12: "invalid" },
      { url: "/products/other-kettle" },
      { url: { label: listing } },
      { isVariantOf: { "@type": "Offer", name: title } },
      {
        isVariantOf: {
          "@type": "ProductGroup",
          name: title,
          url: "/products/another-family",
        },
      },
    ]) {
      const observed = page(listing, {
        text: proofText,
        jsonLdSummary: JSON.stringify({ ...node, ...claims }),
      });
      expect(exactListingFacts(observed, listing, ordered)).toEqual([]);
    }
  });

  it("keeps visible group facts when Capture shows a declared sibling", () => {
    const group = {
      "@type": "ProductGroup",
      name: title,
      brand: node.brand,
      model: node.model,
      hasVariant: [
        node,
        {
          ...node,
          name: title + " – Red",
          color: "Red",
          gtin14: "00012345678905",
        },
      ],
    };
    const observed = page(listing, {
      text: proofText,
      jsonLdSummary: JSON.stringify(group),
    });
    const red = { ...ordered, color: "Red", gtin: "00012345678905" };
    expect(
      exactListingFacts(observed, listing, red).map(({ field, proof }) => [
        field,
        proof,
      ]),
    ).toEqual([
      ["brand", "product_family"],
      ["model", "product_family"],
    ]);
    expect(
      exactListingFacts(observed, listing, { ...red, gtin: "4006381333931" }),
    ).toEqual([]);
  });

  it.each([
    { "@type": "ProductGroup", productGroupID: "GROUP-2" },
    { "@id": listing + "#group" },
    listing + "#group",
    undefined, // Capture drops an object reduced to its type and @id.
    { name: title + " Family" },
    { "@type": "ProductGroup", name: title + " Family" },
  ])("proves the ordered Product when isVariantOf is %j", (isVariantOf) => {
    const observed = page(listing, {
      text: proofText + "\nCategory: Kettles",
      jsonLdSummary: browserJsonLdSummary(
        [{ ...node, category: "Kettles", isVariantOf }],
        false,
      ),
    });
    const sku = { sku: node.sku };
    expect(
      exactListingFacts(observed, listing, { ...ordered, ...sku }, sku),
    ).toEqual(
      expect.arrayContaining(
        ["brand", "category", "model", "color"].map((field) =>
          expect.objectContaining({ field, proof: "exact_variant" }),
        ),
      ),
    );
    expect(
      exactListingFacts(
        observed,
        listing,
        { ...ordered, ...sku, color: "Red" },
        sku,
      ),
    ).not.toContainEqual(expect.objectContaining({ proof: "exact_variant" }));
  });

  it("holds a conflicting exact variant brand while retaining independent facts", () => {
    const observed = page(listing, {
      text: proofText,
      jsonLdSummary: browserJsonLdSummary(
        [
          {
            ...node,
            isVariantOf: {
              "@type": "ProductGroup",
              name: title + " Family",
              brand: "Synthetic Rival",
            },
          },
        ],
        false,
      ),
    });
    const sku = { sku: node.sku };
    expect(
      exactListingFacts(observed, listing, { ...ordered, ...sku }, sku).map(
        ({ field }) => field,
      ),
    ).toEqual(["model", "size", "color", "identifier"]);
  });

  it("keeps only declared group facts when the heading and order match the family title", () => {
    const observed = page(listing, {
      text: proofText,
      jsonLdSummary: browserJsonLdSummary(
        [
          {
            ...node,
            name: title + " – Steel",
            isVariantOf: {
              "@type": "ProductGroup",
              name: title,
              brand: node.brand,
              model: node.model,
            },
          },
        ],
        false,
      ),
    });
    const sku = { sku: node.sku };
    expect(
      exactListingFacts(
        observed,
        listing,
        { ...ordered, ...sku },
        { ...sku, color: "Steel" },
      ).map(({ field, proof }) => [field, proof]),
    ).toEqual([
      ["brand", "product_family"],
      ["model", "product_family"],
    ]);
  });

  it("keeps a plain Product's corroborated brand and category without an ordered SKU", () => {
    const observed = page(listing, {
      text: proofText + "\nCategory: Kettles",
      jsonLdSummary: browserJsonLdSummary(
        [{ ...node, category: "Kettles" }],
        false,
      ),
    });
    expect(
      exactListingFacts(observed, listing, ordered).map(({ field, proof }) => [
        field,
        proof,
      ]),
    ).toEqual([
      ["brand", "product_family"],
      ["category", "product_family"],
    ]);
  });

  it("records only independently printed fields of one exact structured variant", () => {
    const observed = page(listing, {
      text: proofText,
      jsonLdSummary: JSON.stringify(node),
    });
    const facts = exactListingFacts(
      observed,
      listing,
      { ...ordered, sku: "SKU-2" },
      { sku: "SKU-2" },
    );
    expect(facts.map(({ field, proof }) => [field, proof])).toEqual(
      ["brand", "model", "size", "color", "identifier"].map((field) => [
        field,
        "exact_variant",
      ]),
    );
    expect(facts.at(-1)).toMatchObject({
      value: { source: "gtin", kind: "gtin_14", externalId: "036000291452" },
      excerpt: "UPC: 036000291452",
      sourceUrl: listing,
      observedAt,
    });
    const ambiguous = {
      ...observed,
      text: proofText + "\nColor: Copper",
      jsonLdSummary: JSON.stringify(node),
    };
    expect(
      exactListingFacts(ambiguous, listing, { ...ordered, sku: "SKU-2" }),
    ).not.toContainEqual(expect.objectContaining({ field: "color" }));
    expect(
      exactListingFacts(
        {
          ...observed,
          jsonLdSummary: JSON.stringify([
            node,
            { ...node, "@type": ["Product"], color: "Copper" },
          ]),
        },
        listing,
        { ...ordered, sku: "SKU-2" },
      ),
    ).toEqual([]);
  });

  it("holds an apparent SKU match when visible order or listing text contradicts it", () => {
    const hints = orderVariantHints(
      page(order, { text: title + "\nColor: Steel" }),
    );
    const red = page(listing, {
      text: proofText.replace("Color: Steel", "Color: Red"),
      jsonLdSummary: JSON.stringify({ ...node, color: "Red" }),
    });
    const sku = { sku: "SKU-2" };
    const accepted = { ...ordered, ...sku, color: null };
    const family = [
      expect.objectContaining({ field: "brand", proof: "product_family" }),
    ];
    expect(exactListingFacts(red, listing, accepted, sku, hints)).toEqual(
      family,
    );
    const conflictingSku = page(listing, {
      text: proofText.replace("SKU: SKU-2", "SKU: SKU-9"),
      jsonLdSummary: JSON.stringify(node),
    });
    expect(exactListingFacts(conflictingSku, listing, accepted, sku)).toEqual(
      family,
    );
  });

  it("holds a matching SKU when a visible UPC contradicts the order without a structured GTIN", () => {
    const structured = { ...node, gtin14: undefined };
    const sku = { sku: "SKU-2" };
    const expected = { ...ordered, ...sku, gtin };
    const observed = page(listing, {
      text: proofText.replace("036000291452", "012345678905"),
      jsonLdSummary: JSON.stringify(structured),
    });
    expect(exactListingFacts(observed, listing, expected, sku)).toEqual([]);
    expect(
      exactListingFacts(
        { ...observed, text: proofText },
        listing,
        expected,
        sku,
      ),
    ).toContainEqual(
      expect.objectContaining({ field: "model", proof: "exact_variant" }),
    );
  });

  it("requires a listing to agree with the Product’s confirmed variant when the order omits it", () => {
    const sku = { sku: "SKU-2" };
    const expected = { ...ordered, ...sku, color: null };
    const confirmed = { color: "Blue", size: null, gtins: [] };
    const red = page(listing, {
      text: proofText.replace("Color: Steel", "Color: Red"),
      jsonLdSummary: JSON.stringify({ ...node, color: "Red" }),
    });
    expect(
      exactListingFacts(red, listing, expected, sku, {}, confirmed),
    ).toEqual([
      expect.objectContaining({ field: "brand", proof: "product_family" }),
    ]);
    const unspecified = {
      ...red,
      text: proofText.replace("Color: Steel\n", ""),
      jsonLdSummary: JSON.stringify({ ...node, color: undefined }),
    };
    expect(
      exactListingFacts(unspecified, listing, expected, sku, {}, confirmed),
    ).not.toContainEqual(expect.objectContaining({ proof: "exact_variant" }));
    const blue = page(listing, {
      text: proofText.replace("Color: Steel", "Color: Blue"),
      jsonLdSummary: JSON.stringify({ ...node, color: "Blue" }),
    });
    expect(
      exactListingFacts(blue, listing, expected, sku, {}, confirmed),
    ).toContainEqual(expect.objectContaining({ field: "identifier" }));
  });
});
