import { describe, expect, it } from "vite-plus/test";

import { purchasedWeightLb } from "./purchased-weight";

const line = {
  name: "Sample item",
  notes: null,
  productQuantity: null,
  productQuantityUnit: null,
  size: null,
};

describe("purchasedWeightLb", () => {
  it("prefers the explicit weight unit over the receipt text and pack size", () => {
    expect(
      purchasedWeightLb({
        ...line,
        name: "Sample item (2 lb)",
        notes: "3 lb @ $5.00/lb",
        productQuantity: 12,
        productQuantityUnit: "oz",
        size: "4 lb",
      }),
    ).toBe(0.75);
  });

  it("uses receipt weight as the total for the line", () => {
    expect(
      purchasedWeightLb({
        ...line,
        notes: "0.85 lb @ $7.25/lb",
        productQuantity: 3,
        size: "2 lb",
      }),
    ).toBeCloseTo(0.85);
  });

  it("reads a packless vendor line with a measured suffix and no stored quantity", () => {
    expect(purchasedWeightLb({ ...line, name: "Sample item (0.68 lb)" })).toBe(
      0.68,
    );
  });

  it.each([
    ["Sample item (1.42 lb)", 1.42, 1.42],
    ["Sample item (12 oz.)", 12, 0.75],
    ["Sample item (1 1/2 lbs)", 1.5, 1.5],
  ])(
    "uses a receipt suffix corroborated by the stored quantity for %s",
    (name, productQuantity, total) => {
      expect(purchasedWeightLb({ ...line, name, productQuantity })).toBe(total);
    },
  );

  it.each([
    ["12 oz", 1.5],
    ["1.25 lb, 3-count", 7.5],
    ["1/4 lb Patty, 11-count", 5.5],
    ["3 lb total, 8-count", 6],
  ])("multiplies two purchased packs of %s", (size, total) => {
    expect(purchasedWeightLb({ ...line, productQuantity: 2, size })).toBe(
      total,
    );
  });

  it.each([
    ["Sample item (12 oz)", "12 oz", 1.5],
    ["Sample item (12 oz)", "340 g", 1.499_14],
    ["Sample item (4 oz)", "4 oz, 3-count", 1.5],
    ["Sample item (12 oz)", "4 oz, 3-count", 1.5],
    ["Sample item (1.42 lb)", "12 oz", 1.5],
  ])("uses the verified size for two packs of %s", (name, size, total) => {
    expect(
      purchasedWeightLb({ ...line, name, productQuantity: 2, size }),
    ).toBeCloseTo(total, 5);
  });

  it.each([
    { productQuantity: 2, name: "Sample item, 2 lb" },
    { productQuantity: 0.75, size: "2 lb" },
    { productQuantity: 2, size: "1/3" },
    { productQuantity: 2, size: "1–2 lb" },
    { productQuantity: 2, size: "12 fl oz" },
    { productQuantity: 2, productQuantityUnit: "ml", size: "2 lb" },
    { name: "Sample item (1 lb)", productQuantity: 3 },
    { name: "Sample item (1 lb)", size: "1 lb" },
    { name: "Sample item (1 lb)", size: "unknown size" },
    { name: "Sample item (1 lb)", size: "unknown size", productQuantity: 1 },
    { name: "Sample item (1 lb)", productQuantity: 0.75, size: "1 lb" },
    {
      name: "Sample item (1 lb)",
      productQuantity: 1,
      productQuantityUnit: "ml",
      size: "1 lb",
    },
    { notes: "$7.25/lb", name: "Sample item ($7.25/lb)" },
  ])("returns null for an unproven weight %o", (fields) => {
    expect(purchasedWeightLb({ ...line, ...fields })).toBeNull();
  });
});
