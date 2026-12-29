import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { describe, expect, it } from "vite-plus/test";

import {
  exactListingFacts,
  orderedProductListing,
  orderVariantHints,
  productHistoryLead,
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
  it("takes only the exact history row and only forward pagination when it is absent", () => {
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
      ],
      visibleOrders: [{ orderId: "SYN-221", linkRef: "l2" }],
    });
    expect(productHistoryLead(first, history, "SYN-22", [history])).toEqual({
      kind: "history",
      url: history + "?page=2",
    });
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
    expect(productHistoryLead(matching, history, "SYN-22", [history])).toEqual({
      kind: "order",
      url: order,
    });
    matching.visibleOrders.push({ orderId: "SYN-22", linkRef: "l2" });
    expect(
      productHistoryLead(matching, history, "SYN-22", [history]),
    ).toBeNull();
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
    ).toEqual([]);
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
    expect(exactListingFacts(red, listing, accepted, sku, hints)).toEqual([]);
    const conflictingSku = page(listing, {
      text: proofText.replace("SKU: SKU-2", "SKU: SKU-9"),
      jsonLdSummary: JSON.stringify(node),
    });
    expect(exactListingFacts(conflictingSku, listing, accepted, sku)).toEqual(
      [],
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
    ).toEqual([]);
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
