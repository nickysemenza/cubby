import { describe, expect, it } from "vite-plus/test";

import {
  comparableUnitPrice,
  isEnergyMapping,
  siblingPriceVerdict,
  type StoredMapping,
  wholeMappingVerdict,
  type WholeMappingProduct,
} from "./food-mapping-signals";

const map = (a: [number, string], b: [number, string]): StoredMapping => ({
  a: { value: a[0], unit: a[1] },
  b: { value: b[0], unit: b[1] },
});

const product = (
  mappings: StoredMapping[],
  overrides: Partial<WholeMappingProduct> = {},
): WholeMappingProduct => ({
  mappings,
  categoryPath: null,
  branded: false,
  hasLabelNutrition: false,
  ...overrides,
});

describe("wholeMappingVerdict", () => {
  it("is none without a whole mapping", () => {
    expect(wholeMappingVerdict(product([map([1, "each"], [28, "g"])]))).toBe(
      "none",
    );
  });

  it("keeps fresh produce whole mappings", () => {
    for (const [grams, path] of [
      [150, "produce / vegetables"],
      [120, "food / fresh fruit"],
      [60, "produce"],
    ] as const)
      expect(
        wholeMappingVerdict(
          product([map([1, "whole"], [grams, "g"])], {
            categoryPath: path,
            branded: true,
          }),
        ),
      ).toBe("fresh");
  });

  it("keeps an unbranded, uncategorized whole as fresh", () => {
    expect(wholeMappingVerdict(product([map([1, "whole"], [150, "g"])]))).toBe(
      "fresh",
    );
  });

  it("keeps a light whole (one leaf or clove) on a packaged product", () => {
    expect(
      wholeMappingVerdict(
        product([map([1, "whole"], [0.2, "g"])], {
          categoryPath: "pantry / spices & seasonings",
          branded: true,
        }),
      ),
    ).toBe("fresh");
  });

  it("flags a spice jar mapped as whole", () => {
    expect(
      wholeMappingVerdict(
        product([map([28, "g"], [1, "Whole"])], {
          categoryPath: "pantry / spices & seasonings",
        }),
      ),
    ).toBe("package");
  });

  it("flags a whole mapped to a volume on a labelled product", () => {
    expect(
      wholeMappingVerdict(
        product([map([1, "whole"], [12, "fl oz"])], {
          hasLabelNutrition: true,
        }),
      ),
    ).toBe("package");
  });

  it("flags a whole alongside a package each mapping", () => {
    expect(
      wholeMappingVerdict(
        product([map([1, "whole"], [400, "g"]), map([1, "each"], [400, "g"])]),
      ),
    ).toBe("package");
  });

  it("treats a branded heavy whole without a category as packaged", () => {
    expect(
      wholeMappingVerdict(
        product([map([1, "whole"], [2, "oz"])], { branded: true }),
      ),
    ).toBe("package");
  });
});

describe("isEnergyMapping", () => {
  it("matches every calorie spelling on either side", () => {
    expect(isEnergyMapping(map([1, "g"], [0.0001, "kcal"]))).toBe(true);
    expect(isEnergyMapping(map([250, "calories"], [100, "g"]))).toBe(true);
    expect(isEnergyMapping(map([1, "serving"], [90, "cal"]))).toBe(true);
  });

  it("ignores mass, volume and count mappings", () => {
    expect(isEnergyMapping(map([1, "cup"], [240, "g"]))).toBe(false);
    expect(isEnergyMapping(map([1, "each"], [28, "g"]))).toBe(false);
  });
});

describe("siblingPriceVerdict", () => {
  it("needs two comparable prices on one basis", () => {
    expect(siblingPriceVerdict([])).toBe("insufficient");
    expect(
      siblingPriceVerdict([
        { productId: "a", basis: "g", price: 0.01 },
        { productId: "b", basis: "ml", price: 0.5 },
      ]),
    ).toBe("insufficient");
  });

  it("accepts a spread within 5x", () => {
    expect(
      siblingPriceVerdict([
        { productId: "a", basis: "g", price: 0.01 },
        { productId: "b", basis: "g", price: 0.05 },
      ]),
    ).toBe("consistent");
  });

  it("flags a spread wider than 5x", () => {
    expect(
      siblingPriceVerdict([
        { productId: "fresh", basis: "g", price: 0.008 },
        { productId: "dip", basis: "g", price: 0.06 },
        { productId: "other", basis: "g", price: 0.01 },
      ]),
    ).toBe("outlier");
  });
});

describe("comparableUnitPrice", () => {
  it("prefers per gram, then per milliliter from fluid ounces", () => {
    expect(
      comparableUnitPrice("a", {
        natural: { unit: "oz", price: 0.28 },
        perGram: 0.01,
      }),
    ).toEqual({ productId: "a", basis: "g", price: 0.01 });
    expect(
      comparableUnitPrice("b", {
        natural: { unit: "fl oz", price: 0.295735 },
        perGram: null,
      }),
    ).toEqual({ productId: "b", basis: "ml", price: expect.closeTo(0.01, 6) });
    expect(
      comparableUnitPrice("c", {
        natural: { unit: "each", price: 3 },
        perGram: null,
      }),
    ).toBeNull();
  });
});
