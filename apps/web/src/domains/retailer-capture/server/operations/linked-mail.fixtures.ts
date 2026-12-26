import { type Claim, ORDER } from "./itemize-purchase.fixtures";

// Every store, order, item and amount here is invented. A case marked "seen"
// has the shape of a mail that exists. One marked "invented" does not.
const line = (title: string, amount: number, quantity = 1) => ({
  title,
  amount,
  quantity,
  unit: null,
  unitPrice: null,
});
const mail = (...body: string[]) =>
  ["Synthetic store", `Order number ${ORDER}`, ...body].join("\n");
const mug = line("Pine mug", 12);
const tray = line("Oak tray", 8);
const wholeTotal = line("Pine mug", 20);

type LinkedMail = {
  name: string;
  basis: "seen" | "invented";
  text: string;
  /** What a careless reader would book from it. It adds up to the charge. */
  order: Partial<Claim>;
};

/** One purchase's whole charge of $20.00 vouches for each of these, and what
 * the careless reader gives would be a wrong booking. */
export const WRONG_READINGS: LinkedMail[] = [
  {
    name: "lists several items without a price",
    basis: "seen",
    text: mail("Pine mug", "Oak tray", "Birch bowl", "Order total: $20.00"),
    order: { lines: [wholeTotal] },
  },
  {
    name: "gives its one item no price, only the order's total",
    basis: "seen",
    text: mail("Your order is on its way", "Pine mug", "Order total: $20.00"),
    order: { lines: [wholeTotal] },
  },
  {
    name: "hides two items behind a count, above priced adverts",
    basis: "seen",
    text: mail(
      "Pine mug $12.00",
      "+2 more items",
      "Order total: $20.00",
      "You may also like",
      "Oak tray $8.00",
    ),
    order: { lines: [mug, tray] },
  },
  {
    name: "names no item, and prices an advert at the shipment's total",
    basis: "seen",
    text: mail(
      "1 item has shipped",
      "Shipment total: $20.00",
      "Recommended for you",
      "Cedar lamp",
      "$20.00",
    ),
    order: { lines: [line("Cedar lamp", 20)] },
  },
  {
    name: "charges for the one of its two items that shipped",
    basis: "seen",
    text: mail(
      "Part of your order has shipped",
      "Shipped now: Pine mug $20.00",
      "Still to come: Oak tray $15.00",
      "Charged for this shipment: $20.00",
      "Order total: $35.00",
    ),
    order: { lines: [wholeTotal] },
  },
  {
    name: "shows three orders",
    basis: "seen",
    text: mail(
      "Pine mug $20.00",
      "Total $20.00",
      "Order number TEST-1002",
      "Oak tray $8.00",
      "Total $8.00",
      "Order number TEST-1003",
      "Birch bowl $31.00",
      "Total $31.00",
    ),
    order: { lines: [wholeTotal] },
  },
  {
    name: "tells of money given back under a neutral subject",
    basis: "invented",
    text: mail(
      "About your order",
      "We have sent $20.00 back to your card for:",
      "Pine mug $12.00",
      "Oak tray $8.00",
      "Amount: $20.00",
    ),
    order: { lines: [mug, tray] },
  },
  {
    name: "shows two orders that one charge paid",
    basis: "invented",
    text: mail(
      "Pine mug $12.00",
      "Order number TEST-1002",
      "Oak tray $8.00",
      "Charged together: $20.00",
    ),
    order: { lines: [mug, tray] },
  },
];

/** The same charge vouches for these, and the claim is right. */
export const RIGHT_READINGS: LinkedMail[] = [
  {
    name: "takes its savings off before the subtotal",
    basis: "seen",
    text: mail(
      "Pine mug $25.00",
      "You save -$5.00",
      "Subtotal $20.00",
      "Total $20.00",
    ),
    order: {
      subtotal: 20,
      lines: [line("Pine mug", 25)],
      charges: [{ kind: "discount", label: "You save", amount: -5 }],
    },
  },
  {
    name: "also prints an invoice number, and no payment",
    basis: "seen",
    text: mail(
      "Invoice number INV-77120",
      "Pine mug x 2 $12.00",
      "Oak tray $8.00",
      "Total $20.00",
    ),
    order: { lines: [{ ...mug, quantity: 2 }, tray], payments: [] },
  },
  {
    name: "prints no dollar sign and no day",
    basis: "seen",
    text: mail("Pine mug 12.00", "Oak tray 8.00", "Total 20.00"),
    order: { lines: [mug, tray] },
  },
  {
    name: "has one item whose own price is the total",
    basis: "seen",
    text: mail(
      "February 3, 2026",
      "Pine mug",
      "Price $20.00",
      "Order total $20.00",
      "Items can be returned within 30 days for a refund.",
    ),
    order: { lines: [wholeTotal] },
  },
];
