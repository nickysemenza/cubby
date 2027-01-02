import { describe, expect, it } from "vite-plus/test";

import {
  canBindProvenGoods,
  canBindReceiptProduct,
  canCreateReceiptProduct,
  hasUnresolvedTitlePlaceholder,
  isAmbiguousReceiptTitle,
  isBareGenericTierTitle,
  namesStock,
} from "./receipt-product";

describe("verified receipt goods", () => {
  it.each([
    [{ lineKind: "principal", costType: "materials", amount: 12 }, true, true],
    [{ lineKind: "principal", costType: "tools", amount: 12 }, true, true],
    [
      { lineKind: "principal", costType: "services", amount: 12, sku: "S-1" },
      false,
      false,
    ],
    [{ lineKind: "principal", amount: 12 }, false, false],
    [{ lineKind: "principal", amount: 12, sku: "S-1" }, true, false],
    [
      {
        lineKind: "principal",
        amount: 12,
        productUrl: "https://store.example/item",
      },
      true,
      false,
    ],
    [
      {
        lineKind: "principal",
        amount: 12,
        imageUrl: "https://store.example/item.png",
      },
      true,
      false,
    ],
    [{ lineKind: "shipping", costType: "materials", amount: 12 }, false, false],
    [{ lineKind: "principal", costType: "materials", amount: 0 }, true, false],
    [
      { lineKind: "principal", costType: "materials", amount: null },
      true,
      false,
    ],
    [
      { lineKind: "principal", costType: "materials", amount: -12 },
      false,
      false,
    ],
  ] as const)("recognizes goods from %j", (line, bind, create) => {
    expect(canBindProvenGoods(line)).toBe(bind);
    expect(canCreateReceiptProduct(line)).toBe(create);
  });

  it("binds proven free goods in receipt import, loses automation without evidence, and refuses unpriced lines", () => {
    const line = { lineKind: "principal", amount: 12 } as const;
    expect(canBindReceiptProduct(line)).toBe(true);
    expect(canBindReceiptProduct(line, true)).toBe(false);
    const goods = { ...line, costType: "materials" } as const;
    expect(canBindReceiptProduct({ ...goods, amount: 0 }, true)).toBe(true);
    expect(canBindReceiptProduct({ ...goods, amount: null })).toBe(false);
  });

  it("blocks unresolved template placeholders and bare subscription tiers from automatic product creation or title matching", () => {
    expect(
      hasUnresolvedTitlePlaceholder(
        "Cloud: @@planStorageCapacity@@ Storage Plan Monthly",
      ),
    ).toBe(true);
    expect(hasUnresolvedTitlePlaceholder("Cloud @@ plan @@ Monthly")).toBe(
      true,
    );
    expect(hasUnresolvedTitlePlaceholder("Storage {{tier}} Plan")).toBe(true);
    expect(hasUnresolvedTitlePlaceholder("Cloud ${planSize} Monthly")).toBe(
      true,
    );
    expect(hasUnresolvedTitlePlaceholder("Cloud Storage 200 GB Plan")).toBe(
      false,
    );

    for (const bare of [
      "Individual",
      "Individual (Automatic Renewal)",
      "Family (Automatic Renewal) (Monthly)",
      "Premium Family (Monthly)",
      "Individual (12 Months)",
      "Family (Auto-Renewing)",
      "Premier (Monthly)",
      "Standard Plan (Annual)",
      "Pro Monthly Subscription",
      "Annual Plan",
      "Monthly Plan",
      "12-Month Plan",
      "Automatic Renewal",
      "12 Months (Automatic Renewal)",
    ]) {
      expect(isBareGenericTierTitle(bare)).toBe(true);
      expect(isAmbiguousReceiptTitle(bare)).toBe(true);
      expect(namesStock(bare)).toBe(false);
    }

    for (const specific of [
      "Northstar Bundle Premier (Monthly)",
      "Pro Series Impact Driver",
      "Pro 1",
      "Auto Plus",
      "Family Size Rolled Oats",
      "Stainless Steel Whisk",
      "28 Days",
      "365 Days",
    ]) {
      expect(isBareGenericTierTitle(specific)).toBe(false);
      expect(isAmbiguousReceiptTitle(specific)).toBe(false);
    }
    expect(
      namesStock("Cloud: @@planStorageCapacity@@ Storage Plan Monthly"),
    ).toBe(false);
    expect(namesStock("Pro Series Impact Driver")).toBe(true);
    expect(namesStock("Pro 1")).toBe(true);
    expect(namesStock("Auto Plus")).toBe(true);
  });
});
