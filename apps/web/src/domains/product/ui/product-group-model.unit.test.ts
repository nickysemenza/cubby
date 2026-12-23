import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  differingGroupFactKeys,
  hasAnyGroupUnitPrice,
  productGroupTitle,
  removeMemberCorrection,
  type ProductGroupMember,
} from "./product-group-model";

const member = (
  id: string,
  overrides: Partial<ProductGroupMember> = {},
): ProductGroupMember => ({
  id: testShortcode("product", id),
  name: `Bramble Item ${id}`,
  imageUrl: null,
  facts: {},
  onHandUnits: null,
  lastPaid: null,
  unitPrice: null,
  ...overrides,
});

describe("differingGroupFactKeys & productGroupTitle", () => {
  it("shows only fact columns where at least one member has a value and members differ", () => {
    const members = [
      member("PRD-A1", {
        facts: {
          amount: { value: "16 oz", from: "size" },
          color: { value: "Amber", from: "color" },
        },
      }),
      member("PRD-A2", {
        facts: {
          amount: { value: "32 oz", from: "size" },
          color: { value: " amber ", from: "color" },
        },
      }),
    ];
    const keys = differingGroupFactKeys(members);
    expect(keys).toEqual(["amount"]);
    expect(productGroupTitle(keys)).toBe("Sizes");
  });

  it("includes columns where some members state a value and others omit it", () => {
    const members = [
      member("PRD-A1", { facts: { amount: { value: "16 oz", from: "size" } } }),
      member("PRD-A2", {
        facts: {
          amount: { value: "16 oz", from: "size" },
          flavor: { value: "Rosemary", from: "name" },
        },
      }),
    ];
    const keys = differingGroupFactKeys(members);
    expect(keys).toEqual(["flavor"]);
    expect(productGroupTitle(keys)).toBe("Versions");
  });

  it("titles the section Sizes only when amount, count, or size differ", () => {
    expect(productGroupTitle(["amount"])).toBe("Sizes");
    expect(productGroupTitle(["count", "size"])).toBe("Sizes");
    expect(productGroupTitle(["amount", "color"])).toBe("Versions");
    expect(productGroupTitle(["flavor"])).toBe("Versions");
    expect(productGroupTitle([])).toBe("Versions");
  });

  it("detects when any member carries a unit price", () => {
    expect(hasAnyGroupUnitPrice([member("PRD-A1"), member("PRD-A2")])).toBe(
      false,
    );
    expect(
      hasAnyGroupUnitPrice([
        member("PRD-A1"),
        member("PRD-A2", {
          unitPrice: { price: 0.5, unit: "oz", label: "$0.50/oz" },
        }),
      ]),
    ).toBe(true);
  });
});

describe("removeMemberCorrection", () => {
  it("targets another member against the Product being viewed", () => {
    const current = member("PRD-CURR");
    const other = member("PRD-OTHR");
    expect(
      removeMemberCorrection(current.id, other.id, [current, other]),
    ).toEqual({
      id: other.id,
      correction: { kind: "not_with", productId: current.id },
    });
  });

  it("targets the current Product against its first peer when removing itself", () => {
    const current = member("PRD-CURR");
    const peer = member("PRD-PEER");
    expect(
      removeMemberCorrection(current.id, current.id, [current, peer]),
    ).toEqual({
      id: current.id,
      correction: { kind: "not_with", productId: peer.id },
    });
  });
});
