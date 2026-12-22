import {
  itemizedOrderClaim,
  type ItemizedOrderClaim,
} from "@cubby/schemas/purchase-itemization";
import { describe, expect, it } from "vite-plus/test";

import { provePrintedOrder } from "./printed-order";

type Page = Parameters<typeof provePrintedOrder>[0];

// Every order, item and amount here is synthetic.
const TEXT = `Order # TEST-1001
Order placed February 3, 2026
Pine mug
Qty: 2
$12.00
Oak tray
$8.00
Subtotal
$20.00
Shipping
$5.00
Grand total $25.00
Visa ending in 4242 $25.00`;
const page = (change: Partial<Page> = {}): Page => ({
  title: "Order details",
  headings: [],
  text: TEXT,
  tables: [],
  challenge: { detected: false },
  truncated: false,
  observedAt: "2026-03-01T12:00:00.000Z",
  ...change,
});
const order = (
  change: Partial<ItemizedOrderClaim> = {},
): ItemizedOrderClaim => ({
  ...itemizedOrderClaim.parse({
    orderId: "TEST-1001",
    orderedAt: "2026-02-03",
    currency: "USD",
    total: 25,
    lines: [
      { title: "Pine mug", quantity: 2, amount: 12 },
      { title: "Oak tray", quantity: null, amount: 8 },
    ],
    charges: [{ kind: "shipping", label: "Shipping", amount: 5 }],
    payments: [
      {
        tender: "card",
        label: "Visa ending in 4242",
        amount: 25,
        cardLastFour: "4242",
      },
    ],
    tender: "single_payment",
    confidence: "high",
  }),
  ...change,
});
const [mug, tray] = order().lines;
const [visa] = order().payments;
const line = (
  title: string,
  amount: number,
  quantity: number | null = null,
): ItemizedOrderClaim["lines"][number] => ({
  title,
  quantity,
  unit: null,
  unitPrice: null,
  amount,
});
const charge = (
  kind: ItemizedOrderClaim["charges"][number]["kind"],
  label: string,
  amount: number,
) => ({ kind, label, amount });
const prove = (text: string, change: Partial<ItemizedOrderClaim> = {}) =>
  provePrintedOrder(page({ text }), order(change));
const reason = (p: Page, o = order()) =>
  provePrintedOrder(p, o).refusal?.reason;

describe("proving an order against the stored page", () => {
  it("accepts an order whose every value is printed", () => {
    expect(provePrintedOrder(page(), order())).toEqual({
      refusal: null,
      proof: {
        cardEndings: ["4242"],
        yearInferred: false,
        tenderInferred: false,
      },
    });
  });

  it.each<[string, Partial<ItemizedOrderClaim>]>([
    ["order number", { orderId: "TEST-1002" }],
    ["part of the order number", { orderId: "1001" }],
    ["prefix of the order number", { orderId: "TEST" }],
    ["year as an order number", { orderId: "2026" }],
    ["date", { orderedAt: "2026-02-04" }],
    ["total", { total: 25.01 }],
    ["subtotal", { subtotal: 21 }],
    ["title", { lines: [{ ...mug!, title: "Birch bowl" }, tray!] }],
    ["part of a title", { lines: [{ ...mug!, title: "Pine" }, tray!] }],
    ["amount", { lines: [{ ...mug!, amount: 12.01 }, tray!] }],
    ["quantity", { lines: [{ ...mug!, quantity: 3 }, tray!] }],
    ["count the page prints", { lines: [{ ...mug!, quantity: null }, tray!] }],
    [
      "amount from another item",
      { lines: [line("Pine mug", 8, 2), line("Oak tray", 12)] },
    ],
    ["charge", { charges: [charge("shipping", "Shipping", 4)] }],
    ["charge kind", { charges: [charge("tax", "Shipping", 5)] }],
    ["card", { payments: [{ ...visa!, cardLastFour: "7777" }] }],
    [
      "payment label, which is the total's",
      { payments: [{ ...visa!, label: "Grand total", cardLastFour: null }] },
    ],
    ["subtotal as the total", { total: 20, charges: [] }],
    [
      "item left out",
      { lines: [tray!], total: 20, charges: [charge("fee", "Pine mug", 12)] },
    ],
    [
      "grand total as an item's amount",
      { lines: [line("Oak tray", 25)], charges: [] },
    ],
  ])("refuses a misstated %s", (_what, change) => {
    expect(reason(page(), order(change))).toBe("not_printed");
  });

  it("refuses one printed row claimed twice", () => {
    const text = TEXT.replace("Pine mug\nQty: 2\n$12.00\n", "")
      .replace("$20.00", "$16.00")
      .replaceAll("$25.00", "$21.00");
    const change = {
      lines: [tray!, tray!],
      total: 21,
      payments: [{ ...visa!, amount: 21 }],
    };
    expect(prove(text, change).refusal?.reason).toBe("not_printed");
    const twice = text.replace(
      "Oak tray\n$8.00",
      "Oak tray\n$8.00\nOak tray\n$8.00",
    );
    expect(prove(twice, change).refusal).toBeNull();
  });

  it("refuses an omitted item when the page prints no subtotal", () => {
    const text = TEXT.replace("Subtotal\n$20.00\n", "");
    expect(prove(text).refusal).toBeNull();
    // The one line at the full total hides the other behind a missing sum.
    expect(
      prove(text.replace("Qty: 2\n", "").replaceAll("$25.00", "$13.00"), {
        lines: [tray!],
        total: 13,
        payments: [{ ...visa!, amount: 13 }],
      }).refusal,
    ).toMatchObject({
      reason: "not_printed",
      detail: expect.stringContaining("pine mug"),
    });
  });

  it("refuses an item from a recommendation section", () => {
    const text = `${TEXT.replace("Oak tray\n$8.00\n", "").replace("$20.00", "$12.00").replaceAll("$25.00", "$17.00")}
Recommended for you
Oak tray
$8.00`;
    const paid = { total: 17, payments: [{ ...visa!, amount: 17 }] };
    expect(prove(text, { ...paid, lines: [mug!] }).refusal).toBeNull();
    for (const lines of [[mug!, tray!], [line("Oak tray", 8)]])
      expect(prove(text, { ...paid, lines }).refusal?.reason).toBe(
        "not_printed",
      );
  });

  it("reads a count printed before each title", () => {
    const text = TEXT.replace("Pine mug\nQty: 2", "Qty: 2\nPine mug").replace(
      "Oak tray",
      "Qty: 1\nOak tray",
    );
    expect(prove(text).refusal).toBeNull();
    for (const quantity of [null, 1])
      expect(
        prove(text, { lines: [{ ...mug!, quantity }, tray!] }).refusal?.reason,
      ).toBe("not_printed");
  });

  it("refuses contradictory and unplaceable counts", () => {
    for (const text of [
      TEXT.replace("Qty: 2", "Qty: 2\nQty: 3"),
      // The count stands between two items and nothing says whose it is.
      TEXT.replace("Qty: 2\n$12.00", "$12.00\nSold by the maker\nQty: 2"),
    ])
      expect(prove(text).refusal?.reason).toBe("not_printed");
  });

  it("does not take a line about the item for its title", () => {
    const text = TEXT.replace("$12.00", "Sold by: Synthetic Goods\n$12.00");
    expect(prove(text).refusal).toBeNull();
    for (const title of [
      "Sold by: Synthetic Goods",
      "Subtotal",
      "Order details",
    ])
      expect(
        prove(text, { lines: [{ ...mug!, title }, tray!] }).refusal?.reason,
      ).toBe("not_printed");
  });

  it("accepts an item named after a charge", () => {
    const title = "Shipping boxes";
    expect(
      prove(TEXT.replace("Oak tray", title), {
        lines: [mug!, line(title, 8)],
      }).refusal,
    ).toBeNull();
  });

  it("takes a weight only from beside the title", () => {
    const weighed = { ...line("Oak chips", 8, 1.5), unit: "lb" };
    const text = TEXT.replace("Oak tray", "Oak chips\n1.5 lb");
    expect(prove(text, { lines: [mug!, weighed] }).refusal).toBeNull();
    // "Mug 12 oz", two of them, is not twelve ounces of mug.
    const mugs = { ...line("Mug 12 oz", 12, 12), unit: "oz" };
    expect(
      prove(TEXT.replace("Pine mug", "Mug 12 oz"), { lines: [mugs, tray!] })
        .refusal?.reason,
    ).toBe("not_printed");
  });

  it("does not read a count out of a title", () => {
    const title = "Soap, 12x more suds";
    expect(
      prove(TEXT.replace("Oak tray", title), {
        lines: [mug!, line(title, 8)],
      }).refusal,
    ).toBeNull();
  });

  it("takes only an order date", () => {
    const text = `${TEXT}\nDelivered February 9, 2026`;
    expect(prove(text).refusal).toBeNull();
    expect(prove(text, { orderedAt: "2026-02-09" }).refusal?.reason).toBe(
      "not_printed",
    );
  });

  it("accepts a yearless date only as the latest such day, and says so", () => {
    const text = TEXT.replace(
      "Order placed February 3, 2026",
      "Confirmed Feb 3",
    );
    expect(prove(text)).toMatchObject({ proof: { yearInferred: true } });
    for (const orderedAt of ["2025-02-03", "2027-02-03", "2026-02-04"])
      expect(prove(text, { orderedAt }).refusal?.reason).toBe("not_printed");
    expect(prove(text.replace("Confirmed", "Delivered")).refusal?.reason).toBe(
      "not_printed",
    );
  });

  it("keeps a charge's sign and kind", () => {
    const text = TEXT.replace("Shipping", "Discount")
      .replace("$5.00", "-$5.00")
      .replaceAll("$25.00", "$15.00");
    const paid = { total: 15, payments: [{ ...visa!, amount: 15 }] };
    const minus = charge("discount", "Discount", -5);
    expect(prove(text, { ...paid, charges: [minus] }).refusal).toBeNull();
    // A discount printed without its minus sign still lowers the total.
    expect(
      prove(text.replace("-$5.00", "$5.00"), { ...paid, charges: [minus] })
        .refusal,
    ).toBeNull();
    // Positive shipping is never a discount.
    expect(
      prove(TEXT.replaceAll("$25.00", "$15.00"), {
        ...paid,
        charges: [charge("discount", "Shipping", -5)],
      }).refusal?.reason,
    ).toBe("not_printed");
    // A printed discount the claim leaves out.
    expect(prove(text, { ...paid, charges: [] }).refusal?.reason).toBe(
      "not_printed",
    );
  });

  it("refuses a printed item count the claim does not reach", () => {
    expect(prove(`3 items in your order\n${TEXT}`).refusal).toBeNull();
    expect(prove(`4 items in your order\n${TEXT}`).refusal?.reason).toBe(
      "not_printed",
    );
  });

  it("reads a paying card only where the page prints a payment", () => {
    const text = TEXT.replace("Pine mug", "Pine mug\nSKU 4242").replace(
      "Visa ending in 4242",
      "Visa ending in 9999",
    );
    expect(prove(text).refusal?.reason).toBe("not_printed");
    expect(
      prove(text, {
        payments: [
          { ...visa!, label: "Visa ending in 9999", cardLastFour: "9999" },
        ],
      }),
    ).toMatchObject({ proof: { cardEndings: ["9999"] } });
    expect(
      prove(`${TEXT}\nMastercard ending in 9999 $25.00`).refusal?.reason,
    ).toBe("order_unclear");
  });

  it("refuses a payment that is not the whole total, claimed or not", () => {
    const text = TEXT.replace(
      "Visa ending in 4242 $25.00",
      "Visa ending in 4242 $15.00\nPayPal ending in 4242 $10.00",
    );
    for (const payments of [
      [],
      [{ ...visa!, amount: 15 }],
      [{ ...visa!, amount: null }],
    ])
      expect(prove(text, { payments }).refusal).not.toBeNull();
  });

  it("says when the page names the payment but not its amount", () => {
    const text = TEXT.replace("4242 $25.00", "4242");
    expect(
      prove(text, { payments: [{ ...visa!, amount: null }] }),
    ).toMatchObject({ proof: { tenderInferred: true } });
    expect(prove(text).refusal?.reason).toBe("not_printed");
  });

  it("does not take a tracking number for an order number", () => {
    expect(
      prove(TEXT.replace("Order #", "Order tracking number")).refusal?.reason,
    ).toBe("not_printed");
  });

  it("reads each item from its own table row", () => {
    const text = TEXT.replace(/Pine mug[\s\S]*\$8\.00\n/u, "");
    const table = (mugCount: string) =>
      page({
        text,
        tables: [
          {
            rows: [
              ["Item", "Qty", "Price"],
              ["Pine mug", mugCount, "$12.00"],
              ["Oak tray", "1", "$8.00"],
            ],
          },
        ],
      });
    expect(reason(table("2"))).toBeUndefined();
    expect(reason(table("4"))).toBe("not_printed");
  });

  it("reads a page that prints its summary before its items", () => {
    const text = `Order placed February 3, 2026
Order # TEST-1001
Payment method
Visa ending in 4242
Order Summary
Item(s) Subtotal:
$20.00
Shipping & Handling:
$5.00
Total before tax:
$25.00
Estimated tax to be collected:
$0.00
Grand Total:
$25.00
Delivered February 9
2
Pine mug
Sold by: Synthetic Goods
$12.00
Oak tray
Sold by: Synthetic Goods
$8.00
Customers also bought
Birch bowl
$9.00`;
    const change = {
      charges: [charge("shipping", "Shipping & Handling", 5)],
      payments: [{ ...visa!, amount: null }],
    };
    expect(prove(text, change).refusal).toBeNull();
    expect(
      prove(text, { ...change, lines: [{ ...mug!, quantity: 1 }, tray!] })
        .refusal?.reason,
    ).toBe("not_printed");
  });

  it("reads an account page with a yearless date and glued words", () => {
    const text = `Order #TEST-1001
Confirmed Feb 3
2
Pine mug
Large
$12.00
1
Oak tray
$8.00
Subtotal · 3 items
$20.00
Shipping
$5.00
Total
USD $25.00
Payment
Visa ending in 4242
Synthetic Holder
$25.00 USDPaidFeb 3`;
    expect(prove(text)).toMatchObject({
      refusal: null,
      proof: { yearInferred: true, tenderInferred: false },
    });
  });

  it("tells a refund policy from a refund", () => {
    const policy =
      "If your item does not arrive, contact us for a full refund. Items must be returned unused.";
    expect(prove(`${TEXT}\n${policy}`).refusal).toBeNull();
    for (const event of [
      "Refund total $8.00",
      "This order has been refunded.",
      "Your refund was issued.",
      "Order canceled",
      `${policy} Your refund was issued.`,
    ])
      expect([event, prove(`${TEXT}\n${event}`).refusal?.reason]).toEqual([
        event,
        "order_unclear",
      ]);
  });

  it.each<[string, Partial<Page>, string]>([
    ["a challenge", { challenge: { detected: true } }, "page_unusable"],
    ["a cut page", { truncated: true }, "page_unusable"],
    ["cut order markup", { jsonLdSummary: '{"@type":' }, "page_unusable"],
    ["another currency", { text: `${TEXT}\nCharged €23.00` }, "order_unclear"],
    ["a gift card", { text: `${TEXT}\nGift card -$5.00` }, "order_unclear"],
    [
      "a gift card glued to its code",
      { text: `${TEXT}\nPayment\nGift card9ZZ9\n$25.00 USDPaidFeb 3` },
      "order_unclear",
    ],
    [
      "part payments under labels no one knows",
      { text: `${TEXT}\nPayment\nMug money\n$20.00\nTray money\n$5.00` },
      "order_unclear",
    ],
    [
      "a second linked order",
      { visibleOrders: [{ orderId: "TEST-2002", linkRef: "L1" }] },
      "order_unclear",
    ],
    [
      "a second order in plain text",
      { text: `${TEXT}\nExchanged from order #TEST-2002` },
      "order_unclear",
    ],
  ])("refuses %s", (_what, change, expected) => {
    expect(reason(page(change))).toBe(expected);
  });
});
