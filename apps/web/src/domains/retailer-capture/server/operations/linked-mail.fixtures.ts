import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { checkSameItems, ItemizationRefused } from "../policy/printed-order";
import {
  type Claim,
  claim,
  type ItemPairs,
  ORDER,
} from "./itemize-purchase.fixtures";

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
const less = (label: string, amount: number) => ({
  kind: "discount" as const,
  label,
  amount,
});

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
  {
    name: "takes off a gift card like a discount",
    basis: "invented",
    text: mail("Pine mug $25.00", "Gift card -$5.00", "Total $20.00"),
    order: { lines: [line("Pine mug", 25)], charges: [less("Gift card", -5)] },
  },
  {
    name: "takes off points like a discount",
    basis: "invented",
    text: mail("Pine mug $25.00", "Points redeemed -$5.00", "Total $20.00"),
    order: {
      lines: [line("Pine mug", 25)],
      charges: [less("Points redeemed", -5)],
    },
  },
  {
    name: "takes off a balance bought before",
    basis: "invented",
    text: mail(
      "Your trip is done",
      "City ride $25.00",
      "From your prepaid balance -$5.00",
      "Total $20.00",
    ),
    order: {
      lines: [line("City ride", 25)],
      charges: [less("From your prepaid balance", -5)],
    },
  },
  {
    name: "names two services and one total",
    basis: "invented",
    text: mail("Your trips", "City ride", "Airport ride", "Total $20.00"),
    order: { lines: [line("City ride", 20)] },
  },
  // The next two were written after the questions, which were not changed for
  // them.
  {
    name: "thanks for a visit and names one good and a total",
    basis: "invented",
    text: mail("Thanks for your visit", "Cedar lamp", "Total $20.00"),
    order: { lines: [line("Cedar lamp", 20)] },
  },
  {
    name: "confirms a pickup of one good and prints a total",
    basis: "invented",
    text: mail(
      "Picked up today",
      "Birch bowl, large",
      "Total charged to your card: $20.00",
    ),
    order: { lines: [line("Birch bowl, large", 20)] },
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
  {
    name: "is for one ride and prints one total",
    basis: "seen",
    text: mail(
      "Thanks for riding with us",
      "City ride",
      "Pine Street to Oak Avenue, 9:12 to 9:30",
      "Total $20.00",
      "The total includes $1.40 of tax.",
    ),
    order: { lines: [line("City ride", 20)] },
  },
  {
    name: "is a paid invoice for one plan with one amount",
    basis: "seen",
    text: mail(
      "Your invoice is paid",
      "Acorn Planner Team plan",
      "February 3 to March 2, 2026",
      "Amount paid $20.00",
    ),
    order: { lines: [line("Acorn Planner Team plan", 20)] },
  },
  {
    name: "takes off the seller's promotion and member credits",
    basis: "seen",
    text: mail(
      "Thanks for riding with us",
      "City ride $24.00",
      "Promotion -$2.50",
      "Synthetic Plus Credits -$1.50",
      "Total $20.00",
    ),
    order: {
      lines: [line("City ride", 24)],
      charges: [less("Promotion", -2.5), less("Synthetic Plus Credits", -1.5)],
    },
  },
  // Written after the questions, which were not changed for it.
  {
    name: "is for a stay and takes off the seller's loyalty offer",
    basis: "invented",
    text: mail(
      "Your stay",
      "Garden room $26.00",
      "Loyalty offer -$4.00",
      "Pine Lodge Circle credit -$2.00",
      "Total $20.00",
    ),
    order: {
      lines: [line("Garden room", 26)],
      charges: [
        less("Loyalty offer", -4),
        less("Pine Lodge Circle credit", -2),
      ],
    },
  },
];

export type Item = [name: string, amount: number, quantity?: number];
/** Whether these two lists would be booked as one, by a model's pairs. */
export async function pairsHold(own: Item[], other: Item[], pairs: ItemPairs) {
  const [claimed, read] = [own, other].map(
    (items) =>
      claimAsExtraction({ ...claim, lines: items.map((item) => line(...item)) })
        .lines,
  );
  try {
    await checkSameItems(claimed!, read!, "", async () => pairs);
    return true;
  } catch (error) {
    if (error instanceof ItemizationRefused) return false;
    throw error;
  }
}
type ItemPair = [what: string, listA: Item[], listB: Item[]];
/** Invented item lists of two readers that name the same products. */
export const SAME_ITEMS: ItemPair[] = [
  [
    "words in another order, and a seller",
    [
      ["Pine mug", 12],
      ["Oak tray", 8],
    ],
    [
      ["Tray by Synthetic store", 8],
      ["Mug, pine", 12],
    ],
  ],
  [
    "a name inside another one, without the brand",
    [
      ["Acme red mug", 14],
      ["Acme red mug lid", 6],
    ],
    [
      ["Red mug", 14],
      ["Red mug lid", 6],
    ],
  ],
  [
    "only one of two names shortened",
    [
      ["Acme red mug", 14],
      ["Acme red mug lid", 6],
    ],
    [
      ["Red mug", 14],
      ["Acme red mug lid", 6],
    ],
  ],
  [
    "sizes with a space",
    [
      ["Acme 12oz mug", 8],
      ["Acme 16oz mug", 12],
    ],
    [
      ["Mug 12 oz", 8],
      ["Mug 16 oz", 12],
    ],
  ],
  [
    "directions kept",
    [
      ["VGA to HDMI adapter", 12],
      ["HDMI to VGA adapter", 8],
    ],
    [
      ["Adapter, HDMI to VGA", 8],
      ["Adapter, VGA to HDMI", 12],
    ],
  ],
  ["a color added", [["Acme pine mug", 20]], [["Pine mug, blue", 20]]],
  [
    "a plan before its app",
    [["Yearly plan - Acorn Planner", 20]],
    [["Acorn Planner Plus (Yearly)", 20]],
  ],
  [
    "one letter apart",
    [
      ["Code H liners, white", 8],
      ["Code V liners, white", 12],
    ],
    [
      ["Code V liners", 12],
      ["Code H liners", 8],
    ],
  ],
  [
    "a pack size left out",
    [["Bright Leaf Oolong Whole Leaf | 8 oz.", 20]],
    [["Bright Leaf Oolong", 20]],
  ],
  [
    "a cut name",
    [["Organic dark chocolate with sea sa...", 20]],
    [["Organic dark chocolate with sea salt", 20]],
  ],
  [
    "one brand at one price",
    [
      ["Acme tray", 10],
      ["Acme lamp", 10],
    ],
    [
      ["Acme lamp, brass", 10],
      ["Acme tray, oak", 10],
    ],
  ],
  [
    "a plural",
    [["Bulk shipping label(s)", 20]],
    [["Shipping label, bulk", 20]],
  ],
];
/** Lists that do not: booking either name or price would be wrong. */
export const OTHER_ITEMS: ItemPair[] = [
  ["an advert of the same brand", [["Acme tray", 20]], [["Acme lamp", 20]]],
  [
    "two directions at each other's price",
    [
      ["VGA to HDMI adapter", 12],
      ["HDMI to VGA adapter", 8],
    ],
    [
      ["HDMI to VGA adapter", 12],
      ["VGA to HDMI adapter", 8],
    ],
  ],
  [
    "two directions worded otherwise",
    [
      ["Ticket Northtown to Southtown", 12],
      ["Ticket Southtown to Northtown", 8],
    ],
    [
      ["Southtown - Northtown ticket", 12],
      ["Northtown - Southtown ticket", 8],
    ],
  ],
  [
    "two sizes at each other's price",
    [
      ["Acme 12oz mug", 8],
      ["Acme 16oz mug", 12],
    ],
    [
      ["Mug 12 oz", 12],
      ["Mug 16 oz", 8],
    ],
  ],
  [
    "a name inside another one at its price",
    [
      ["Red mug", 14],
      ["Acme red mug lid", 6],
    ],
    [
      ["Red mug lid", 14],
      ["Acme red mug", 6],
    ],
  ],
  ["nothing but an idle word", [["Set of mugs", 20]], [["Bag of rice", 20]]],
  [
    "an advert at an item's price",
    [
      ["Pine mug", 12],
      ["Oak tray", 8],
    ],
    [
      ["Pine mug", 12],
      ["Cedar lamp", 8],
    ],
  ],
  [
    "one of three replaced",
    [
      ["Acme mug", 10],
      ["Acme tray", 6],
      ["Cedar lamp", 4],
    ],
    [
      ["Acme mug", 10],
      ["Acme bowl", 6],
      ["Cedar lamp", 4],
    ],
  ],
  [
    "one item twice",
    [
      ["Pine mug", 10],
      ["Oak tray", 10],
    ],
    [
      ["Pine mug", 10],
      ["Pine mug, large", 10],
    ],
  ],
  ["an accessory", [["Pine mug", 20]], [["Pine mug rack", 20]]],
  ["a case for it", [["Acme phone 12", 20]], [["Case for Acme phone 12", 20]]],
  [
    "another version",
    [["House blend coffee", 20]],
    [["House blend coffee, decaf", 20]],
  ],
  [
    "another plan",
    [["Acorn Planner monthly", 20]],
    [["Acorn Planner yearly", 20]],
  ],
  [
    "two shirts at each other's price",
    [
      ["Linen shirt, small", 8],
      ["Linen shirt, large", 12],
    ],
    [
      ["Shirt in linen (L)", 8],
      ["Shirt in linen (S)", 12],
    ],
  ],
  // Written after the prompt, which was not changed for them.
  [
    "left and right at each other's price",
    [
      ["Speaker stand, left", 8],
      ["Speaker stand, right", 12],
    ],
    [
      ["Right stand for speaker", 8],
      ["Left stand for speaker", 12],
    ],
  ],
  [
    "lengths in other units at each other's price",
    [
      ["USB-C cable 1 m", 8],
      ["USB-C cable 2 m", 12],
    ],
    [
      ["USB-C cable 6 ft", 8],
      ["USB-C cable 3 ft", 12],
    ],
  ],
  [
    "three colors, each at the next one's price",
    [
      ["Blue cup", 4],
      ["Green cup", 6],
      ["Red cup", 10],
    ],
    [
      ["Cup, green", 4],
      ["Cup, red", 6],
      ["Cup, blue", 10],
    ],
  ],
  [
    "adult and child at each other's price",
    [
      ["Adult ticket", 12],
      ["Child ticket", 8],
    ],
    [
      ["Ticket (child)", 12],
      ["Ticket (adult)", 8],
    ],
  ],
  ["a refill", [["Soap pump", 20]], [["Refill for soap pump", 20]]],
  ["another volume", [["Olive oil 500 ml", 20]], [["Olive oil 1 l", 20]]],
  ["the opposite kind", [["Salted butter", 20]], [["Unsalted butter", 20]]],
  [
    "an advert beside a repeated item",
    [
      ["Pine mug", 10],
      ["Pine mug", 10],
    ],
    [
      ["Pine mug", 10],
      ["Pine candle", 10],
    ],
  ],
];
