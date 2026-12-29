import {
  DEFAULT_PRODUCT_RATING_PROFILE,
  PRODUCT_RATING_PROFILES,
} from "@cubby/schemas/product-rating-profiles";
import { describe, expect, it } from "vite-plus/test";

import {
  matchProductFacts,
  rankKey,
  type RankableProduct,
} from "./product-rank";

const { wine } = PRODUCT_RATING_PROFILES;
const item = (
  id: string,
  vintage?: string,
  overrides: Partial<RankableProduct> = {},
): RankableProduct => ({
  id,
  name: "Synthetic Red",
  brandId: "maker",
  size: null,
  attributes: vintage ? { vintage } : {},
  ...overrides,
});

describe("shared ranks", () => {
  it("ignores bottle size and keeps years, NV and unknown apart", () => {
    const key = (product: RankableProduct) => rankKey(product, wine);
    const bottle = item("a", "2019", { size: "750 ml" });
    expect(
      key(item("b", "2019", { size: "1.5 L", name: "Synthétic  Red" })),
    ).toBe(key(bottle));
    const keys = [
      bottle,
      item("c", "2020"),
      item("d", "NV"),
      item("e"),
      item("f", "2019", { brandId: null }),
    ].map(key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("ranks every Product on its own without a profile", () => {
    const [a, b] = [item("a"), item("b")].map((product) =>
      rankKey(product, DEFAULT_PRODUCT_RATING_PROFILE),
    );
    expect(a).not.toBe(b);
  });
});

describe("matching stated facts", () => {
  const ids = (match: ReturnType<typeof matchProductFacts>) =>
    match.kind === "one"
      ? match.product.id
      : match.kind === "several"
        ? match.products.map(({ id }) => id)
        : null;
  const match = (products: RankableProduct[], facts: RankableProduct) =>
    ids(matchProductFacts(products, facts, wine));

  it("reuses the one Product every stated fact names", () => {
    expect(
      match([item("a", "2019"), item("b", "2020")], item("facts", "2019")),
    ).toBe("a");
    expect(match([item("a", "2019"), item("b")], item("facts", "2019"))).toBe(
      "a",
    );
  });

  it("asks when a year, brand or size is unknown on either side", () => {
    expect(match([item("a", "2019")], item("facts"))).toEqual(["a"]);
    expect(match([item("a")], item("facts", "2019"))).toEqual(["a"]);
    expect(
      match([item("a", "2019")], item("facts", "2019", { brandId: null })),
    ).toEqual(["a"]);
    expect(
      match([item("a", "2019")], item("facts", "2019", { size: "1.5 L" })),
    ).toEqual(["a"]);
    expect(
      match(
        [
          item("a", "2019", { size: "750 ml" }),
          item("b", "2019", { size: "1.5 L" }),
        ],
        item("facts", "2019"),
      ),
    ).toEqual(["a", "b"]);
  });

  it("rules out stated differences", () => {
    expect(match([item("a", "2019")], item("facts", "NV"))).toBeNull();
    expect(
      match([item("a", "2019")], item("facts", "2019", { brandId: "other" })),
    ).toBeNull();
    expect(
      match(
        [item("a", "2019")],
        item("facts", "2019", { name: "Other White" }),
      ),
    ).toBeNull();
    expect(
      match(
        [item("a", "2019", { size: "750ml" })],
        item("facts", "2019", { size: "750 ml" }),
      ),
    ).toBe("a");
  });
});
