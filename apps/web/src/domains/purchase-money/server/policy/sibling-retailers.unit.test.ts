import { describe, expect, it } from "vite-plus/test";

import {
  areSiblingRetailerVendors,
  isMoreSpecificSiblingVendor,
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
  });

  it("does not trust a look-alike host", () => {
    const lookalike = {
      website: "https://wholefoodsmarket.com.example.test",
      browserDomains: [],
    };
    expect(areSiblingRetailerVendors(amazon, lookalike)).toBe(false);
  });
});
