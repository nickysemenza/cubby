import { describe, expect, it } from "vite-plus/test";

import {
  areSiblingRetailerVendors,
  hasExplicitAmazonMailEvidence,
  hasExplicitAmazonSubstoreMerchant,
  isLessSpecificSiblingVendor,
  isMoreSpecificSiblingVendor,
  siblingDomainFromMailEvidence,
  siblingDomainFromMerchantName,
  siblingDomainFromPageEvidence,
  siblingRetailerDomains,
} from "./sibling-retailers";

// Synthetic Vendors: only their recorded domains matter.
const amazon = { website: "https://www.amazon.com", browserDomains: [] };
const grocery = {
  website: null,
  browserDomains: ["www.wholefoodsmarket.com"],
};
const unrelated = { website: "https://shop.example.test", browserDomains: [] };

describe("sibling retailers", () => {
  it("pairs Amazon and Whole Foods Market and nothing else", () => {
    expect(areSiblingRetailerVendors(amazon, grocery)).toBe(true);
    expect(areSiblingRetailerVendors(grocery, amazon)).toBe(true);
    expect(areSiblingRetailerVendors(amazon, amazon)).toBe(false);
    expect(areSiblingRetailerVendors(amazon, unrelated)).toBe(false);
    expect(siblingRetailerDomains(unrelated)).toEqual([]);
    expect(siblingRetailerDomains(amazon)).toEqual(["wholefoodsmarket.com"]);
    expect(siblingRetailerDomains(grocery)).toEqual(["amazon.com"]);
  });

  it("moves an order toward Whole Foods Market, never back", () => {
    expect(isMoreSpecificSiblingVendor(grocery, amazon)).toBe(true);
    expect(isMoreSpecificSiblingVendor(amazon, grocery)).toBe(false);
    expect(isMoreSpecificSiblingVendor(grocery, unrelated)).toBe(false);
    expect(isLessSpecificSiblingVendor(amazon)).toBe(true);
    expect(isLessSpecificSiblingVendor(grocery)).toBe(false);
    expect(isLessSpecificSiblingVendor(unrelated)).toBe(false);
  });

  it("does not trust a look-alike host", () => {
    const lookalike = {
      website: "https://wholefoodsmarket.com.example.test",
      browserDomains: [],
    };
    expect(areSiblingRetailerVendors(amazon, lookalike)).toBe(false);
  });

  describe("siblingDomainFromMailEvidence", () => {
    it("proves Whole Foods Market from subject, seller footer, or a wrapped detail URL", () => {
      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Your Whole Foods Market order has been received",
            text: "Order Details: 111-0000001-0000001",
            links: [
              "https://www.amazon.com/gp/r.html?U=https%3A%2F%2Fwww.amazon.com%2Falm%2Fstorefront%3FalmBrandId%3DVUZHIFdob2xlIEZvb2Rz",
            ],
          },
          amazon,
        ),
      ).toBe("wholefoodsmarket.com");

      const detailUrl =
        "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000001-0000001&almBrandId=VUZHIFdob2xlIEZvb2Rz";
      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Order update",
            text: "",
            links: [
              `https://www.amazon.com/gp/r.html?U=${encodeURIComponent(detailUrl)}`,
            ],
          },
          amazon,
        ),
      ).toBe("wholefoodsmarket.com");

      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Your Whole Foods Market pickup order is ready!",
            text: "Take care, Whole Foods Market",
          },
          amazon,
        ),
      ).toBe("wholefoodsmarket.com");

      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Order update",
            text: "For questions about your Whole Foods Market order, contact support.",
          },
          amazon,
        ),
      ).toBe("wholefoodsmarket.com");

      // ALM brand id counts ONLY when carried directly on a grocery order-detail URL.
      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Order update",
            text: "View your order",
            links: [
              "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000001-0000001&almBrandId=VUZHIFdob2xlIEZvb2Rz",
            ],
          },
          amazon,
        ),
      ).toBe("wholefoodsmarket.com");

      // Promotional ALM banner must NOT stitch together with another order's grocery-detail link.
      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Your Amazon.com order has shipped",
            text: "Shop groceries on Amazon",
            links: [
              "https://www.amazon.com/alm/storefront?almBrandId=VUZHIFdob2xlIEZvb2Rz",
              "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000001-0000002",
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // A grocery-detail link for a DIFFERENT order must not prove WFM when orderId is supplied.
      expect(
        siblingDomainFromMailEvidence(
          {
            orderId: "111-0000001-0000001",
            subject: "Order update",
            text: "View your order",
            links: [
              "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000001-0000002&almBrandId=VUZHIFdob2xlIEZvb2Rz",
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // A URL carrying both WFM and Amazon Fresh almBrandId params must fail closed.
      expect(
        siblingDomainFromMailEvidence(
          {
            orderId: "111-0000001-0000001",
            subject: "Order update",
            text: "View your order",
            links: [
              "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000001-0000001&almBrandId=VUZHIFdob2xlIEZvb2Rz&almBrandId=QW1hem9uIEZyZXNo",
            ],
          },
          amazon,
        ),
      ).toBeNull();
    });

    it("keeps ordinary Amazon orders with 365-brand items and Amazon Fresh under Amazon", () => {
      expect(
        siblingDomainFromMailEvidence(
          {
            subject:
              'Ordered: "365 by Whole Foods Market, Oats" and 2 more items',
            text: "365 by Whole Foods Market, Organic Oats $4.99\nAmazon.com",
          },
          amazon,
        ),
      ).toBeNull();

      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Your Amazon Fresh order has been received",
            text: "Take care, Amazon Fresh",
            links: [
              "https://www.amazon.com/alm/storefront/fresh?almBrandId=QW1hem9uIEZyZXNo",
            ],
          },
          amazon,
        ),
      ).toBeNull();
    });

    it("fails closed on conflicting Whole Foods Market and Amazon Fresh seller signals", () => {
      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Your Whole Foods Market order has been received",
            text: "Take care, Amazon Fresh",
          },
          amazon,
        ),
      ).toBeNull();
    });

    it("ignores non-Amazon hosts and never promotes from a non-parent Vendor", () => {
      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Order update",
            text: "",
            links: [
              "https://evil.example.test/uff/your-account/order-details?orderID=111-0000001-0000001&almBrandId=VUZHIFdob2xlIEZvb2Rz",
            ],
          },
          amazon,
        ),
      ).toBeNull();

      expect(
        siblingDomainFromMailEvidence(
          {
            subject: "Your Whole Foods Market order has been received",
            text: "Take care, Whole Foods Market",
          },
          grocery,
        ),
      ).toBeNull();
    });

    it("requires explicit Amazon seller evidence for shared-sender Amazon attribution", () => {
      expect(
        hasExplicitAmazonMailEvidence({
          subject: 'Delivered: "365 by Whole Foods Market, Oats"',
          text: "Your Amazon.com order was delivered.",
        }),
      ).toBe(true);
      expect(
        hasExplicitAmazonMailEvidence({
          subject: "Your Amazon Fresh order has been delivered",
          text: "Take care, Amazon Fresh",
        }),
      ).toBe(true);
      expect(
        hasExplicitAmazonMailEvidence({
          subject: "Your Whole Foods Market order has been received",
          text: "Amazon.com",
        }),
      ).toBe(false);
      expect(
        hasExplicitAmazonMailEvidence({
          subject: "Notification",
          text: "Hello there, your update is ready.",
        }),
      ).toBe(false);
    });
  });

  describe("siblingDomainFromPageEvidence", () => {
    it.each([
      { headings: ["Whole Foods Market delivery"], text: "Order Details" },
      { headings: ["Order Details"], text: "Whole Foods Market delivery" },
    ])(
      "proves Whole Foods Market from a detail page via $headings / $text",
      ({ headings, text }) => {
        expect(
          siblingDomainFromPageEvidence(
            {
              orderId: "111-0000001-0000001",
              pages: [
                {
                  finalUrl:
                    "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000001-0000001",
                  headings,
                  text: `${text}\nOrder #: 111-0000001-0000001\nItems in your order`,
                },
                {
                  finalUrl:
                    "https://www.amazon.com/uff/your-account/order-details/printable?orderID=111-0000001-0000001",
                  headings: ["Order Details", "Order summary"],
                  text: "Order Details\nOrder #: 111-0000001-0000001\nItems in your order",
                },
              ],
            },
            amazon,
          ),
        ).toBe("wholefoodsmarket.com");
      },
    );

    it("rejects multi-order history pages, Amazon Counter pickups, Amazon Fresh, and other orders", () => {
      // Multi-order history list page must never prove a single order's seller.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000001-0000001",
            pages: [
              {
                finalUrl: "https://www.amazon.com/your-orders/orders?page=1",
                headings: ["Your Orders", "Whole Foods Market delivery"],
                text: "Order # 111-0000001-0000001\nWhole Foods Market delivery",
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // Ordinary Amazon order shipped to Amazon Counter at Whole Foods Market.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000002-0000002",
            pages: [
              {
                finalUrl:
                  "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000002-0000002",
                headings: ["Order Details"],
                text: "Order Details\nShip to\nAmazon Counter at Whole Foods Market\nOrder #: 111-0000002-0000002\nItems Ordered\nSynthetic Desk Computer",
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // Amazon Fresh order detail page.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000003-0000003",
            pages: [
              {
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000003-0000003",
                headings: ["Whole Foods Market delivery", "Order summary"],
                text: "Order Details\nAmazon Fresh delivery\nOrder #: 111-0000003-0000003\nItems in your order\n365 by Whole Foods Market Beans",
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // Different order's page in the same Run, even if body text mentions the target order id.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000004-0000004",
            pages: [
              {
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details?orderID=111-9999999-9999999",
                headings: ["Whole Foods Market delivery"],
                text: "Order Details\nWhole Foods Market delivery\nOrder #: 111-9999999-9999999\nRelated order 111-0000004-0000004",
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();

      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000004-0000004",
            pages: [
              {
                url: "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000004-0000004",
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details",
                headings: ["Whole Foods Market delivery"],
                text: "Order #: 111-9999999-9999999",
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // Conflicting original vs final URL order IDs, conflicting spellings, or duplicate orderID params must fail closed.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000004-0000004",
            pages: [
              {
                url: "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000004-0000004",
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details?orderID=111-9999999-9999999",
                headings: ["Whole Foods Market delivery"],
              },
              {
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000004-0000004&orderId=111-9999999-9999999",
                headings: ["Whole Foods Market delivery"],
              },
              {
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000004-0000004&orderID=111-9999999-9999999",
                headings: ["Whole Foods Market delivery"],
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // Product heading or heading after items boundary must never prove Whole Foods Market.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000005-0000005",
            pages: [
              {
                finalUrl:
                  "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000005-0000005",
                headings: [
                  "Order Details",
                  "Whole Foods Market - Synthetic Oats",
                  "Items Ordered",
                  "Whole Foods Market delivery",
                ],
                text: "Order Details\nOrder #: 111-0000005-0000005\nItems Ordered\nWhole Foods Market - Synthetic Oats",
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();

      // Without a URL orderID parameter, valid header lines like "Order Details"
      // and "Order placed ..." must not pollute headerIds alongside the real order number.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000007-0000007",
            pages: [
              {
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details",
                headings: ["Whole Foods Market delivery"],
                text: "Order Details\nOrder placed January 5, 2026\nWhole Foods Market delivery\nOrder #: 111-0000007-0000007\nItems in your order\nSynthetic Apples",
              },
            ],
          },
          amazon,
        ),
      ).toBe("wholefoodsmarket.com");

      // Without a URL orderID parameter, a footer/related-order mention after
      // the items boundary must never prove Whole Foods Market for another order.
      expect(
        siblingDomainFromPageEvidence(
          {
            orderId: "111-0000006-0000006",
            pages: [
              {
                finalUrl:
                  "https://www.amazon.com/uff/your-account/order-details",
                headings: ["Whole Foods Market delivery"],
                text: "Order Details\nWhole Foods Market delivery\nOrder #: 111-8888888-8888888\nItems in your order\nRelated order 111-0000006-0000006",
              },
            ],
          },
          amazon,
        ),
      ).toBeNull();
    });
  });

  describe("siblingDomainFromMerchantName", () => {
    it("matches Whole Foods Market merchant names and excludes 365-brand and Amazon Fresh", () => {
      expect(siblingDomainFromMerchantName("Whole Foods Market", amazon)).toBe(
        "wholefoodsmarket.com",
      );
      expect(
        siblingDomainFromMerchantName("Whole Foods Market - Midtown", amazon),
      ).toBe("wholefoodsmarket.com");
      expect(siblingDomainFromMerchantName("Whole Foods", amazon)).toBe(
        "wholefoodsmarket.com",
      );
      expect(
        siblingDomainFromMerchantName("365 by Whole Foods Market", amazon),
      ).toBeNull();
      expect(siblingDomainFromMerchantName("Amazon Fresh", amazon)).toBeNull();
      expect(siblingDomainFromMerchantName("Amazon", amazon)).toBeNull();
      expect(hasExplicitAmazonSubstoreMerchant("Amazon Fresh")).toBe(true);
      expect(hasExplicitAmazonSubstoreMerchant("Whole Foods Market")).toBe(
        false,
      );
    });
  });
});
