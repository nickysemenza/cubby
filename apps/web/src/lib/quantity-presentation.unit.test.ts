import { describe, expect, it } from "vite-plus/test";

import {
  computeDualCost,
  groupEquivalentsByFamily,
  type FormattedEquivalent,
} from "./quantity-presentation-core";

describe("groupEquivalentsByFamily", () => {
  it("groups by dimension and drops redundant fl oz when culinary US volume exists", () => {
    const equivalents: FormattedEquivalent[] = [
      {
        unit: "oz",
        system: "us",
        family: "weight",
        value: 7.05,
        label: "7.05 oz",
      },
      {
        unit: "g",
        system: "metric",
        family: "weight",
        value: 200,
        label: "200 g",
      },
      {
        unit: "fl oz",
        system: "us",
        family: "volume",
        value: 7.14,
        label: "7.14 fl oz",
      },
      {
        unit: "cup",
        system: "us",
        family: "volume",
        value: 0.875,
        label: "⅞ cup",
      },
      {
        unit: "ml",
        system: "metric",
        family: "volume",
        value: 211,
        label: "211 ml",
      },
    ];

    const groups = groupEquivalentsByFamily(equivalents, "oz");
    expect(groups.map((g) => [g.label, g.items.map((i) => i.label)])).toEqual([
      ["Weight", ["7.05 oz", "200 g"]],
      ["Volume", ["⅞ cup", "211 ml"]],
    ]);

    const flOzPrimary = groupEquivalentsByFamily(equivalents, "fl oz");
    expect(
      flOzPrimary.map((g) => [g.label, g.items.map((i) => i.label)]),
    ).toEqual([
      ["Weight", ["7.05 oz", "200 g"]],
      ["Volume", ["7.14 fl oz", "⅞ cup", "211 ml"]],
    ]);
  });

  it("keeps fl oz when no culinary US volume is present", () => {
    const equivalents: FormattedEquivalent[] = [
      {
        unit: "dash",
        system: "count",
        family: "count",
        value: 50,
        label: "50 dashes",
      },
      {
        unit: "g",
        system: "metric",
        family: "weight",
        value: 29,
        label: "29 g",
      },
      {
        unit: "oz",
        system: "us",
        family: "weight",
        value: 1.03,
        label: "1.03 oz",
      },
      {
        unit: "fl oz",
        system: "us",
        family: "volume",
        value: 1.04,
        label: "1.04 fl oz",
      },
      {
        unit: "ml",
        system: "metric",
        family: "volume",
        value: 31,
        label: "31 ml",
      },
    ];

    const groups = groupEquivalentsByFamily(equivalents, "dash");
    expect(groups.map((g) => [g.label, g.items.map((i) => i.label)])).toEqual([
      ["Count", ["50 dashes"]],
      ["Weight", ["29 g", "1.03 oz"]],
      ["Volume", ["1.04 fl oz", "31 ml"]],
    ]);
  });
});

describe("computeDualCost", () => {
  it("flags positive package overages >= $0.05", () => {
    const summary = computeDualCost([
      { estimatedCost: 4.66, checkoutCost: 5.16 },
    ]);
    expect(summary.hasOverages).toBe(true);
    expect(summary.overageDelta).toBeCloseTo(0.5);
  });

  it("suppresses trivial sub-5-cent float rounding differences", () => {
    const summary = computeDualCost([
      { estimatedCost: 11.02, checkoutCost: 11.04 },
    ]);
    expect(summary.hasOverages).toBe(false);
  });

  it("retains dual cost when checkout is materially lower than used, and tracks stock allocation", () => {
    const withoutStock = computeDualCost([
      { estimatedCost: 10.0, checkoutCost: 5.0 },
    ]);
    expect(withoutStock.hasOverages).toBe(true);
    expect(withoutStock.overageDelta).toBeCloseTo(-5.0);
    expect(withoutStock.hasAllocatedStock).toBe(false);

    const withStock = computeDualCost([
      { estimatedCost: 10.0, checkoutCost: 5.0, hasAllocatedStock: true },
    ]);
    expect(withStock.hasOverages).toBe(true);
    expect(withStock.overageDelta).toBeCloseTo(-5.0);
    expect(withStock.hasAllocatedStock).toBe(true);
  });

  it("keeps a known checkout when the portion has no price", () => {
    expect(
      computeDualCost([{ estimatedCost: null, checkoutCost: 2 }]),
    ).toMatchObject({
      usedUnknownCount: 1,
      checkoutTotal: 2,
      checkoutUnknownCount: 0,
    });
  });
  it("never fills an unknown checkout with the used cost", () => {
    const summary = computeDualCost([
      { estimatedCost: 1.5, checkoutCost: null },
      { estimatedCost: 0.8, checkoutCost: 2 },
    ]);
    expect(summary.usedTotal).toBeCloseTo(2.3);
    expect(summary.checkoutTotal).toBeCloseTo(2);
    expect(summary.overageDelta).toBeCloseTo(1.2);
    expect(summary.checkoutUnknownCount).toBe(1);
  });
});
