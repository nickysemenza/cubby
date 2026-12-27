import { describe, expect, it } from "vite-plus/test";

import { isReceiptProductLine } from "./receipt-product";

describe("verified receipt goods", () => {
  it.each([
    [{ lineKind: "principal", costType: "materials", amount: 12 }, true],
    [{ lineKind: "principal", costType: "tools", amount: 12 }, true],
    [{ lineKind: "principal", costType: "services", amount: 12 }, false],
    [{ lineKind: "principal", costType: undefined, amount: 12 }, false],
    [{ lineKind: "shipping", costType: "materials", amount: 12 }, false],
    [{ lineKind: "principal", costType: "materials", amount: 0 }, false],
    [{ lineKind: "principal", costType: "materials", amount: null }, false],
  ] as const)("recognizes goods from %j", (line, eligible) => {
    expect(isReceiptProductLine(line)).toBe(eligible);
  });
  it("lets an existing Product identify a line with no retained cost type", () => {
    const line = {
      lineKind: "principal",
      costType: undefined,
      amount: 12,
    } as const;
    expect(isReceiptProductLine(line, "existing")).toBe(true);
    expect(
      isReceiptProductLine({ ...line, costType: "services" }, "existing"),
    ).toBe(false);
    expect(isReceiptProductLine({ ...line, amount: 0 }, "existing")).toBe(
      false,
    );
  });
});
