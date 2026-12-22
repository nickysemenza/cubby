import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { agreedCard } from "./printed-order";

const page = (text: string) =>
  fromPartial<BrowserCommandObservation>({
    title: "Order details",
    headings: [],
    text,
    tables: [],
  });
const reading = (cardLastFour: string | null) =>
  fromPartial<BrowserExtractedOrder>({
    payments: [{ label: "Card", cardLastFour, amount: 20, tender: "card" }],
  });
const both = [reading("4242"), reading("4242")];

it.each([
  "Payment method\nVisa ending in 4242 $20.00",
  "Payment method\nEnding in 4242",
  "Payment method\n•••• 4242",
  "Paid $20.00 with Visa •••• 4242",
  "Billed to card ending 4242\nVisa ending in 4242",
])("takes the card a page names as the payment: %j", (text) => {
  expect(agreedCard(page(text), both)).toBe("4242");
});

it.each([
  "Payment method\nVisa $20.00",
  "Payment method\nVisa\nContact phone ending in 4242",
  "Payment method\nVisa\nSaved cards\nVisa ending in 4242",
  "Your cards\nVisa ending in 4242",
  "Payment method\nVisa ending in 4242\nVisa ending in 4343",
])("takes no card from a page that does not: %j", (text) => {
  expect(agreedCard(page(text), both)).toBeNull();
});

it("needs the card from both readings", () => {
  const text = page("Payment method\nVisa ending in 4242");
  for (const other of [null, "4343"])
    expect(agreedCard(text, [reading("4242"), reading(other)])).toBeNull();
});
