import { describe, expect, it } from "vite-plus/test";

import { vendorDomainsOf } from "./browser-policy";
import {
  claimsWholeHost,
  ownStoreDomain,
  resolveVendorCandidates,
} from "./domain-scope";
import { storeFromMarkup } from "./store-name";

// Every domain and merchant name here is synthetic.
describe("ownStoreDomain", () => {
  it.each([
    ["acme.test", "acme.test"],
    ["www.acme.test", "acme.test"],
    ["shop.acme-goods.test", "acme-goods.test"],
    ["https://www.northwind.co.uk/products/1", "northwind.co.uk"],
  ])("accepts own merchant host %s as %s", (host, expected) => {
    expect(ownStoreDomain(host)).toBe(expected);
  });

  it.each([
    "",
    "not a host",
    "localhost",
    "co.uk",
    "127.0.0.1",
    "user:pass@acme.test",
    // Marketplaces (single and multi-country)
    "ebay.com",
    "ebay.co.uk",
    "www.ebay.de",
    "amazon.com",
    "www.amazon.co.jp",
    "amazon.de",
    "www.etsy.com",
    "etsy.co.uk",
    "aliexpress.com",
    "fr.aliexpress.com",
    "aliexpress.us",
    "reverb.com",
    "www.reverb.com",
    "depop.com",
    "abebooks.com",
    "www.walmart.com",
    "shop.poshmark.com",
    "mercari.com",
    "faire.com",
    // Shared commerce and tenant-hosting platforms (bare and tenant)
    "myshopify.com",
    "acme.myshopify.com",
    "shopbase.com",
    "acme.shopbase.com",
    "company.site",
    "acme.company.site",
    "square.site",
    "acme.square.site",
    "pages.dev",
    "acme.pages.dev",
    "github.io",
    "acme.github.io",
    "vercel.app",
    "acme.vercel.app",
    "substack.com",
    "acme.substack.com",
    "shopify.com",
    "gumroad.com",
    "amazonaws.com",
  ])("refuses %j", (host) => {
    expect(ownStoreDomain(host)).toBeNull();
  });
});

describe("storeFromMarkup", () => {
  it("matches Product brand directly and keeps the page's spelling", () => {
    const jsonLd = [
      {
        "@type": "Product",
        name: "Synthetic kettle",
        brand: { "@type": "Brand", name: "Acme Goods" },
      },
    ];
    expect(storeFromMarkup(jsonLd, "shop.acme-goods.test")).toEqual({
      name: "Acme Goods",
      domain: "acme-goods.test",
    });
  });

  it("reads the brand a ProductGroup holds for its variants", () => {
    const jsonLd = [
      {
        "@type": "ProductGroup",
        name: "Synthetic printer bundle",
        brand: { "@type": "Brand", name: "Acme Goods" },
        hasVariant: [
          {
            "@type": "Product",
            name: "Synthetic printer bundle",
            sku: "SYN-1",
            offers: { "@type": "Offer", price: 49, priceCurrency: "USD" },
          },
        ],
      },
    ];
    expect(storeFromMarkup(jsonLd, "acme-goods.test")).toEqual({
      name: "Acme Goods",
      domain: "acme-goods.test",
    });
    expect(storeFromMarkup(jsonLd, "other-shop.test")).toBeNull();
  });

  it("checks Product brand, then Offer seller, then Organization / WebSite / OnlineStore", () => {
    const fromOffer = [
      {
        "@type": "Product",
        name: "Synthetic shoes",
        brand: "Other Maker",
        offers: {
          "@type": "Offer",
          seller: { "@type": "Organization", name: "Northwind Outfitters" },
        },
      },
      {
        "@type": "WebSite",
        name: "NORTHWIND OUTFITTERS",
      },
    ];
    expect(storeFromMarkup(fromOffer, "northwind-outfitters.test")).toEqual({
      name: "Northwind Outfitters",
      domain: "northwind-outfitters.test",
    });

    const fromOnlineStore = [
      {
        "@graph": [
          {
            "@type": "Product",
            name: "Synthetic kettle",
            brand: "Third Party",
            offers: {
              "@type": "AggregateOffer",
              seller: "Another Seller",
            },
          },
          {
            "@type": "https://schema.org/OnlineStore",
            name: "Bramble Supply",
          },
        ],
      },
    ];
    expect(storeFromMarkup(fromOnlineStore, "www.bramblesupply.test")).toEqual({
      name: "Bramble Supply",
      domain: "bramblesupply.test",
    });
  });

  it("prefers a direct match over a stripped earlier candidate", () => {
    const jsonLd = [
      {
        "@type": "Product",
        brand: "Acme Official Store",
      },
      {
        "@type": "Organization",
        name: "ACME",
      },
    ];
    expect(storeFromMarkup(jsonLd, "acme.test")).toEqual({
      name: "ACME",
      domain: "acme.test",
    });
  });

  it.each([
    "Acme Shop",
    "Acme Store",
    "Acme Official",
    "Acme Online",
    "Acme Official Online Store",
    "Acme - Official Store",
    "Acme | Online Store",
    "Acme, Inc.",
    "Acme LLC",
    "Acme L.L.C.",
    "Acme Ltd.",
    "Acme Co.",
    "Acme Corp.",
    "Acme Co., Ltd.",
    "Acme Store, Inc.",
  ])("drops trailing generic words from %j", (rawName) => {
    const jsonLd = [{ "@type": "WebSite", name: rawName }];
    expect(storeFromMarkup(jsonLd, "acme.test")).toEqual({
      name: "Acme",
      domain: "acme.test",
    });
  });

  it("keeps trailing generic words when they are part of the domain itself", () => {
    expect(
      storeFromMarkup(
        [{ "@type": "WebSite", name: "Acme Shop" }],
        "acmeshop.test",
      ),
    ).toEqual({
      name: "Acme Shop",
      domain: "acmeshop.test",
    });

    expect(
      storeFromMarkup(
        [{ "@type": "Organization", name: "Acme Co. Official Store" }],
        "acmeco.test",
      ),
    ).toEqual({
      name: "Acme Co",
      domain: "acmeco.test",
    });
  });

  it("does not strip word-internal suffixes or fall back to the domain label", () => {
    expect(
      storeFromMarkup([{ "@type": "WebSite", name: "Disco" }], "dis.test"),
    ).toBeNull();
    expect(
      storeFromMarkup(
        [{ "@type": "Product", name: "Synthetic widget", brand: "Other" }],
        "acme.test",
      ),
    ).toBeNull();
    expect(storeFromMarkup(undefined, "acme.test")).toBeNull();
    expect(storeFromMarkup([], "acme.test")).toBeNull();
  });

  it("returns null on marketplaces and hosted storefronts", () => {
    expect(
      storeFromMarkup(
        [{ "@type": "Organization", name: "Acme" }],
        "acme.myshopify.com",
      ),
    ).toBeNull();
    expect(
      storeFromMarkup(
        [{ "@type": "Organization", name: "Etsy" }],
        "www.etsy.com",
      ),
    ).toBeNull();
  });

  it("bounds untrusted candidate lengths and rejects control characters", () => {
    expect(
      storeFromMarkup(
        [{ "@type": "Organization", name: `Acme${"!".repeat(90)}` }],
        "acme.test",
      ),
    ).toBeNull();
    expect(
      storeFromMarkup(
        [{ "@type": "Organization", name: `Acme${" Store".repeat(30)}` }],
        "acme.test",
      ),
    ).toBeNull();
    expect(
      storeFromMarkup(
        [{ "@type": "Organization", name: "Acme\u0000" }],
        "acme.test",
      ),
    ).toBeNull();
  });
});

describe("claimsWholeHost and healing scope", () => {
  it.each([
    ["https://www.bigstore.example/", [], "shop.bigstore.example", true],
    [null, ["bigstore.example"], "www.bigstore.example", true],
    // A brand sub-path Vendor never speaks for the whole host...
    ["https://www.bigstore.example/brands/x", [], "bigstore.example", false],
    // ...unless it also records the site as its own.
    [
      "https://shop.bigstore.example/us",
      ["bigstore.example"],
      "shop.bigstore.example",
      true,
    ],
    ["https://other.example/", [], "bigstore.example", false],
  ])("website %j with domains %j on %s is %s", (website, own, host, claims) => {
    expect(
      claimsWholeHost(host, {
        website,
        explicitDomains: own,
        domains: vendorDomainsOf({ website, browserDomains: own }),
      }),
    ).toBe(claims);
  });

  it.each([
    "abebooks.co.uk",
    "walmart.ca",
    "poshmark.ca",
    "vinted.fr",
    "stockx.com",
    "rakuten.co.jp",
    "alibaba.com",
    "ebay.co.uk",
  ])("never treats the marketplace site %s as one store", (host) => {
    expect(ownStoreDomain(host)).toBeNull();
  });

  it("still resolves already-recorded Vendors on excluded marketplaces", () => {
    const existing = [
      {
        id: "market",
        domains: ["walmart.com", "ebay.co.uk", "reverb.com"],
        website: "https://www.walmart.com/",
      },
    ];
    expect(
      resolveVendorCandidates("www.walmart.com", existing).candidates,
    ).toEqual(existing);
    expect(
      resolveVendorCandidates("www.ebay.co.uk", existing).candidates,
    ).toEqual(existing);
    expect(resolveVendorCandidates("reverb.com", existing).candidates).toEqual(
      existing,
    );
  });
});
