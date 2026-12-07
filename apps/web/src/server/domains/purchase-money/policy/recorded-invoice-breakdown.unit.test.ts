import { describe, expect, it } from "vitest";

import { corroboratesRecordedInvoiceBreakdown } from "./recorded-invoice-breakdown";

const invoice = [
  { lineKind: "principal", amountMinor: 800n, productId: "drill", quantity: 1 },
  { lineKind: "principal", amountMinor: 200n, productId: "bit", quantity: 2 },
  { lineKind: "tax", amountMinor: 90n, productId: null },
  { lineKind: "shipping", amountMinor: 75n, productId: null },
  { lineKind: "discount", amountMinor: -75n, productId: null },
];
const recorded = [
  { lineKind: "principal", cost: 872n, productId: "drill", productQuantity: 1 },
  { lineKind: "principal", cost: 218n, productId: "bit", productQuantity: 2 },
];

describe("recorded invoice breakdown", () => {
  it("retains absorbed tax and a balanced shipping rebate as source detail", () => {
    expect(corroboratesRecordedInvoiceBreakdown(invoice, recorded, 1090n)).toBe(
      true,
    );
    expect(
      corroboratesRecordedInvoiceBreakdown(
        invoice,
        [
          { ...recorded[0]!, cost: 800n },
          { ...recorded[1]!, cost: 200n },
          {
            lineKind: "tax",
            cost: 90n,
            productId: null,
            productQuantity: null,
          },
        ],
        1090n,
      ),
    ).toBe(true);
  });

  it("requires exact Product quantities and rejects offsets outside the signed invoice adjustments", () => {
    expect(
      corroboratesRecordedInvoiceBreakdown(
        invoice,
        [recorded[0]!, { ...recorded[1]!, productQuantity: 1 }],
        1090n,
      ),
    ).toBe(false);
    expect(
      corroboratesRecordedInvoiceBreakdown(
        invoice,
        [recorded[0]!, { ...recorded[1]!, productId: "other" }],
        1090n,
      ),
    ).toBe(false);
    expect(
      corroboratesRecordedInvoiceBreakdown(
        invoice,
        [
          { ...recorded[0]!, cost: 966n },
          { ...recorded[1]!, cost: 124n },
        ],
        1090n,
      ),
    ).toBe(false);
    expect(corroboratesRecordedInvoiceBreakdown(invoice, recorded, 1000n)).toBe(
      false,
    );
  });
});
