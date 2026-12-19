import { productShortcode } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { repairPreview } from "~/contracts/nutrition-repair";

import {
  buildSharedUsdaGroups,
  canHotkeyApproveRepair,
  highlightPackageUnitInTitle,
  parseNutritionSource,
  partitionProductComparisons,
} from "./nutrition-repair-model";

describe("highlightPackageUnitInTitle", () => {
  it("highlights exact and plural weight expressions without partial digit matches", () => {
    expect(
      highlightPackageUnitInTitle("Dried Bay Leaves - 1 oz", {
        value: 1,
        unit: "oz",
      }),
    ).toEqual({
      before: "Dried Bay Leaves - ",
      match: "1 oz",
      after: "",
    });

    expect(
      highlightPackageUnitInTitle("Farmstand Onions, 5 lbs Bag", {
        value: 5,
        unit: "lb",
      }),
    ).toEqual({
      before: "Farmstand Onions, ",
      match: "5 lbs",
      after: " Bag",
    });

    expect(
      highlightPackageUnitInTitle("Kettle Chips - 7.5oz", {
        value: 7.5,
        unit: "oz",
      }),
    ).toEqual({
      before: "Kettle Chips - ",
      match: "7.5oz",
      after: "",
    });

    expect(
      highlightPackageUnitInTitle("Dried Bay Leaves - 11 oz", {
        value: 1,
        unit: "oz",
      }),
    ).toBeNull();
  });
});

describe("parseNutritionSource", () => {
  it("extracts stored product title boilerplate while keeping extra notes intact", () => {
    expect(
      parseNutritionSource(
        "Stored product title: “Dried Bay Leaves - 1 oz”. Verify the single package net weight before approving.",
      ),
    ).toEqual({
      quotedTitle: "Dried Bay Leaves - 1 oz",
      verifyNetWeight: true,
      otherParts: [],
    });

    expect(
      parseNutritionSource(
        "USDA generic reference · confirm raw form · Onions, raw · Stored product title: “Yellow Onions, 5 lbs”. Verify the single package net weight before approving.",
      ),
    ).toEqual({
      quotedTitle: "Yellow Onions, 5 lbs",
      verifyNetWeight: true,
      otherParts: ["USDA generic reference", "confirm raw form", "Onions, raw"],
    });

    expect(parseNutritionSource("Label photo IMG-AAA2")).toEqual({
      quotedTitle: null,
      verifyNetWeight: false,
      otherParts: ["Label photo IMG-AAA2"],
    });
  });
});

describe("buildSharedUsdaGroups & partitionProductComparisons", () => {
  const samplePreview = repairPreview.parse({
    revision: "a".repeat(64),
    coverage: {
      before: { weights: 0, calories: 0, servings: 0, total: 3 },
      after: { weights: 1, calories: 2, servings: 2, total: 3 },
    },
    products: [
      {
        id: "PRD-AAA2",
        name: "Farmstand Yellow Onions, 5 lb",
        fdcDescription: "Onions, raw",
        genericReference: "Onions, raw",
        change: {
          id: "PRD-AAA2",
          fdcId: 170000,
          packageAmount: { value: 5, unit: "lb" },
          source:
            "USDA generic reference · confirm raw form · Onions, raw · Stored product title: “Farmstand Yellow Onions, 5 lb”. Verify the single package net weight before approving.",
        },
      },
      {
        id: "PRD-AAA3",
        name: "Loose Yellow Onions",
        fdcDescription: "Onions, raw",
        genericReference: "Onions, raw",
        change: {
          id: "PRD-AAA3",
          fdcId: 170000,
          source: "USDA generic reference · confirm raw form · Onions, raw",
        },
      },
      {
        id: "PRD-AAA4",
        name: "Valley Yellow Onions - 3 lb",
        change: {
          id: "PRD-AAA4",
          packageAmount: { value: 3, unit: "lb" },
          source:
            "Stored product title: “Valley Yellow Onions - 3 lb”. Verify the single package net weight before approving.",
        },
      },
    ],
    comparisons: [
      {
        productId: "PRD-AAA2",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "40 kcal · 1.1 g protein",
      },
      {
        productId: "PRD-AAA2",
        basis: "1 serving",
        before: "Unknown kcal · Unknown g protein",
        after: "110 g · 44 kcal · 1.21 g protein",
      },
      {
        productId: "PRD-AAA2",
        basis: "1 package",
        before: "Weight unknown",
        after: "5 lb · 907.18 kcal · 24.95 g protein",
      },
      {
        productId: "PRD-AAA3",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "40 kcal · 1.1 g protein",
      },
      {
        productId: "PRD-AAA3",
        basis: "1 serving",
        before: "Unknown kcal · Unknown g protein",
        after: "110 g · 44 kcal · 1.21 g protein",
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
        after: "3 lb · Unknown kcal · Unknown g protein",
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
      fdcId: 170000,
      description: "Onions, raw",
      confirmRawForm: true,
      selectedCount: 2,
    });
    expect(groups[0]?.sharedComparisons.map((c) => c.basis)).toEqual([
      "100 g",
      "1 serving",
    ]);

    const bagView = partitionProductComparisons(
      samplePreview.comparisons.filter((c) => c.productId === "PRD-AAA2"),
      groups[0],
    );
    expect(bagView.visibleChanges.map((c) => c.basis)).toEqual(["1 package"]);
    expect(bagView.hiddenRows.map((c) => c.basis)).toEqual([
      "100 g",
      "1 serving",
    ]);

    const weightOnlyView = partitionProductComparisons(
      samplePreview.comparisons.filter((c) => c.productId === "PRD-AAA4"),
      undefined,
    );
    expect(weightOnlyView.visibleChanges).toEqual([]);
    expect(weightOnlyView.hiddenRows.map((c) => c.basis)).toEqual([
      "100 g",
      "1 package",
    ]);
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
