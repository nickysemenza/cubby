import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { provenCard, readingsGiveCard } from "./printed-order";

const page = (
  payment: string,
  { total = "Order total $20.00", headings = [] as string[] } = {},
) =>
  fromPartial<BrowserCommandObservation>({
    finalUrl: "https://store.example/orders/SYN-1001",
    title: "Order details",
    kind: "order",
    headings,
    text: `Order SYN-1001\n${total}\n${payment}`,
    tables: [],
  });
const VISA = "Payment method\nVisa ending in 4242";

it.each([
  [
    "a card's product name",
    4543n,
    `Payment method
Premier Visa •••• 4242
Earns 5% back on all items See terms and conditions
Order Summary
Item(s) Subtotal:
$45.43
Shipping & Handling:
$0.00
Total before tax:
$45.43
Grand Total:
$45.43`,
  ],
  [
    "a payment summary",
    5430n,
    `Total
$54.30 (1 item)
Pine mug
Payment summary
Visa credit card ending in 4242
alex example
$54.30
Total Paid
$54.30`,
  ],
  [
    "a name before the card",
    2000n,
    `Total (Paid)
$20.00
Payment Method
Alex Example
xxxx-xxxx-xxxx-4242`,
  ],
  [
    "a payment with its day",
    339213n,
    `Order total $3,392.13
Payments
Credit Card x4242, 12/17/2024
$3,392.13`,
  ],
])("reads %s", (_what, total, text) => {
  expect(provenCard([page("", { total: text })], total)).toBe("4242");
});

it.each([
  "Payment method\nVisa ending in 4242 $20.00",
  "Payment method\nEnding in 4242",
  "Payment method\n•••• 4242",
  "Payment method: Visa •••• 4242",
  "Paid $20.00 with Visa •••• 4242",
  "Payment\nVisa\n•••• 4242\nCharged on Dec 21, 2026",
  "Paid with\nVisa •••• 4242",
  "Billed to card ending 4242\nVisa ending in 4242",
])("takes the card a page names in its payment: %j", (text) => {
  expect(provenCard([page(text)], 2000n)).toBe("4242");
});

it.each([
  "Payment method\nVisa $20.00",
  "Payment method\nVisa $20.00\nContact phone\n•••• 4242",
  "Payment method\nVisa\nContact phone ending in 4242",
  "Payment method\nContact phone\n•••• 4242",
  "Payment method\nShipping address:\n•••• 4242",
  "Payment method\nVisa 12/27\n•••• 4242",
  "Payment method\nVisa\nAlex Example\n•••• 4242",
  "Payment method\nAlex Example\nLocker ending in 4242",
  "Payment declined: Visa ending in 4242",
  "Saved payment method\nVisa ending in 4242",
  "Payment method\nVisa\nSaved cards\nVisa ending in 4242",
  "Payment method\nVisa $20.00\nYour cards\nVisa ending in 4242",
  "Payment methods\nVisa ending in 4242",
  "Payment method\nVisa $20.00\nSaved cards\nPayment method: Visa ending in 4242",
  "Other payment methods\nPayment method: Visa ending in 4242",
  "Stored card\nPaid with Visa ending in 4242",
  `${VISA}\nYour cards\nVisa ending in 4242`,
  "Default payment method\nVisa ending in 4242",
  "Your cards\nVisa ending in 4242",
  "Pay with Visa ending in 4242",
  "Payment method\nVisa\nAmount\n$20.00\nVisa ending in 4242",
  "Payment method\nVisa ending in 4242\nVisa ending in 4343",
  "Payment method\nVisa ending in 4242 $25.00",
  "Payment method\nVisa ending in 4242\n$25.00",
])("takes no card from a page that does not: %j", (text) => {
  expect(provenCard([page(text)], 2000n)).toBeNull();
});

it("ends a payment at the next heading", () => {
  const text = "Payment method\nCard\nVisa ending in 4242";
  expect(provenCard([page(text, { headings: ["Card"] })], 2000n)).toBeNull();
  const saved = page(VISA, { headings: ["Your payment methods"] });
  expect(provenCard([saved], 2000n)).toBeNull();
});

it.each([
  "Subtotal $20.00",
  "Subtotal $20.00\nShipping $5.00\nAmount charged $25.00",
  "Order total $25.00\nTotal $20.00",
  "Order total $20.00\nAmount paid\n$25.00",
  "Order total $25.00 (including tax)\nTotal $20.00",
  "Order total (1 item)\n$25.00\nTotal $20.00",
  "Your order total is $25.00 after savings\nTotal $20.00",
  "Total including tax $25.00\nTotal $20.00",
])("needs one clear total: %j", (total) => {
  expect(provenCard([page(VISA, { total })], 2000n)).toBeNull();
});

it.each([
  "Subtotal $18.00\nOrder total before tax $18.00\nOrder total $20.00",
  "Order total savings $5.00\nTotal $20.00 (1 item)\nGrand total $20.00",
  "Order total refunded $0.00\nOrder total $20.00",
])("leaves other sums out of the total: %j", (total) => {
  expect(provenCard([page(VISA, { total })], 2000n)).toBe("4242");
});

it("needs the same of every read", () => {
  const read = page(VISA);
  expect(provenCard([read, read], 2000n)).toBe("4242");
  expect(provenCard([read, read], null)).toBeNull();
  expect(provenCard([], 2000n)).toBeNull();
  for (const other of [
    page(VISA.replace("4242", "4343")),
    page("Payment method\nVisa"),
    page(VISA, { total: "Subtotal $20.00" }),
  ]) {
    expect(provenCard([read, other], 2000n)).toBeNull();
    expect(provenCard([other, read], 2000n)).toBeNull();
  }
});

it("needs the card from both readings", () => {
  const reading = (cardLastFour: string | null) =>
    fromPartial<BrowserExtractedOrder>({
      payments: [{ label: "Card", cardLastFour, amount: 20, tender: "card" }],
    });
  const gives = (other: string | null) =>
    readingsGiveCard("4242", [reading("4242"), reading(other)]);
  expect([gives("4242"), gives(null), gives("4343")]).toEqual([
    true,
    false,
    false,
  ]);
});
