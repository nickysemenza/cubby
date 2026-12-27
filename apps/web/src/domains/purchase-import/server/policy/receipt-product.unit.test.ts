import { describe, expect, it } from "vite-plus/test";

import {
  canBindProvenGoods,
  canBindReceiptProduct,
  canCreateReceiptProduct,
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
});
