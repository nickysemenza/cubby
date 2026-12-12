import { expect, it } from "vite-plus/test";

import { vendorPair } from "~/server/domains/vendor/policy/vendor-identity";

import { disambiguateShopSeller } from "./order-intake";

const seller = {
  id: "seller",
  name: "Example Seller Co",
  aliases: ["Example Seller"],
};
const brand = { id: "brand", name: "Example Brand", aliases: [] };
const rival = { id: "rival", name: "Example Seller Company", aliases: [] };
const noDecisions = new Set<string>();
const unused = new Set<string>();

it("prefers an exact alias over a punctuation-only match on a shared domain", () => {
  const similarBrand = { ...brand, name: "Example Seller." };
  expect(
    disambiguateShopSeller(
      " EXAMPLE SELLER ",
      [similarBrand, seller],
      unused,
      noDecisions,
    ),
  ).toBe(seller);
});

it("matches the seller after normalizing punctuation when the brand is unused", () => {
  expect(
    disambiguateShopSeller(
      "EXAMPLE SELLER, CO.",
      [brand, seller],
      new Set([seller.id]),
      noDecisions,
    ),
  ).toBe(seller);
});

it("requires an explicit distinct decision for every purchase-bearing rival", () => {
  const matches = [brand, seller, rival];
  const distinctSellerAndRival = new Set([
    vendorPair(seller.id, rival.id).join("|"),
  ]);
  const used = new Set([seller.id, rival.id]);
  expect(
    disambiguateShopSeller(seller.name, matches, used, noDecisions),
  ).toBeNull();
  expect(
    disambiguateShopSeller(seller.name, matches, used, distinctSellerAndRival),
  ).toBe(seller);
  expect(
    disambiguateShopSeller(
      seller.name,
      matches,
      new Set([...used, brand.id]),
      distinctSellerAndRival,
    ),
  ).toBeNull();
});

it.each([
  ["no seller name matches", "Other Seller", [seller, brand]],
  [
    "more than one exact name matches",
    seller.name,
    [seller, { ...rival, aliases: [seller.name] }],
  ],
  [
    "more than one normalized name matches",
    `${seller.name},`,
    [seller, { ...rival, aliases: [`${seller.name}.`] }],
  ],
])("refuses to choose when %s", (_reason, name, matches) => {
  expect(disambiguateShopSeller(name, matches, unused, noDecisions)).toBeNull();
});
