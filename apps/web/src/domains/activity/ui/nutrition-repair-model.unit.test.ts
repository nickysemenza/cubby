import { productShortcode } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { repairPreview } from "~/contracts/nutrition-repair";

import {
  buildSharedUsdaGroups,
  canHotkeyApproveRepair,
  highlightPackageUnitInTitle,
  parseNutritionSource,
  visibleProductComparisons,
} from "./nutrition-repair-model";

describe("highlightPackageUnitInTitle", () => {
  it("highlights exact and plural weight expressions without partial digit matches", () => {
    expect(
      highlightPackageUnitInTitle("Dried Sage Sprigs - 2 oz", {
        value: 2,
        unit: "oz",
      }),
    ).toEqual({
      before: "Dried Sage Sprigs - ",
      match: "2 oz",
      after: "",
    });

    expect(
      highlightPackageUnitInTitle("Sunridge Baby Carrots, 4 lbs Bag", {
        value: 4,
        unit: "lb",
      }),
    ).toEqual({
      before: "Sunridge Baby Carrots, ",
      match: "4 lbs",
      after: " Bag",
    });

    expect(
      highlightPackageUnitInTitle("Oat Cracker Squares - 6.5oz", {
        value: 6.5,
        unit: "oz",
      }),
    ).toEqual({
      before: "Oat Cracker Squares - ",
      match: "6.5oz",
      after: "",
    });

    expect(
      highlightPackageUnitInTitle("Dried Sage Sprigs - 12 oz", {
        value: 2,
        unit: "oz",
      }),
    ).toBeNull();
  });

  it("highlights mass ounces in a title that also lists fluid ounces", () => {
    const mass = { value: 8, unit: "oz" } as const;
    expect(
      highlightPackageUnitInTitle("Sampler 8 fl oz; net wt 8 oz", mass),
    ).toEqual({ before: "Sampler 8 fl oz; net wt ", match: "8 oz", after: "" });
    expect(highlightPackageUnitInTitle("Sampler 8 fl. oz.", mass)).toBeNull();
  });
});

describe("parseNutritionSource", () => {
  it("extracts stored product title boilerplate and splits dot-separated notes consistently", () => {
    expect(
      parseNutritionSource(
        "Stored product title: “Dried Sage Sprigs - 2 oz”. Verify the single package net weight before approving.",
      ),
    ).toEqual({
      quotedTitle: "Dried Sage Sprigs - 2 oz",
      verifyNetWeight: true,
      otherParts: [],
    });

    expect(
      parseNutritionSource(
        "USDA generic reference · confirm raw form · Carrots, raw · Stored product title: “Sunridge Baby Carrots, 4 lbs”. Verify the single package net weight before approving.",
      ),
    ).toEqual({
      quotedTitle: "Sunridge Baby Carrots, 4 lbs",
      verifyNetWeight: true,
      otherParts: [
        "USDA generic reference",
        "confirm raw form",
        "Carrots, raw",
      ],
    });

    expect(
      parseNutritionSource(
        "USDA generic reference · confirm raw form · Carrots, raw",
      ),
    ).toEqual({
      quotedTitle: null,
      verifyNetWeight: false,
      otherParts: [
        "USDA generic reference",
        "confirm raw form",
        "Carrots, raw",
      ],
    });

    expect(parseNutritionSource("Label photo IMG-AAA2")).toEqual({
      quotedTitle: null,
      verifyNetWeight: false,
      otherParts: ["Label photo IMG-AAA2"],
    });
  });
});

describe("buildSharedUsdaGroups & visibleProductComparisons", () => {
  const samplePreview = repairPreview.parse({
    revision: "a".repeat(64),
    coverage: {
      before: { weights: 0, calories: 0, servings: 0, total: 3 },
      after: { weights: 1, calories: 2, servings: 2, total: 3 },
    },
    products: [
      {
        id: "PRD-AAA2",
        name: "Sunridge Baby Carrots, 4 lb",
        fdcDescription: "Carrots, raw",
        genericReference: "Carrots, raw",
        change: {
          id: "PRD-AAA2",
          fdcId: 222222,
          packageAmount: { value: 4, unit: "lb" },
          source:
            "USDA generic reference · confirm raw form · Carrots, raw · Stored product title: “Sunridge Baby Carrots, 4 lb”. Verify the single package net weight before approving.",
        },
      },
      {
        id: "PRD-AAA3",
        name: "Loose Baby Carrots",
        fdcDescription: "Carrots, raw",
        genericReference: "Carrots, raw",
        change: {
          id: "PRD-AAA3",
          fdcId: 222222,
          source: "USDA generic reference · confirm raw form · Carrots, raw",
        },
      },
      {
        id: "PRD-AAA4",
        name: "Hilltop Baby Carrots - 2 lb",
        change: {
          id: "PRD-AAA4",
          packageAmount: { value: 2, unit: "lb" },
          source:
            "Stored product title: “Hilltop Baby Carrots - 2 lb”. Verify the single package net weight before approving.",
        },
      },
    ],
    comparisons: [
      {
        productId: "PRD-AAA2",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "41 kcal · 0.93 g protein",
      },
      {
        productId: "PRD-AAA2",
        basis: "1 serving",
        before: "Unknown kcal · Unknown g protein",
        after: "85 g · 34.85 kcal · 0.79 g protein",
      },
      {
        productId: "PRD-AAA2",
        basis: "1 package",
        before: "Weight unknown",
        after: "4 lb · 743.89 kcal · 16.87 g protein",
      },
      {
        productId: "PRD-AAA3",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "41 kcal · 0.93 g protein",
      },
      {
        productId: "PRD-AAA3",
        basis: "1 serving",
        before: "Unknown kcal · Unknown g protein",
        after: "85 g · 34.85 kcal · 0.79 g protein",
      },
      {
        productId: "PRD-AAA4",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "Unknown kcal · Unknown g protein",
      },
      {
        productId: "PRD-AAA4",
        basis: "1 package",
        before: "Weight unknown",
        after: "2 lb · Unknown kcal · Unknown g protein",
      },
    ],
    recipes: [],
    portions: [],
  });

  it("groups shared FDC links and lifts identical nutrition deltas into the shared banner", () => {
    const groups = buildSharedUsdaGroups(
      samplePreview.products,
      samplePreview.comparisons,
      new Set([
        productShortcode.parse("PRD-AAA2"),
        productShortcode.parse("PRD-AAA3"),
        productShortcode.parse("PRD-AAA4"),
      ]),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      fdcId: 222222,
      description: "Carrots, raw",
      confirmRawForm: true,
      productCount: 2,
      selectedCount: 2,
    });
    expect(groups[0]?.sharedComparisons.map((c) => c.basis)).toEqual([
      "100 g",
      "1 serving",
    ]);

    const bagView = visibleProductComparisons(
      samplePreview.comparisons.filter((c) => c.productId === "PRD-AAA2"),
      groups[0],
    );
    expect(bagView.map((c) => c.basis)).toEqual(["1 package"]);

    const weightOnlyView = visibleProductComparisons(
      samplePreview.comparisons.filter((c) => c.productId === "PRD-AAA4"),
      undefined,
    );
    expect(weightOnlyView).toEqual([]);
  });

  it("has no inheritable reference when the selected group member has none", () => {
    const products = samplePreview.products.map((product, index) =>
      index === 1 ? { ...product, genericReference: undefined } : product,
    );
    const groups = buildSharedUsdaGroups(
      products,
      samplePreview.comparisons,
      new Set([products[1]!.id]),
    );
    expect(groups[0]).toMatchObject({
      description: "Carrots, raw",
      genericReference: null,
      selectedCount: 1,
      productCount: 2,
    });
  });

  it("disables hotkey approval on deliberateSelection cards or empty selections", () => {
    expect(
      canHotkeyApproveRepair({
        canHotkey: true,
        busy: false,
        isError: false,
        data: samplePreview,
        chosenCount: 3,
      }),
    ).toBe(true);

    expect(
      canHotkeyApproveRepair({
        canHotkey: true,
        busy: false,
        isError: false,
        data: {
          ...samplePreview,
          products: [
            { ...samplePreview.products[0]!, deliberateSelection: true },
          ],
        },
        chosenCount: 1,
      }),
    ).toBe(false);

    expect(
      canHotkeyApproveRepair({
        canHotkey: true,
        busy: false,
        isError: false,
        data: samplePreview,
        chosenCount: 0,
      }),
    ).toBe(false);
  });
});
