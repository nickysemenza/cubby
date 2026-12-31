import { describe, expect, it } from "vite-plus/test";

import {
  compareNetQuantities,
  compareVariantQualifiers,
  extractNetQuantities,
  extractVariantQualifiers,
} from "./product-identity-variant-guards";

const quantityRelation = (left: string, right: string) =>
  compareNetQuantities(
    extractNetQuantities([left]),
    extractNetQuantities([right]),
  );

const qualifierRelation = (left: string, right: string) =>
  compareVariantQualifiers(
    extractVariantQualifiers([left]),
    extractVariantQualifiers([right]),
  );

describe("net quantity guard", () => {
  it.each([
    ["Adult Dry Dog Food 4.5 lb", "Adult Dry Dog Food 15 lb"],
    ["Baby Spring Greens 5 oz", "Baby Spring Greens 10 oz"],
    ["Sparkling Water 500 ml", "Sparkling Water 1 L"],
    ["Sparkling Water 12 Pack", "Sparkling Water 24-Pack"],
    ["Sparkling Water 12 x 12 fl oz", "Sparkling Water 24 x 12 fl oz"],
    ["Granola Bars 6 bars", "Granola Bars 12 bars"],
    ["Coffee Beans 12 oz", "Coffee Beans 2 lbs"],
    ["Coffee Beans 1/2 lb", "Coffee Beans 2 lb"],
    ["Spring Water 16.9 fl oz x 24", "Spring Water 16.9 fl oz x 12"],
  ])("blocks %s vs %s", (left, right) => {
    expect(quantityRelation(left, right)).toBe("different");
  });

  it.each([
    ["Peanut Butter 16 oz", "Peanut Butter 1 lb"],
    ["Olive Oil 1000 ml", "Olive Oil 1 L"],
    ["Olive Oil 1,000 mL", "Olive Oil 1L"],
    ["Sparkling Water Pack of 12", "Sparkling Water 12-pk"],
    ["Orange Juice 52 oz", "Orange Juice 52 fl oz"],
    ["Dog Food 4 1/2 lb", "Dog Food 4.5 lbs"],
    ["Dog Food 1/2 lb", "Dog Food 0.5 lb"],
    ["Dog Food 1 ½ lb", "Dog Food 1.5 lb"],
    ["Dog Food 12 × 1/2 lb", "Dog Food 12 × 0.5 lb"],
  ])("accepts equivalent %s vs %s", (left, right) => {
    expect(quantityRelation(left, right)).toBe("same");
  });

  it("stays unknown when only one side declares a quantity or dimensions differ", () => {
    expect(quantityRelation("Dog Food 15 lb", "Dog Food")).toBe("unknown");
    expect(
      quantityRelation("Paper Towels 6 rolls", "Paper Towels 120 sheets"),
    ).toBe("unknown");
    expect(quantityRelation("Hand Soap 12 oz", "Hand Soap 2 bottles")).toBe(
      "unknown",
    );
  });

  it("does not read model codes or apparel waist sizes as quantities", () => {
    expect(extractNetQuantities(["Vitamin B12 Gummies"]).size).toBe(0);
    expect(extractNetQuantities(["Denim Pant W32 L30"]).size).toBe(0);
  });

  it("lets a matching explicit measurement settle what a bare oz means", () => {
    const lbMatch = extractNetQuantities(["Synthetic Flour 16 oz (1 lb)"]);
    expect(lbMatch.has("mass")).toBe(true);
    expect(lbMatch.has("volume")).toBe(false);

    const gramMatch = extractNetQuantities(["Synthetic Oats 8 oz / 227 g"]);
    expect(gramMatch.has("mass")).toBe(true);
    expect(gramMatch.has("volume")).toBe(false);

    const pintMatch = extractNetQuantities(["Synthetic Broth 1 pint 16 oz"]);
    expect(pintMatch.has("volume")).toBe(true);
    expect(pintMatch.has("mass")).toBe(false);

    const explicitVol = extractNetQuantities([
      "Synthetic Drink 12 fl oz (355 ml)",
    ]);
    expect(explicitVol.has("volume")).toBe(true);
    expect(explicitVol.has("mass")).toBe(false);

    const plainBare = extractNetQuantities(["Synthetic Syrup 8 oz"]);
    expect(plainBare.has("mass")).toBe(true);
    expect(plainBare.has("volume")).toBe(true);
  });
});

describe("flavor / variant qualifier guard", () => {
  it.each([
    ["Dental Chews Original", "Dental Chews Blueberry"],
    ["Unsalted Butter Sticks", "Salted Butter Sticks"],
    ["Grain Free Chicken Recipe", "Grain Free Salmon Recipe"],
    ["Protein Powder Vanilla", "Protein Powder Chocolate"],
    ["Laundry Detergent Unscented", "Laundry Detergent Lavender"],
    ["Ground Coffee Decaf", "Ground Coffee Regular"],
    ["Almond Milk Sweetened", "Almond Milk Unsweetened"],
    ["Roasted Almonds No Salt Added", "Roasted Almonds Sea Salt"],
  ])("blocks %s vs %s", (left, right) => {
    expect(qualifierRelation(left, right)).toBe("different");
  });

  it("treats spelling variants as the same qualifier", () => {
    expect(
      qualifierRelation("Dish Soap Fragrance-Free", "Dish Soap Unscented"),
    ).toBe("same");
    expect(
      qualifierRelation("Ground Coffee Decaffeinated", "Ground Coffee DECAF"),
    ).toBe("same");
  });

  it("stays unknown when one side omits or only adds qualifiers", () => {
    expect(qualifierRelation("Dental Chews", "Dental Chews Original")).toBe(
      "unknown",
    );
    expect(qualifierRelation("Chicken & Salmon Recipe", "Chicken Recipe")).toBe(
      "unknown",
    );
  });
});
