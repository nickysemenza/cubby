import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type { ItemizedOrderClaim } from "@cubby/schemas/purchase-itemization";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { type Item, pairsHold } from "../operations/linked-mail.fixtures";
import { claimAsExtraction } from "./ai-receipt-extraction";
import {
  checkSameItems,
  checkReadingsAgree,
  checkStoredPage,
  provenCard,
  readingsGiveCard,
  statesTotal,
} from "./printed-order";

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
  "Payment method\nVisaending 2026-03-06",
  "Payment method\nVisa postcardending in 4242",
  "Payment method\nVisaending in 4242ABC",
  "Payment method\nVisaending in 4242-1234",
  "Payment:\n- 4242",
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

describe("an order with a struck fee and a glued card", () => {
  const TEXT = `Order #: TEST-1001
Ordered on March 6, 2026
Pine mug $21.00
Item(s) Subtotal: $21.00
Delivery Fee: $9.95 $0.00
Bag Fee: $0.50
Driver tip: $5.00
Grand Total: $26.50
Payment method
Example Visaending in 4242
You're saving $9.95`;
  const BAG = { kind: "fee" as const, label: "Bag Fee", amount: 0.5 };
  const TIP = { kind: "tip" as const, label: "Driver tip", amount: 5 };
  function check(
    text: string,
    charges: ItemizedOrderClaim["charges"] = [],
    links: { label: string; href: string }[] = [],
    pages: BrowserCommandObservation[] = [],
    line: Partial<ItemizedOrderClaim["lines"][number]> = {},
    paidWhole = false,
  ) {
    const order: ItemizedOrderClaim = {
      orderId: "TEST-1001",
      orderedAt: "2026-03-06",
      currency: "USD",
      total: 26.5,
      subtotal: 21,
      lines: [
        {
          title: "Pine mug",
          quantity: 1,
          unit: null,
          unitPrice: null,
          amount: 21,
          ...line,
        },
      ],
      charges: [BAG, TIP, ...charges],
      payments: [
        {
          tender: "card",
          label: "Example Visa",
          amount: null,
          cardLastFour: "4242",
        },
      ],
      refunds: [],
      tenderNotes: [],
      tender: "single_payment",
      confidence: "high",
      warnings: [],
    };
    const page = fromPartial<BrowserCommandObservation>({
      title: "Order details",
      kind: "order",
      finalUrl: "https://shop.example/orders/invoice",
      headings: [],
      text,
      tables: [],
      links,
      challenge: { detected: false },
      truncated: false,
      observedAt: "2026-03-08T12:00:00.000Z",
    });
    const facts = checkStoredPage(page, order, [page, ...pages], paidWhole);
    const reading = claimAsExtraction(order);
    checkReadingsAgree(reading, reading, facts);
    return facts.cardEndings;
  }

  it("reads the card, and charges what is not struck", () => {
    expect(check(TEXT)).toEqual(["4242"]);
  });

  it("refuses a card both readers give and the page does not print", () => {
    expect(() => check(TEXT.replace("Visaending in 4242", "Visa"))).toThrow(
      expect.objectContaining({ reason: "not_printed", field: "payments" }),
    );
  });

  const paidWith = (payment: string) =>
    check(
      TEXT.replace("Payment method\nExample Visaending in 4242", () => payment),
    );
  it.each([
    "Payment:\n- 4242",
    "Payment: - 4242",
    "Payment\n\u2013 4242",
    "Payment method:\n* 4242",
    "Paid with: \u20224242",
    "Billed to\nxx4242",
  ])("reads a card printed without its name: %j", (payment) => {
    expect(paidWith(payment)).toEqual(["4242"]);
  });

  it.each([
    "Phone: - 4242",
    "Phone:\n- 4242",
    "Payment phone: - 4242",
    "Payment due - 4242",
    "Payment due:\n- 4242",
    "Payment - 4242",
    "Payment: 4242",
    "Payment:\n4242",
    "Payment: -4242",
    "Payment: - $4242",
    "Payment: - 4242.00",
    "Payment: - 4242 1111",
    "Payment: - 4242-1111",
    "Payment: 1111 - 4242",
    "Payment: - 42421",
    "Payment: - 4242 on file",
    "Payment:\nAlex Example\n- 4242",
    "Payment:\n- 4242\n- 1111",
    "Order payment: - 4242",
  ])("takes no unnamed card from %j", (payment) => {
    expect(() => paidWith(payment)).toThrow(
      expect.objectContaining({ reason: "not_printed", field: "payments" }),
    );
  });

  const MENU = "Store Credit & Refunds";
  const ACTIVITY = "https://shop.example/account/activity";
  const unclear = expect.objectContaining({ reason: "order_unclear" });
  /** The page with one more line, which is also the label of links. */
  const see = (line: string, ...hrefs: string[]) =>
    check(
      `${line}\n${TEXT}`,
      [],
      hrefs.map((href) => ({ label: line.split("\n")[0]!, href })),
    );
  it.each([MENU, "Returns & Orders", "Orders, returns and gift cards"])(
    "looks past a menu's %s",
    (line) => {
      expect(see(line, ACTIVITY)).toEqual(["4242"]);
    },
  );
  it.each([
    [MENU],
    [`${MENU}: $5.00`, ACTIVITY],
    [`${MENU}\n\n-$5.00`, ACTIVITY],
    [`${MENU}\nYour refund was issued`, ACTIVITY],
    [MENU, ACTIVITY, `${ACTIVITY}?orderId=TEST-1001`],
    [MENU, "https://shop.example/refunds/1001"],
    ["View refund status", ACTIVITY],
    ["Gift card & store credit", ACTIVITY],
    ["Refunded", ACTIVITY],
    ["Refund issued", ACTIVITY],
    ["Refunded $5.00", ACTIVITY],
    ["Order cancelled", ACTIVITY],
    ["Gift card applied $5.00", ACTIVITY],
    ["Split payment with store credit", ACTIVITY],
  ])("does not look past %j", (line, ...hrefs) => {
    expect(() => see(line, ...hrefs)).toThrow(unclear);
  });

  it.each([
    "Rewards Points:\n-$20.00\nGrand total $0.00",
    "Rewards Points:\n-$5.00\nGrand total $15.00",
    "Points (500 pts) \u2212$5.00",
    "500 points used",
  ])("refuses points that paid, on any page of the order: %j", (line) => {
    expect(() => check(`${TEXT}\n${line}`)).toThrow(unclear);
    expect(() => ends(`${TEXT}\n${line}`)).toThrow(unclear);
  });
  it.each([
    "Earn 3% rewards on this order",
    "You will earn 40 points",
    "Points earned: 40",
    "Rewards Points: -$0.00",
    "Reward Savings -$4.00",
  ])("takes a paid order that prints %j", (line) => {
    expect(check(`${TEXT}\n${line}`)).toEqual(["4242"]);
    expect(ends(`${TEXT}\n${line}`)).toEqual(["4242"]);
  });

  const HELP = "Need help with this order?";
  it.each(["Request item refund", "Request a refund", "Request refund"])(
    "looks past a help button on any page of the order: %s",
    (button) => {
      const text = `${HELP}\n${button}\nContact support\n${TEXT}`;
      expect(check(text)).toEqual(["4242"]);
      expect(ends(text)).toEqual(["4242"]);
      expect(ends(`${TEXT}\n${button}`)).toEqual(["4242"]);
    },
  );
  it.each([
    "Request item refund\n$5.00",
    "Request item refund\nApproved",
    "Request item refund\nIn progress",
    "Request item refund: approved",
    "Request item refund $5.00",
    "Request item refund - completed",
    "Item refund requested",
    "Request item refund\nContact support\nRefund issued",
    "Request item refund\nContact support\nGift card applied $5.00",
    "Request item refund\nContact support\nSplit payment",
  ])("does not look past %j beside the help", (lines) => {
    const text = `${HELP}\n${lines}\n${TEXT}`;
    expect(() => check(text)).toThrow(unclear);
    expect(() => ends(text)).toThrow(unclear);
  });

  it.each([
    "Your plan renews each month until you cancel by the day before.",
    "You may contact support for a full refund within 9 days of a renewal.",
    "Partial refunds are available where local rules require them.",
    "Refunds are only available if you cancel before the plan renews.",
    "Cancellations may be accepted if the parcel has not left.",
  ])("looks past how to cancel or get a refund later: %s", (line) => {
    expect(check(`${TEXT}\n${line}`)).toEqual(["4242"]);
  });
  it.each([
    "Your refunds are available where you paid.",
    "Refunds are available in your account.",
    "Refunds are available if needed: order cancelled",
    "Refunds are available if needed, and the partial refund was sent.",
    "Refunds are available where shown: $5.00",
    "Refunds are available if you ask. Refund issued",
    "Refunds are available if you ask.\nOrder cancelled",
    "Refunds are available if you paid with a gift card.",
    "Refunds are available if you ask, less the promo credit.",
  ])("does not look past %j as store terms", (line) => {
    expect(() => check(`${TEXT}\n${line}`)).toThrow(unclear);
  });

  // Capture drops a link whose address speaks of refunds.
  const ACCOUNT = `${TEXT}\nMy Account\nMy Orders\nAddress Book\n${MENU}`;
  const ends = (text: string, page: object = {}, href?: string) =>
    check(TEXT, [], href ? [{ label: MENU, href }] : [], [
      fromPartial<BrowserCommandObservation>({
        title: "Order details",
        kind: "order",
        finalUrl: "https://shop.example/orders/invoice",
        headings: [],
        text,
        tables: [],
        links: href ? [{ label: MENU, href }] : [],
        truncated: false,
        ...page,
      }),
    ]);
  it.each(["", "\n---", "\n---\nContact us"])(
    "looks past an unlinked menu entry with nothing under it: %j",
    (rest) => {
      expect(check(ACCOUNT + rest)).toEqual(["4242"]);
      expect(ends(ACCOUNT + rest)).toEqual(["4242"]);
    },
  );
  it.each([
    "\nRefund issued",
    "\n$5.00",
    "\nGift card",
    "\nMarch 9, 2026",
    "\n---\n$5.00",
    "\n---\nRefund issued",
  ])("does not look past one followed by %j", (rest) => {
    expect(() => check(ACCOUNT + rest)).toThrow(unclear);
  });
  it.each<[string, object, string?]>([
    ["a table shows a refund", { tables: [{ rows: [["Refund", "$5.00"]] }] }],
    [
      "a table shows a return",
      { tables: [{ rows: [["Item returned", "March 9"]] }] },
    ],
    ["a table is named so", { tables: [{ caption: MENU, rows: [["$5.00"]] }] }],
    ["a folded row shows credit", { collapsedItems: ["Store credit $5.00"] }],
    ["it is a heading of the page", { headings: [MENU] }],
    ["the text was cut", { truncated: true }],
    ["its link has a number", {}, "https://shop.example/refunds/1001"],
    ["its link has a query", {}, `${ACTIVITY}?orderId=TEST-1001`],
  ])("does not look past one when %s", (_why, page, href) => {
    expect(() => ends(ACCOUNT, page, href)).toThrow(unclear);
  });

  it("reads what the Run's other pages of the order say", () => {
    const other = (page: object) =>
      check(
        TEXT,
        [],
        [],
        [
          fromPartial<BrowserCommandObservation>({
            title: "Order details",
            kind: "order",
            finalUrl: "https://shop.example/orders/test-1001",
            headings: [],
            text: "Order cancelled",
            tables: [],
            links: [],
            ...page,
          }),
        ],
      );
    const details = "https://shop.example/details";
    const jsonLd = (orderNumber: string) =>
      JSON.stringify([{ "@type": "Order", orderNumber }]);
    const list = { kind: "order_list", finalUrl: details };
    for (const page of [
      {},
      { finalUrl: details, text: "Order #: TEST-1001\nRefunded $5.00" },
      { finalUrl: details, jsonLdSummary: jsonLd("TEST-1001") },
      { ...list, text: "Order #TEST-1001 \u2014 Refunded $5.00" },
      { ...list, text: "Order #TEST-1001\nCancelled\nOrder #TEST-1002" },
      { ...list, text: "", tables: [{ rows: [["TEST-1001", "Cancelled"]] }] },
    ])
      expect(() => other(page)).toThrow(unclear);
    for (const page of [
      { text: MENU, links: [{ label: MENU, href: ACTIVITY }] },
      { finalUrl: "https://shop.example/orders/test-1002" },
      { finalUrl: "https://shop.example/orders/test-1001-2" },
      { finalUrl: details, text: "Order #: TEST-1001-2\nOrder cancelled" },
      { finalUrl: details, jsonLdSummary: jsonLd("TEST-1001-2") },
      { finalUrl: details, jsonLdSummary: '[{"@type":"Pro' },
      { ...list, text: "Order #TEST-1001-2 \u2014 Refunded $5.00" },
      { ...list, text: "Order #TEST-1001\nOrder #TEST-1002\nCancelled" },
      {
        ...list,
        text: "Order cancelled\nOrder #TEST-1001",
        tables: [{ rows: [["TEST-1001"], ["TEST-1002", "Cancelled"]] }],
      },
    ])
      expect(other(page)).toEqual(["4242"]);
  });

  it("lets one whole charge outweigh words, but no order markup", () => {
    const beside = (page: object, paidWhole: boolean) =>
      check(
        `${TEXT}\nPaid by gift card? See the Refund Policy`,
        [],
        [],
        [
          fromPartial<BrowserCommandObservation>({
            title: "Order details",
            kind: "order",
            finalUrl: "https://shop.example/orders/test-1001",
            headings: [],
            text: "Order cancelled",
            tables: [],
            links: [],
            ...page,
          }),
        ],
        {},
        paidWhole,
      );
    const status = (orderStatus: string) => ({
      jsonLdSummary: JSON.stringify([
        { "@type": "Order", orderNumber: "TEST-1001", orderStatus },
      ]),
    });
    expect(beside({}, true)).toEqual(["4242"]);
    expect(() => beside({}, false)).toThrow(unclear);
    expect(() => beside(status("OrderCancelled"), true)).toThrow(unclear);
    for (const title of ["Refund of $26.50", "Order cancelled", "Your return"])
      expect(() => beside({ title }, true)).toThrow(unclear);
  });

  const weigh = (row: string, quantity: number, unit: string | null = "lb") =>
    check(TEXT.replace("Pine mug $21.00", `2\nPine mug\n${row}`), [], [], [], {
      quantity,
      unit,
    });
  it.each([
    "6.00 lb ($3.50/lb) $21.00",
    "2\n6.00 lb ($3.50/lb)\n$21.00\nWeight adjusted from est. 5.50 lb",
    "6 lb\n$3.50 / lb\n$21.00",
    "6 lb ($ 3.50/lb) $21.00",
    "6 lb ($3.50/lb)\nEstimated tax $0.00\n$21.00",
  ])("takes the weight of %j as its quantity, not a count", (row) => {
    expect(weigh(row, 6)).toEqual(["4242"]);
    const unprinted = expect.objectContaining({
      reason: "not_printed",
      field: "lines",
    });
    expect(() => weigh(row, 2, null)).toThrow(unprinted);
    expect(() => weigh(row, 5.5)).toThrow(unprinted);
  });
  it.each([
    "Est. 6.00 lb ($3.50/lb) $21.00",
    "Estimated weight: 6.00 lb ($3.50/lb) $21.00",
    "6.00 lb est. ($3.50/lb) $21.00",
    "6.00 lb ($3.50/lb) estimated $21.00",
  ])("takes no weight from %j", (row) => {
    expect(() => weigh(row, 6)).toThrow(
      expect.objectContaining({ reason: "not_printed", field: "lines" }),
    );
  });

  const FEE = {
    kind: "shipping" as const,
    label: "Delivery Fee",
    amount: 9.95,
  };
  const off = (label: string) => ({
    kind: "discount" as const,
    label,
    amount: -9.95,
  });
  it.each<[string, string, ItemizedOrderClaim["charges"]]>([
    ["a struck price", "$0.00", [FEE, off("Fee")]],
    ["a struck price before a word", "$0.00 (waived)", [FEE, off("Fee")]],
    ["a struck price before a currency", "$0.00 USD", [FEE, off("Fee")]],
    [
      "a savings summary, though its amount is printed elsewhere",
      "$0.00\nMember price $9.95",
      [FEE, off("You're saving")],
    ],
  ])("refuses %s as a charge", (_what, price, charges) => {
    const text = TEXT.replace("$9.95 $0.00", `$9.95 ${price}`);
    expect(() => check(text, charges)).toThrow(
      expect.objectContaining({ reason: "not_printed", field: "charges" }),
    );
  });

  it.each(["$1.50", "$ 1.50"])("refuses a struck %s printed twice", (price) => {
    const fee = { ...FEE, amount: 1.5 };
    const discount = { ...off("Delivery Discount"), amount: -1.5 };
    const text = TEXT.replace(
      "Delivery Fee: $9.95 $0.00",
      `Pears 1.50 lb\nDelivery Fee: ${price} $0.00\nDelivery Discount: ${price} $0.00`,
    );
    const unprinted = expect.objectContaining({
      reason: "not_printed",
      field: "charges",
    });
    expect(check(text)).toEqual(["4242"]);
    expect(() => check(text, [fee, discount])).toThrow(unprinted);
  });

  it("keeps the amounts of charges printed in columns", () => {
    const text = TEXT.replace(
      "Bag Fee: $0.50",
      "Tax Bag Fee\n$1.25 $0.50\nPromo -$1.25",
    );
    const tax = { kind: "tax" as const, label: "Tax", amount: 1.25 };
    const promo = { ...off("Promo"), amount: -1.25 };
    expect(check(text, [tax, promo])).toEqual(["4242"]);
  });
});

describe("a title that one reading gives longer", () => {
  const BOWL = "Garden Bowl  LARGE   No onion";
  const SIDE = "Side of Beans  Red";
  const MAIL = `Your order\n1x\n${BOWL}\n$12.00\n1x\n${SIDE}\n$8.00`;
  /** Two items by title, as one reader gave them. */
  const reading = (bowl: string, side = SIDE) =>
    fromPartial<BrowserExtractedOrder>({
      orderId: "TEST-1001",
      orderedAt: "2026-03-06",
      currency: "USD",
      total: 20,
      subtotal: null,
      lines: [
        { title: bowl, quantity: 1, unit: null, amount: 12 },
        { title: side, quantity: 1, unit: null, amount: 8 },
      ],
      charges: [],
      payments: [
        { tender: "card", label: "Visa", amount: 20, cardLastFour: "4242" },
      ],
    });
  const agree = (claimed: BrowserExtractedOrder, read: BrowserExtractedOrder) =>
    checkReadingsAgree(claimed, read, {
      lines: MAIL.split("\n").map((line) =>
        line.toLowerCase().replace(/\s+/gu, " "),
      ),
      cardEndings: ["4242"],
      yearInferred: false,
    });
  const refused = expect.objectContaining({
    reason: "readings_disagree",
    field: "lines",
  });

  it.each([
    ["Garden Bowl", "Side of Beans"],
    ["Garden Bowl LARGE", SIDE],
    ["garden", "Side"],
  ])("agrees with %j, %j on either side and any page", (bowl, side) => {
    const [whole, part] = [reading(BOWL), reading(bowl, side)];
    expect(() => agree(whole, part)).not.toThrow();
    expect(() => agree(part, whole)).not.toThrow();
  });

  it("takes a longer claim that ends as the reader's title", () => {
    expect(() => agree(reading(BOWL), reading("No onion"))).not.toThrow();
  });

  it.each<[string, [string, number], [string, number]]>([
    ["swapped", ["Garden Bowl", 8], ["Side of Beans", 12]],
    ["swapped between titles alike", ["Garden Bowl", 8], ["Garden", 12]],
    ["on two titles alike", ["Garden Bowl", 12], ["Garden Bowl", 8]],
  ])("refuses prices %s", (_what, ...items) => {
    const alike = _what.includes("alike");
    const claimed = reading(BOWL, alike ? "Garden Bowl SMALL" : SIDE);
    const read = {
      ...claimed,
      lines: items.map(([title, amount], at) => ({
        ...claimed.lines[at]!,
        title,
        amount,
      })),
    };
    expect(() => agree(claimed, read)).toThrow(refused);
    expect(() => agree(read, claimed)).toThrow(refused);
  });

  it("refuses prices swapped beside a title that both readings give", () => {
    const priced = (...items: [string, number][]) => ({
      ...reading(BOWL),
      lines: items.map(([title, amount], at) => ({
        ...reading(BOWL).lines[at]!,
        title,
        amount,
      })),
    });
    const claimed = priced(["Garden Bowl", 8], ["Garden Bowl Large Hot", 12]);
    const read = priced(["Garden Bowl", 12], ["Garden Bowl Large", 8]);
    expect(() => agree(claimed, read)).toThrow(refused);
    expect(() => agree(read, claimed)).toThrow(refused);
  });

  describe("where only case or a sign tells two items apart", () => {
    const priced = (...[one, two]: [string, number][]) => ({
      ...reading(BOWL),
      lines: [one!, two!].map(([title, amount], at) => ({
        ...reading(BOWL).lines[at]!,
        title,
        amount,
      })),
    });
    it.each([
      ["1 MΩ", "1 mΩ"],
      ["100 Mb/s", "100 MB/s"],
      ["+5 V", "-5 V"],
    ])("tells %s from %s", (one, two) => {
      const right = priced([one, 12], [two, 8]);
      const swapped = priced([one, 8], [two, 12]);
      const turned = priced([two, 8], [one, 12]);
      expect(() => agree(right, turned)).not.toThrow();
      expect(() => agree(swapped, right)).toThrow(refused);
    });

    it("refuses where one reading drops the case that tells them apart", () => {
      const right = priced(["1 MΩ", 12], ["1 mΩ", 8]);
      const capitals = priced(["1 MΩ", 12], ["1 MΩ", 8]);
      expect(() => agree(right, capitals)).toThrow(refused);
      expect(() => agree(capitals, right)).toThrow(refused);
    });

    it("still takes names in capitals, also one name at two prices", () => {
      const mugs = priced(["Pine mug", 12], ["Oak tray", 8]);
      const twice = priced(["Pine mug", 12], ["Pine mug", 8]);
      for (const own of [mugs, twice]) {
        const lines = own.lines.map((line) => ({
          ...line,
          title: line.title.toUpperCase(),
        }));
        expect(() => agree(own, { ...own, lines })).not.toThrow();
        expect(() => agree({ ...own, lines }, own)).not.toThrow();
      }
    });
  });

  it.each([
    ["only the variant", "LARGE No onion", BOWL],
    ["half a word", BOWL, "Garden Bo"],
    ["another item", BOWL, "Garden Soup"],
    ["the other item's words", BOWL, "Side of Beans"],
  ])("refuses %s", (_what, claimed, read) => {
    expect(() => agree(reading(claimed), reading(read))).toThrow(refused);
  });
});

describe("a mail's own total", () => {
  it.each([
    "Order total $40.00",
    "Order Total: $40.00 USD",
    "Grand total\n$40.00",
    "Total (3 items): US$40.00",
    "Subtotal $36.00\nTax $4.00\nTotal $40.00\nTotal paid $40.00",
    "Order is paid and confirmed\nTotal $40.00\nCharged to Visa ending in 4242",
  ])("is stated by %j", (text) => {
    expect(
      statesTotal(text, 40, [
        { amount: 36, lineKind: "principal" },
        { amount: 4, lineKind: "tax" },
      ]),
    ).toBe(true);
  });
});

describe("a confirmation's layout", () => {
  const ITEMS = "Workshop admission\n$30.00\nWorkshop kit\n$10.00";
  const TOTAL = "Order total\n$40.00";
  const VISA_LINE = "Visa ending in 4242";
  const states = (...parts: string[]) =>
    statesTotal(parts.join("\n"), 40, [
      { amount: 30, lineKind: "principal" },
      { amount: 10, lineKind: "principal" },
    ]);

  it.each([
    [
      "one card after a summary",
      `${ITEMS}\nSubtotal\n$40.00\nShipping\n$0.00\nTax\n$0.00\n${TOTAL}\nPayment method\n${VISA_LINE}`,
    ],
    [
      "the card and its whole charge on lines of their own",
      `${ITEMS}\n${TOTAL}\nPayment\n${VISA_LINE}\n$40.00`,
    ],
    [
      "the payment before the items",
      `Order total $40.00\nPaid with ${VISA_LINE}\nBilling address\n12 Sample Street\nYour items\n${ITEMS}`,
    ],
    [
      "a wallet, a delivery day and a refund policy",
      `Workshop admission $30.00\nWorkshop kit $10.00\nTotal: $40.00\nPayPal\nArrives Sep 24\nRefund policy: 30 days`,
    ],
    [
      "a sentence about payments above a price",
      `Order total $40.00\nWe send this mail once your payment is confirmed and your order is on its way\n$30.00 Workshop admission`,
    ],
  ])("states its total with %s", (_, text) => {
    expect(states(text)).toBe(true);
  });

  it.each([
    [
      "a gift card and the rest on a card",
      "Gift card applied: $15.00\nCard payment amount:\n$25.00",
    ],
    ["a labelled part payment", "Payment:\n$25.00"],
    ["the reader's part payment", "Your payment:\n$25.00"],
    ["what is left to pay", "Amount to pay:\n$25.00"],
    ["a part payment without a currency", "Payment:\n25"],
    [
      "two cards, each figure on its own line",
      `${VISA_LINE}\n$25.00\nMastercard ending in 1111\n$15.00`,
    ],
    [
      "a card's part below its label and its name",
      `Payment\n${VISA_LINE}\n$25.00`,
    ],
    [
      "a sentence above the card's part",
      `We have charged the amount below to the card you gave us today\n$25.00`,
    ],
    ["a card's part on its own line", `${VISA_LINE} - $25.00`],
    ["the part above its card", `$25.00\nCharged to ${VISA_LINE}`],
    ["a wallet and a card", "PayPal\n$25.00\nVisa\n$15.00"],
    [
      "two tenders with names we do not know",
      "Shopbux $15.00\nOtherpay $25.00",
    ],
    ["two halves", "Shopbux $20.00\nOtherpay $20.00"],
    [
      "a gift card without its figure",
      `Paid with a gift card and ${VISA_LINE}`,
    ],
    ["store credit", "Store credit\n-$15.00"],
    ["points", "1,500 points redeemed"],
    ["a voucher", "Used voucher SYNTH15"],
    ["a deposit", "Deposit today\n$10.00\nRemaining at pickup\n$30.00"],
    ["installments", "4 interest-free payments of $10.00"],
    ["a preorder", "Pre-order: your card is charged at release"],
    ["a refund line", `Refund to ${VISA_LINE}\n$10.00`],
    ["a refund without its figure", "One item was refunded"],
    [
      "two shipments charged apart",
      "Shipment 1\n$30.00\nShipment 2\n$10.00\nEach shipment is charged when it leaves",
    ],
    ["a table of labels, then of figures", "Gift card\nCard\n$15.00\n$25.00"],
    [
      "cash on delivery for a part",
      "Paid online\n$25.00\nCash at pickup\n$15.00",
    ],
  ])("asks about %s", (_, payment) => {
    expect(states(ITEMS, TOTAL, payment)).toBe(false);
  });

  it.each([
    "Payment\nVisa\nEnding in 4242\nApproved\n$25.00",
    "Mastercard\nxxxx 1111\n15.00\nVisa\nxxxx 4242\n25.00",
    "Rewards: $15.00\nVisa ending in 4242",
    "Trade-in value\n$15.00",
    "Half now: $20.00",
    "You covered $15.00 with Shopbux",
    "Tendered\n$50.00\nChange\n$10.00",
    "Charged now\n$0.00\nCharged when shipped\n$40.00",
    "The final charge may vary once we weigh your items",
    "Cash on delivery",
    "Payment failed",
    "Total paid $40.00\nShopbux $15.00\nOtherpay $25.00",
  ])("asks about %j", (payment) => {
    expect(states(ITEMS, TOTAL, payment)).toBe(false);
  });

  it.each([
    "Total paid $40.00\nRewards redemption: $15.00\n•••• 4242: $25.00",
    "Total paid $40.00\nShopbux: $15.00\n•••• 4242: $25.00",
    "Total paid $40.00\nShopbux: $15.00\n**** 4242\n$25.00",
    "Total paid $40.00\nSNAP $15.00",
    "Total paid $40.00\nCash $20.00\nxxxx 4242 $20.00",
    "Total charged $40.00\nShopbux $12.00",
    "Amount paid $40.00\nShopbux $12.00",
    `Payment method: ${VISA_LINE}\n$0.00\nRewards redemption: $40.00`,
    `Payment method: ${VISA_LINE}\n$0.00\nCash: $40.00`,
    `Payment method: ${VISA_LINE}\n$0.00\nSNAP: $40.00`,
    `${VISA_LINE}: $0.00\nShopbux: $40.00`,
    "•••• 4242\n$0.00\nShopbux: $40.00",
    `${VISA_LINE}\nShopbux $12.00`,
    `Shopbux $12.00\n${VISA_LINE}\nTotal paid $40.00`,
    `Shopbux $12.00\n${VISA_LINE}\nTotal paid\n$40.00`,
  ])("asks when a price of the order can be a payment: %j", (payment) => {
    const lines = [20, 15].map((amount) => ({
      amount,
      lineKind: "principal" as const,
    }));
    expect(
      statesTotal(
        `Shirt $20.00\nHat $15.00\nShipping $5.00\n${TOTAL}\n${payment}`,
        40,
        [...lines, { amount: 5, lineKind: "shipping" }],
      ),
    ).toBe(false);
  });

  it("takes another price only beside a payment of the whole total", () => {
    const offer = "Workshop kit was $12.00";
    expect(states(ITEMS, TOTAL, offer)).toBe(false);
    expect(states(ITEMS, TOTAL, offer, `${VISA_LINE}\n$40.00`)).toBe(true);
    expect(
      states(ITEMS, TOTAL, offer, "•••• 4242\n9/20/26 1:05 PM\n$40.00"),
    ).toBe(true);
  });
});

describe("the pairs a model made of two readings' names", () => {
  const items = (...of: Item[]) => of;
  const claimed = items(["Acme pine mug", 12], ["Acme oak tray", 8]);
  const read = items(["Tray, oak", 8], ["Mug, pine", 12]);
  type Pairs = Parameters<typeof pairsHold>[2];

  it("hold when each item has its own", async () => {
    const pairs: Pairs = [
      { a: 1, b: 2 },
      { a: 2, b: 1 },
    ];
    expect(await pairsHold(claimed, read, pairs)).toBe(true);
  });

  it.each([
    ["1 MΩ", "1 mΩ"],
    ["100 Mb/s", "100 MB/s"],
  ])("tell %s from %s", async (one, two) => {
    const own = items([one, 12], [two, 8]);
    const pairs: Pairs = [
      { a: 1, b: 1 },
      { a: 2, b: 2 },
    ];
    expect(await pairsHold(own, items([one, 8], [two, 12]), pairs)).toBe(false);
    expect(await pairsHold(own, items([two, 8], [one, 12]), [])).toBe(true);
  });

  it("need no model for the one item of both", async () => {
    const one = items(["Trip fare", 12]);
    expect(await pairsHold(items(["Harbor X", 12]), one, [])).toBe(true);
    expect(await pairsHold(items(["Harbor X", 11]), one, [])).toBe(false);
    expect(await pairsHold(items(["Harbor X", 12, 2]), one, [])).toBe(true);
    const more = items(["Trip fare", 12], ["Tip", 2]);
    expect(await pairsHold(one, more, [])).toBe(false);
  });

  it.each<[string, Item[], Pairs]>([
    [
      "prices are swapped",
      items(["Tray, oak", 12], ["Mug, pine", 8]),
      [
        { a: 1, b: 2 },
        { a: 2, b: 1 },
      ],
    ],
    [
      "a count differs",
      items(["Tray, oak", 8, 2], ["Mug, pine", 12]),
      [
        { a: 1, b: 2 },
        { a: 2, b: 1 },
      ],
    ],
    [
      "an item has none",
      read,
      [
        { a: 1, b: 2 },
        { a: 2, b: "none" },
      ],
    ],
    [
      "an item is unsure",
      read,
      [
        { a: 1, b: 2 },
        { a: 2, b: "unsure" },
      ],
    ],
    ["an item is left out", read, [{ a: 1, b: 2 }]],
    [
      "one item stands for two",
      items(["Tray, oak", 12], ["Mug, pine", 12]),
      [
        { a: 1, b: 2 },
        { a: 2, b: 2 },
      ],
    ],
    [
      "a number is no item's",
      read,
      [
        { a: 1, b: 2 },
        { a: 2, b: 3 },
      ],
    ],
  ])("do not hold when %s", async (_what, other, pairs) => {
    expect(await pairsHold(claimed, other, pairs)).toBe(false);
  });
});

describe("items of one name and price in both readings of a mail", () => {
  type Row = [title: string, quantity: number | null, unit?: string];
  const rows = (...given: Row[]) =>
    given.map(([title, quantity, unit = null]) =>
      fromPartial<BrowserExtractedOrder["lines"][number]>({
        title,
        quantity,
        unit,
        unitPrice: quantity,
        amount: 10,
      }),
    );
  const never = () => Promise.reject(new Error("asked a model"));
  it.each<[string, Row[], Row[], Row[]]>([
    [
      "keep a count both give",
      [
        ["Roast", 2],
        ["Beans", 1],
      ],
      [
        ["Beans", 1],
        ["Roast", 2],
      ],
      [
        ["Roast", 2],
        ["Beans", 1],
      ],
    ],
    [
      "lose only the count that is a weight for the other",
      [
        ["Roast", 1],
        ["Beans", 1],
      ],
      [
        ["Roast", 2.25, "lb"],
        ["Beans", 1],
      ],
      [
        ["Roast", null],
        ["Beans", 1],
      ],
    ],
    [
      "keep the counts of two alike in another order",
      [
        ["Roast", 1],
        ["Roast", 2],
      ],
      [
        ["Roast", 2],
        ["Roast", 1],
      ],
      [
        ["Roast", 1],
        ["Roast", 2],
      ],
    ],
    [
      "lose the counts of two alike when one differs",
      [
        ["Roast", 1],
        ["Roast", 1],
      ],
      [
        ["Roast", 1],
        ["Roast", 2],
      ],
      [
        ["Roast", null],
        ["Roast", null],
      ],
    ],
  ])("%s", async (_what, own, other, booked) => {
    const items = await checkSameItems(rows(...own), rows(...other), "", never);
    expect(items).toEqual(rows(...booked));
  });
});
