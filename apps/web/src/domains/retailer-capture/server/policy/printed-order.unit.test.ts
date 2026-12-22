import {
  itemizedOrderClaim,
  type ItemizedOrderClaim,
} from "@cubby/schemas/purchase-itemization";
import { describe, expect, it } from "vite-plus/test";

import { printedCardEndings, printedOrderRefusal } from "./printed-order";

type Page = Parameters<typeof printedOrderRefusal>[0];

// Every order, item and amount here is synthetic.
const TEXT = `Order # TEST-1001
Order placed February 3, 2026
Pine mug
Qty: 2
$12.00
Oak tray
$8.00
Shipping
$5.00
Grand total $25.00
Visa ending in 4242 $25.00`;
const page = (change: Partial<Page> = {}): Page => ({
  kind: "order",
  title: "Order details",
  headings: [],
  text: TEXT,
  tables: [],
  challenge: { detected: false },
  truncated: false,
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
const reason = (p: Page, o = order()) => printedOrderRefusal(p, o)?.reason;

describe("proving an order against the stored page", () => {
  it("accepts an order whose every value is printed", () => {
    expect(printedOrderRefusal(page(), order())).toBeNull();
    expect(printedCardEndings(page())).toEqual(["4242"]);
  });

  it.each<[string, Partial<ItemizedOrderClaim>]>([
    ["order number", { orderId: "TEST-1002" }],
    ["part of the order number", { orderId: "1001" }],
    ["prefix of the order number", { orderId: "TEST" }],
    ["date", { orderedAt: "2026-02-04" }],
    ["total", { total: 25.01 }],
    ["subtotal", { subtotal: 21 }],
    ["title", { lines: [{ ...mug!, title: "Birch bowl" }, tray!] }],
    ["amount", { lines: [{ ...mug!, amount: 12.01 }, tray!] }],
    ["quantity", { lines: [{ ...mug!, quantity: 3 }, tray!] }],
    [
      "a count the page prints",
      { lines: [{ ...mug!, quantity: null }, tray!] },
    ],
    [
      "amounts under their own items",
      {
        lines: [
          { ...mug!, amount: 8 },
          { ...tray!, amount: 12 },
        ],
      },
    ],
    [
      "charge",
      { charges: [{ kind: "shipping", label: "Shipping", amount: 4 }] },
    ],
    ["card", { payments: [{ ...order().payments[0]!, cardLastFour: "7777" }] }],
  ])("refuses a misstated %s", (_what, change) => {
    expect(reason(page(), order(change))).toBe("not_printed");
  });

  it("does not take a tracking number for an order number", () => {
    expect(
      reason(page({ text: TEXT.replace("Order #", "Order tracking number") })),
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

  it.each<[string, Partial<Page>, string]>([
    ["a challenge", { challenge: { detected: true } }, "page_unusable"],
    ["a cut page", { truncated: true }, "page_unusable"],
    ["an order list", { kind: "order_list" }, "page_unusable"],
    ["cut order markup", { jsonLdSummary: '{"@type":' }, "page_unusable"],
    ["a refund", { text: `${TEXT}\nRefund total $8.00` }, "order_unclear"],
    ["another currency", { text: `${TEXT}\nCharged €23.00` }, "order_unclear"],
    [
      "a second order",
      { visibleOrders: [{ orderId: "TEST-2002", linkRef: "L1" }] },
      "order_unclear",
    ],
  ])("refuses %s", (_what, change, expected) => {
    expect(reason(page(change))).toBe(expected);
  });
});
