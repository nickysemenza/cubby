import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  differingGroupFactKeys,
  hasAnyGroupUnitPrice,
  productGroupTitle,
  removeMemberCorrection,
  sortProductGroupMembers,
  type ProductGroupMember,
} from "./product-group-model";

const member = (
  seed: string,
  name: string,
  facts: ProductGroupMember["facts"] = {},
  unitPrice: ProductGroupMember["unitPrice"] = null,
): ProductGroupMember => ({
  id: testShortcode("product", seed),
  name,
  imageUrl: null,
  facts,
  onHandUnits: null,
  lastPaid: null,
  unitPrice,
});

describe("differingGroupFactKeys", () => {
  it("shows only columns where at least one member has a value and members differ", () => {
    const rows = [
      member("a", "Maple Syrup 12 oz", {
        amount: { value: "12 oz", from: "name" },
        flavor: { value: "Amber", from: "name" },
      }),
      member("b", "Maple Syrup 32 oz", {
        amount: { value: "32 oz", from: "name" },
        flavor: { value: "amber", from: "name" },
      }),
    ];
    expect(differingGroupFactKeys(rows)).toEqual(["amount"]);
  });

  it("includes a column when one member has a value and another lacks it", () => {
    const rows = [
      member("a", "Dish Soap 16 fl oz", {
        amount: { value: "16 fl oz", from: "name" },
      }),
      member("b", "Dish Soap 16 fl oz 2-pack", {
        amount: { value: "16 fl oz", from: "name" },
        count: { value: "2 pack", from: "name" },
      }),
    ];
    expect(differingGroupFactKeys(rows)).toEqual(["count"]);
  });

  it("returns no columns for an ungrouped or single-member list", () => {
    expect(
      differingGroupFactKeys([
        member("solo", "Salt 1 lb", {
          amount: { value: "1 lb", from: "size" },
        }),
      ]),
    ).toEqual([]);
  });

  it("preserves canonical fact key order", () => {
    const rows = [
      member("a", "Widget A", {
        flavor: { value: "Mint", from: "name" },
        color: { value: "Blue", from: "color" },
        size: { value: "Small", from: "size" },
        count: { value: "2 ct", from: "name" },
        amount: { value: "4 oz", from: "name" },
      }),
      member("b", "Widget B", {
        flavor: { value: "Citrus", from: "name" },
        color: { value: "Green", from: "color" },
        size: { value: "Large", from: "size" },
        count: { value: "4 ct", from: "name" },
        amount: { value: "8 oz", from: "name" },
      }),
    ];
    expect(differingGroupFactKeys(rows)).toEqual([
      "amount",
      "count",
      "size",
      "color",
      "flavor",
    ]);
  });
});

describe("productGroupTitle", () => {
  it('returns "Sizes" when only amount, count, or size differ', () => {
    expect(productGroupTitle(["amount"])).toBe("Sizes");
    expect(productGroupTitle(["count"])).toBe("Sizes");
    expect(productGroupTitle(["size"])).toBe("Sizes");
    expect(productGroupTitle(["amount", "count", "size"])).toBe("Sizes");
  });

  it('returns "Versions" when color or flavor differ, or when nothing differs', () => {
    expect(productGroupTitle(["color"])).toBe("Versions");
    expect(productGroupTitle(["flavor"])).toBe("Versions");
    expect(productGroupTitle(["amount", "color"])).toBe("Versions");
    expect(productGroupTitle(["size", "flavor"])).toBe("Versions");
    expect(productGroupTitle([])).toBe("Versions");
  });
});

describe("sortProductGroupMembers", () => {
  it("orders comparable mass amounts across units", () => {
    const rows = [
      member("lb", "Oats 2 lb", { amount: { value: "2 lb", from: "size" } }),
      member("small", "Oats 12 oz", {
        amount: { value: "12 oz", from: "size" },
      }),
      member("grams", "Oats 500 g", {
        amount: { value: "500 g", from: "size" },
      }),
    ];
    expect(sortProductGroupMembers(rows).map((r) => r.name)).toEqual([
      "Oats 12 oz",
      "Oats 500 g",
      "Oats 2 lb",
    ]);
  });

  it("orders comparable volumes and multipacks", () => {
    const rows = [
      member("gal", "Broth 1 gal", {
        amount: { value: "1 gal", from: "name" },
      }),
      member("half", "Broth 500 ml", {
        amount: { value: "500 ml", from: "name" },
      }),
      member("qt", "Broth 32 fl oz", {
        amount: { value: "32 fl oz", from: "name" },
      }),
    ];
    expect(sortProductGroupMembers(rows).map((r) => r.name)).toEqual([
      "Broth 500 ml",
      "Broth 32 fl oz",
      "Broth 1 gal",
    ]);
  });

  it("orders apparel sizes in clothing order", () => {
    const rows = [
      member("xl", "Tee XL", { size: { value: "XL", from: "size" } }),
      member("s", "Tee S", { size: { value: "Small", from: "size" } }),
      member("m", "Tee M", { size: { value: "M", from: "size" } }),
      member("xs", "Tee XS", { size: { value: "XS", from: "size" } }),
      member("l", "Tee L", { size: { value: "Large", from: "size" } }),
    ];
    expect(sortProductGroupMembers(rows).map((r) => r.name)).toEqual([
      "Tee XS",
      "Tee S",
      "Tee M",
      "Tee L",
      "Tee XL",
    ]);
  });

  it("orders fractional inch sizes numerically", () => {
    const rows = [
      member("big", "Bolt 1 1/2 in", {
        size: { value: "1 1/2 in", from: "size" },
      }),
      member("small", "Bolt 3/4 in", {
        size: { value: "3/4 in", from: "size" },
      }),
      member("mid", "Bolt 1 in", { size: { value: "1 in", from: "size" } }),
    ];
    expect(sortProductGroupMembers(rows).map((r) => r.name)).toEqual([
      "Bolt 3/4 in",
      "Bolt 1 in",
      "Bolt 1 1/2 in",
    ]);
  });

  it("orders counts numerically when amounts are absent", () => {
    const rows = [
      member("24", "Batteries 24 ct", {
        count: { value: "24 ct", from: "name" },
      }),
      member("4", "Batteries 4 pack", {
        count: { value: "4 pack", from: "name" },
      }),
      member("12", "Batteries 12 ct", {
        count: { value: "12 ct", from: "name" },
      }),
    ];
    expect(sortProductGroupMembers(rows).map((r) => r.name)).toEqual([
      "Batteries 4 pack",
      "Batteries 12 ct",
      "Batteries 24 ct",
    ]);
  });

  it("falls back to name order when units are incomparable or only flavors/colors differ", () => {
    const rows = [
      member("c", "Seltzer Lime", { flavor: { value: "Lime", from: "name" } }),
      member("a", "Seltzer Berry", {
        flavor: { value: "Berry", from: "name" },
      }),
      member("b", "Seltzer Lemon", {
        flavor: { value: "Lemon", from: "name" },
      }),
    ];
    expect(sortProductGroupMembers(rows).map((r) => r.name)).toEqual([
      "Seltzer Berry",
      "Seltzer Lemon",
      "Seltzer Lime",
    ]);
  });
});

describe("hasAnyGroupUnitPrice & removeMemberCorrection", () => {
  it("detects when any member carries a unit price", () => {
    expect(hasAnyGroupUnitPrice([member("a", "A"), member("b", "B")])).toBe(
      false,
    );
    expect(
      hasAnyGroupUnitPrice([
        member("a", "A"),
        member("b", "B", {}, { price: 0.25, unit: "oz", label: "$0.25/oz" }),
      ]),
    ).toBe(true);
  });

  it("removes another member via subject = row, not_with current, and removes current via first peer", () => {
    const current = member("cur", "Oil 16 oz");
    const other = member("oth", "Oil 32 oz");
    expect(
      removeMemberCorrection(current.id, other.id, [current, other]),
    ).toEqual({
      id: other.id,
      correction: { kind: "not_with", productId: current.id },
    });
    expect(
      removeMemberCorrection(current.id, current.id, [current, other]),
    ).toEqual({
      id: current.id,
      correction: { kind: "not_with", productId: other.id },
    });
  });
});
