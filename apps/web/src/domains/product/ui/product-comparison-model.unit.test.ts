import { describe, expect, it } from "vite-plus/test";

import {
  comparisonFactLabels,
  comparisonFacts,
  comparisonPricePositions,
} from "./product-comparison-model";

describe("comparison facts", () => {
  it.each([
    ["1 kg", "Mass", "1 kg"],
    ["1KG", "Mass", "1 kg"],
    ["700g", "Mass", "700 g"],
    ["2.5 qt.", "Capacity", "2.5 qt"],
    ["7 Gal.", "Capacity", "7 gal"],
    ["12floz", "Capacity", "12 fl oz"],
    ["12fl.oz", "Capacity", "12 fl oz"],
    ["1/4 in. x 2-3/4 in.", "Dimensions", "1/4 in × 2-3/4 in"],
    ["1.75mm", "Length", "1.75 mm"],
    ["0.5 Feet", "Length", "0.5 ft"],
    ["⌀ 1.75mm", "Diameter", "⌀ 1.75 mm"],
    ["17 oz", "Size", "17 oz"],
  ])("aligns %s under %s", (value, label, formatted) => {
    expect([...comparisonFacts({ amount: { value, from: "size" } })]).toEqual([
      [label, formatted],
    ]);
  });

  it("keeps the stated diameter when the generic size repeats it", () => {
    expect([
      ...comparisonFacts(
        { size: { value: "1.75mm", from: "size" } },
        { Diameter: "1.75 mm", "Pack size": "2 pack" },
      ),
    ]).toEqual([
      ["Diameter", "1.75 mm"],
      ["Per pack", "2"],
    ]);
  });

  it("uses explicit dimensions, deduplicates size facts, and keeps common pack counts", () => {
    const rows = ["0.5 ft", "1 ft"].map((value) =>
      comparisonFacts(
        {
          size: { value, from: "size" },
          count: { value: "10 pack", from: "name" },
        },
        { Length: value.replace("ft", "feet"), Material: "Copper" },
      ),
    );
    expect(comparisonFactLabels(rows)).toEqual([
      "Material",
      "Length",
      "Per pack",
    ]);
    expect(rows.map((row) => row.get("Per pack"))).toEqual(["10", "10"]);
    expect(rows.map((row) => row.get("Length"))).toEqual(["0.5 ft", "1 ft"]);
  });
});

describe("comparison prices", () => {
  it("marks unrounded extrema and ties independently in comparable units", () => {
    const rows = [
      {
        id: "a",
        lastPaid: { price: 9 },
        unitPrice: { price: 1.001, unit: "each" },
      },
      {
        id: "b",
        lastPaid: { price: 12 },
        unitPrice: { price: 0.5001, unit: "each" },
      },
      {
        id: "c",
        lastPaid: { price: 9 },
        unitPrice: { price: 0.5001, unit: "each" },
      },
      {
        id: "d",
        lastPaid: { price: 10 },
        unitPrice: { price: 0.5002, unit: "each" },
      },
      { id: "e", unitPrice: { price: 19, unit: "oz" } },
    ];
    const positions = comparisonPricePositions(rows);
    expect([...positions.lastPaid]).toEqual([
      ["a", "Low"],
      ["b", "High"],
      ["c", "Low"],
    ]);
    expect([...positions.unitPrice]).toEqual([
      ["a", "High"],
      ["b", "Low"],
      ["c", "Low"],
    ]);
  });

  it("leaves singletons and insignificant spreads unmarked", () => {
    const positions = comparisonPricePositions([
      {
        id: "a",
        lastPaid: { price: 14.99 },
        unitPrice: { price: 0.014, unit: "oz" },
      },
      {
        id: "b",
        lastPaid: { price: 15 },
        unitPrice: { price: 0.01401, unit: "oz" },
      },
      { id: "c", unitPrice: { price: 25, unit: "each" } },
    ]);
    expect(positions.lastPaid.size).toBe(0);
    expect(positions.unitPrice.size).toBe(0);
  });
});
