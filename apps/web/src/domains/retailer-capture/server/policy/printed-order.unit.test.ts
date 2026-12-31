import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type { ItemizedOrderClaim } from "@cubby/schemas/purchase-itemization";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  type BrowserExtractedOrder,
  browserOrderExtractionRequest,
} from "~/server/ai/policy/prompts/browser-clip";

import { YES } from "../operations/itemize-purchase.fixtures";
import { type Item, pairsHold } from "../operations/linked-mail.fixtures";
import { claimAsExtraction } from "./ai-receipt-extraction";
import {
  agreedOptions,
  checkReceiptMail,
  checkSameItems,
  checkReadingsAgree,
  checkStoredPage,
  claimedDayIsInferred,
  pagesForReader,
  printedPaymentConflict,
  provenCard,
  readingsGiveCard,
  rowPrices,
  statesTotal,
} from "./printed-order";

it.each([
  ["$10.00 Net: -$8 USD", [1000, -800]],
  ["Synthetic mug (-$2 USD)", [-200]],
  ["USD\n20", [2000]],
  ["20\nUSD", [2000]],
  ["Currency: USD 1.5 lb", []],
  ["Blue,USD 99 MUG-101", [9900]],
  ["USD 10, $8.00, 8 USD", [1000, 800, 800]],
  ["(USD 2.00)", [-200]],
] as const)(
  "reads each price once with its original sign in %s",
  (text, amounts) => {
    expect(rowPrices(text, true)).toEqual(amounts);
  },
);

it("reads complete USD amounts and excludes percentages at numeric boundaries", () => {
  for (const whole of ["1", "1299", "1,299", "1,234,567"])
    for (const fraction of ["", ".5", ".50"]) {
      const value = whole + fraction;
      const cents = Number(value.replaceAll(",", "")) * 100;
      const expected = fraction === ".5" && !whole.includes(",") ? [] : [cents];
      for (const end of ["", ".", ",", ";", " / item"]) {
        expect(rowPrices(`USD ${value}${end}`)).toEqual(expected);
        expect(rowPrices(`${value} USD${end}`)).toEqual(expected);
      }
      for (const percent of ["%", " %"]) {
        expect(rowPrices(`Currency: USD\n${value}${percent} off`)).toEqual([]);
        expect(rowPrices(`$${value}${percent} off`)).toEqual([]);
      }
    }
});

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
  ["both quote", "Navy", "Navy", "Navy"],
  ["one leaves out", "Navy", null, undefined],
  ["one words otherwise", "Navy", "Navy blue", undefined],
  ["the row does not print", "Red", "Red", undefined],
  ["only the claim takes from elsewhere", "Red", "Navy", undefined],
  ["is part of a printed word", "Nav", "Nav", undefined],
])("keeps only an item's own color: %s", (_, own, other, color) => {
  const line = { title: "Crew tee", amount: 20 };
  const options = agreedOptions(
    fromPartial({ ...line, color: own }),
    fromPartial({ ...line, color: other }),
    "Crew tee\nNavy blue / Black\nM",
  );
  expect(options.color).toBe(color);
});

it.each(["$20.00 - 2 pack", "USD 10 – 20"])(
  "still refuses conflicting colors beside %s",
  (price) => {
    const item = { title: "Crew tee", amount: 20 };
    expect(() =>
      agreedOptions(
        fromPartial({ ...item, color: "Navy" }),
        fromPartial({ ...item, color: "Black" }),
        ["Crew tee", "Navy", "Black", price].join("\n"),
      ),
    ).toThrow(/color/u);
  },
);

it.each([
  ["only as the count", "2", "Qty: 2\n$20.00", undefined],
  ["only as the count, twice", "2", "Qty: 2\n$20.00\nQty: 2", undefined],
  ["as the count and its sum", "2", "Qty: 2\n2 × $10.00\n$20.00", undefined],
  // Nothing but a label's wording tells these from a count printed twice.
  ["beside the count", "2", "Size 2\nQty: 2\n$20.00", undefined],
  ["beside the count in one row", "2", "2 2 $20.00", undefined],
  ["with its label", "Size 2", "Size 2\nQty: 2\n$20.00", "Size 2"],
  ["in a spaced currency range", "20", "USD 10 – 20", undefined],
  ["in a currency range", "20", "USD 10–20", undefined],
  ["before a decimal price", "10", "Size: 10 USD 20.00", "10"],
  ["in the line total", "20", "Line total 20 USD\n$10.00 each", undefined],
  ["before a discount", "10", "Size: 10\n20%\nUSD $20.00 SKU-1", "10"],
  ["from the discount", "20", "Size: 10\n20%\nUSD $20.00 SKU-1", undefined],
  ["after a discount", "10", "USD $20.00\n20%\nSize: 10", "10"],
  ["in a percentage", "20", "Currency: USD\n20% off", undefined],
  ["above a marked price", "9.5", "Size: 9.5\nUSD $20.00", "9.5"],
  ["after a decimal size", "20", "Size: 10.00 USD 20", undefined],
  ["as a USD price", "20", "USD 20", undefined],
  ["as a price before USD", "20", "20 USD", undefined],
  ["as a quoted price", "USD 20", "USD 20", undefined],
  ["beside a USD price", "20", "Size 20 / USD 20", "20"],
  ["only as the price", "20", "$20", undefined],
  ["as the price with its sign", "$20.00", "$20.00", undefined],
  ["beside the price", "20", "Size 20\n$20", "20"],
  ["as neither", "9.5", "9.5\nQty: 2\n$20.00", "9.5"],
  ["with its unit", "2 oz", "2 oz\nQty: 2\n$20.00", "2 oz"],
])("keeps a size printed %s only if it is one", (_, size, row, kept) => {
  const line = fromPartial<Parameters<typeof agreedOptions>[0]>({
    title: "Crew tee",
    quantity: 2,
    amount: 20,
    size,
  });
  expect(agreedOptions(line, line, `Crew tee\n${row}`).size).toBe(kept);
});

it.each([
  ["once", "Qty: 2\n$12.00"],
  ["twice", "Qty: 2\n2 × $6.00\n$12.00"],
])("takes no count printed %s for a size without a quantity", (_, row) => {
  const line = fromPartial<Parameters<typeof agreedOptions>[0]>({
    title: "Pine mug",
    quantity: null,
    size: "2",
  });
  expect(agreedOptions(line, line, `Pine mug\n${row}`).size).toBeUndefined();
});

it("recognizes a denied authorization as a payment conflict", () => {
  expect(printedPaymentConflict("Authorization was denied")).toBe(true);
});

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
  const unclear = expect.objectContaining({ reason: "unclear_evidence" });
  it("distinguishes a single mismatch from multiple printed orders", () => {
    const different = TEXT.replace("TEST-1001", "TEST-1002");
    expect(() => check(different)).toThrow("The page names a different order");
    expect(() => check(`${TEXT}\nOrder #: TEST-1002`)).toThrow(
      "The page names more than one order",
    );
  });
  function check(
    text: string,
    charges: ItemizedOrderClaim["charges"] = [],
    pages: BrowserCommandObservation[] = [],
    line: Partial<ItemizedOrderClaim["lines"][number]> = {},
    answers: ItemizedOrderClaim["answers"] = YES,
    markup?: object,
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
      answers,
    };
    const page = fromPartial<BrowserCommandObservation>({
      title: "Order details",
      kind: "order",
      finalUrl: "https://shop.example/orders/invoice",
      headings: [],
      text,
      tables: [],
      challenge: { detected: false },
      truncated: false,
      observedAt: "2026-03-08T12:00:00.000Z",
      ...(markup && { jsonLdSummary: JSON.stringify([markup]) }),
    });
    const facts = checkStoredPage(page, order, [page, ...pages]);
    const reading = claimAsExtraction(order);
    checkReadingsAgree(reading, reading, facts);
    return facts.cardEndings;
  }

  it("reads the card, and charges what is not struck", () => {
    expect(check(TEXT)).toEqual(["4242"]);
  });

  it("distinguishes a repeated row from two entries for the same card and amount", () => {
    const paid = "Visa ending in 4242 $20.00";
    expect(check([TEXT, paid, paid].join("\n"))).toEqual(["4242"]);
    expect(() =>
      check([TEXT, paid, "返金 $20.00 Visa ending in 4242"].join("\n")),
    ).toThrow(
      expect.objectContaining({
        reason: "unclear_evidence",
        field: "payments",
      }),
    );
  });

  it("refuses a card both readers give and the page does not print", () => {
    expect(() => check(TEXT.replace("Visaending in 4242", "Visa"))).toThrow(
      expect.objectContaining({ reason: "claim_mismatch", field: "payments" }),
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
      expect.objectContaining({ reason: "claim_mismatch", field: "payments" }),
    );
  });

  const MENU = "Store Credit & Refunds";
  const DETAILS = "https://shop.example/details";
  const otherPage = (page: object) =>
    fromPartial<BrowserCommandObservation>({
      title: "Order details",
      kind: "order",
      finalUrl: "https://shop.example/orders/test-1001",
      headings: [],
      text: "",
      tables: [],
      ...page,
    });
  /** What the second reader is shown of the order beside its own page. */
  const shown = (own: object, other?: object) => {
    const page = otherPage(own);
    const pages = [page, ...(other ? [otherPage(other)] : [])];
    return pagesForReader(page, pages, "TEST-1001");
  };

  // Only a reader can tell what these say from a menu, a button or the store's
  // terms. So each has to reach the blind one, from any page of the order.
  it.each([
    "Refund issued",
    "Order cancelled",
    "Gift card applied $5.00",
    "Split payment with store credit",
    "Rewards Points:\n-$5.00\nGrand total $15.00",
    "500 points used",
    "Request item refund\nApproved",
    "Refunds are available if you ask. Refund issued",
    MENU,
  ])("shows the second reader %j on any page of the order", (line) => {
    const text = `${TEXT}\n${line}`;
    expect(shown({ text }).own.compactText).toContain(line);
    expect(shown({ text: TEXT }, { text }).others).toEqual([
      expect.objectContaining({ compactText: text }),
    ]);
  });

  it.each<[string, object, string]>([
    ["a table", { tables: [{ rows: [["Refund", "$5.00"]] }] }, "Refund"],
    ["a folded row", { collapsedItems: ["Store credit $5.00"] }, "credit"],
    ["a heading", { headings: ["Order returned"] }, "Order returned"],
    ["the title", { title: "Order cancelled" }, "Order cancelled"],
  ])("shows the second reader %s", (_what, page, says) => {
    const text = TEXT;
    expect(JSON.stringify(shown({ text, ...page }).own)).toContain(says);
    const { others } = shown({ text }, { text, ...page });
    expect(JSON.stringify(others)).toContain(says);
  });

  it("shows what the Run's other pages say of this order alone", () => {
    const list = { kind: "order_list", finalUrl: DETAILS };
    for (const page of [
      { text: "Order cancelled" },
      { finalUrl: DETAILS, text: "Order #: TEST-1001\nRefunded $5.00" },
      { ...list, text: "Order #TEST-1001 \u2014 Refunded $5.00" },
      { ...list, text: "Order #TEST-1001\nCancelled\nOrder #TEST-1002" },
      { ...list, text: "", tables: [{ rows: [["TEST-1001", "Cancelled"]] }] },
    ])
      expect(JSON.stringify(shown({ text: TEXT }, page).others)).toMatch(
        /cancelled|refunded/iu,
      );
    for (const page of [
      { finalUrl: "https://shop.example/orders/test-1002", text: "Cancelled" },
      { finalUrl: DETAILS, text: "Order #: TEST-1001-2\nOrder cancelled" },
      { ...list, text: "Order #TEST-1001-2 \u2014 Refunded $5.00" },
      { ...list, text: "Order #TEST-1001\nOrder #TEST-1002\nCancelled" },
      {
        ...list,
        text: "Order cancelled\nOrder #TEST-1001",
        tables: [{ rows: [["TEST-1001"], ["TEST-1002", "Cancelled"]] }],
      },
    ])
      expect(JSON.stringify(shown({ text: TEXT }, page).others)).not.toMatch(
        /cancelled|refunded/iu,
      );
    // The same page read again says nothing new.
    expect(shown({ text: TEXT }, { text: TEXT }).others).toEqual([]);
  });

  it("refuses an order that the markup of any of its pages calls off", () => {
    const beside = (page: object) => check(TEXT, [], [otherPage(page)]);
    const markup = (orderNumber: string, orderStatus?: string) =>
      JSON.stringify([{ "@type": "Order", orderNumber, orderStatus }]);
    const cancelled = markup("TEST-1001", "OrderCancelled");
    expect(() => beside({ jsonLdSummary: cancelled })).toThrow(unclear);
    expect(() =>
      beside({ finalUrl: DETAILS, jsonLdSummary: cancelled }),
    ).toThrow(unclear);
    for (const page of [
      { jsonLdSummary: markup("TEST-1001") },
      {
        finalUrl: DETAILS,
        jsonLdSummary: markup("TEST-1001-2", "OrderCancelled"),
      },
      { finalUrl: DETAILS, jsonLdSummary: '[{"@type":"Pro' },
    ])
      expect(beside(page)).toEqual(["4242"]);
  });

  const checkMarkup = (patch: object) =>
    check(TEXT, [], [], {}, YES, {
      "@type": "Order",
      orderNumber: "TEST-1001",
      orderDate: "2026-03-06",
      priceCurrency: "USD",
      price: "26.50",
      orderedItem: [{ name: "Pine mug", price: "21.00" }],
      ...patch,
    });
  const LAMP = { name: "Oak lamp", price: "4.00" };
  it.each([
    ["another currency", { priceCurrency: "EUR" }],
    ["another total", { price: "30.00" }],
    ["another item", { acceptedOffer: [LAMP] }],
    ["another order number", { orderNumber: "TEST-2002" }],
    ["another order number alone", { orderNumber: "TEST-2002", price: null }],
  ])("refuses a claim when the page's markup states %s", (_, patch) => {
    expect(() => checkMarkup(patch)).toThrow(unclear);
  });

  it.each([
    ["agrees", {}],
    ["states no currency", { priceCurrency: undefined }],
    ["lacks its day", { orderDate: undefined, price: "30.00" }],
    ["lacks its number", { orderNumber: undefined, price: "30.00" }],
    ["lacks its total", { price: undefined, acceptedOffer: [LAMP] }],
    ["lacks its items", { orderedItem: undefined, price: "30.00" }],
    ["lacks a price", { orderedItem: [{ name: "Mug" }], price: "30.00" }],
  ])("lets the page's text decide when its markup %s", (_, patch) => {
    expect(checkMarkup(patch)).toEqual(["4242"]);
  });

  it.each(["no", "unsure"] as const)("refuses a claim that says %s", (says) => {
    for (const question of Object.keys(YES))
      expect(() =>
        check(TEXT, [], [], {}, { ...YES, [question]: says }),
      ).toThrow(unclear);
  });

  const weigh = (row: string, quantity: number, unit: string | null = "lb") =>
    check(TEXT.replace("Pine mug $21.00", `2\nPine mug\n${row}`), [], [], {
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
      reason: "claim_mismatch",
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
      expect.objectContaining({ reason: "claim_mismatch", field: "lines" }),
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
  ])("refuses %s as a charge", (_what, price, charges) => {
    const text = TEXT.replace("$9.95 $0.00", `$9.95 ${price}`);
    expect(() => check(text, charges)).toThrow(
      expect.objectContaining({ reason: "claim_mismatch", field: "charges" }),
    );
  });

  it("refuses a savings summary even with a single printed fee", () => {
    const text = TEXT.replace(
      "Delivery Fee: $9.95 $0.00",
      "Delivery Fee: $9.95",
    );
    expect(() => check(text, [FEE, off("You're saving")])).toThrow(
      expect.objectContaining({ reason: "claim_mismatch", field: "charges" }),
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
      reason: "claim_mismatch",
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

describe("the day an order was placed", () => {
  const isInferred = (text: string) =>
    claimedDayIsInferred(
      fromPartial<BrowserCommandObservation>({
        title: "Order details",
        headings: [],
        text: `Order SYN-1001\n${text}`,
        tables: [],
        observedAt: "2026-03-20T12:00:00.000Z",
      }),
      { orderedAt: "2026-03-06" },
    );

  it.each([
    "Shipped March 6, 2026",
    "Shipped 1 item on March 6, 2026",
    "Charged March 6, 2026",
    "Shipped\nMarch 6, 2026",
    "Order shipped on 2026-03-06",
    "Order placed March 2, 2026\nDelivered March 6, 2026",
    "Order placed March 2, 2026\nMarch 6, 2026",
    "Order placed March 6, 25",
    "Order placed March 2\nShipped March 6, 2026",
  ])("is not another event's: %j", (text) => {
    expect(() => isInferred(text)).toThrow(
      expect.objectContaining({ reason: "claim_mismatch", field: "orderedAt" }),
    );
  });

  it("infers the last real leap day before the read", () => {
    expect(
      claimedDayIsInferred(
        fromPartial<BrowserCommandObservation>({
          title: "Order details",
          headings: [],
          text: "Order placed February 29",
          tables: [],
          observedAt: "2026-03-20T12:00:00.000Z",
        }),
        { orderedAt: "2024-02-29" },
      ),
    ).toBe(true);
  });

  it.each([
    ["Order placed March 6, 2026\nShipped March 9, 2026", false],
    ["Order placed March 6, 26", false],
    ["Shipped March 6, 2026\nOrder placed March 6, 2026", false],
    ["Purchase date\nMarch 6, 2026", false],
    ["Shipping $5.00 | Order placed March 6, 2026", false],
    ["Shipping $5.00 | Order placed March 6", true],
    ["March 6, 2026", false],
    ["Order placed March 6", true],
    ["Order placed March 6\nShipped March 6, 2026", true],
  ])("stands in %j", (text, inferred) => {
    expect(isInferred(text)).toBe(inferred);
  });
});

describe("a title that one reading gives longer", () => {
  const BOWL = "Garden Bowl  LARGE   No onion";
  const SIDE = "Side of Beans  Red";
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
      lines: [],
      cardEndings: ["4242"],
      yearInferred: false,
    });
  const refused = expect.objectContaining({
    reason: "unclear_evidence",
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

  it("corroborates a unit only with the line that has the same identity", () => {
    const own = reading(BOWL);
    const lines = own.lines.map((line, index) => ({
      ...line,
      amount: 10,
      quantity: 1,
      unit: index === 0 ? "room" : null,
    }));
    const other = lines.map((line, index) => ({
      ...line,
      unit: index === 0 ? null : "room",
    }));
    expect(agree({ ...own, lines }, { ...own, lines: other }).units).toEqual([
      null,
      null,
    ]);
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

  const priced = (...items: [[string, number], [string, number]]) => {
    const base = reading(BOWL);
    return {
      ...base,
      lines: items.map(([title, amount], at) => ({
        ...base.lines[at]!,
        title,
        amount,
      })),
    };
  };

  it("refuses prices swapped beside a title that both readings give", () => {
    const claimed = priced(["Garden Bowl", 8], ["Garden Bowl Large Hot", 12]);
    const read = priced(["Garden Bowl", 12], ["Garden Bowl Large", 8]);
    expect(() => agree(claimed, read)).toThrow(refused);
    expect(() => agree(read, claimed)).toThrow(refused);
  });

  describe("where only case or a sign tells two items apart", () => {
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

it("asks the questions of a booking, with its other pages, and none of a clip", () => {
  const page = { pageUrl: "", title: "", compactText: "Pine mug", tables: "" };
  const other = { ...page, compactText: "Refund issued" };
  const asked = (more: object) =>
    JSON.stringify(browserOrderExtractionRequest({ ...page, ...more }));
  expect(asked({})).not.toMatch(/`answers`|otherPages/u);
  expect(asked({ questions: true })).toMatch(/`answers` from this page/u);
  expect(asked({ mail: true })).toMatch(/`answers` from this mail/u);
  expect(asked({ questions: true, otherPages: [other] })).toMatch(
    /only to answer `stands`.*Refund issued/su,
  );
});

describe("a charge that one reading names longer", () => {
  const reading = (label: string, title = "Pine mug") =>
    fromPartial<BrowserExtractedOrder>({
      orderId: "TEST-1001",
      orderedAt: "2026-03-06",
      currency: "USD",
      total: 20,
      subtotal: null,
      lines: [{ title, quantity: 1, unit: null, amount: 12 }],
      charges: [{ kind: "shipping", label, amount: 8 }],
      payments: [],
    });
  const agree = (own: BrowserExtractedOrder, other: BrowserExtractedOrder) =>
    checkReadingsAgree(own, other, {
      lines: [],
      cardEndings: [],
      yearInferred: false,
    });
  it.each([
    ["Shipping", "Shipping & handling"],
    ["Versand", "Versand (Express)"],
    ["CA sales tax", "Sales tax"],
  ])("takes %j for %j", (one, other) => {
    expect(() => agree(reading(one), reading(other))).not.toThrow();
    expect(() => agree(reading(other), reading(one))).not.toThrow();
  });
  it.each([
    ["Bag fee", "Service fee"],
    ["Delivery", "Shipping"],
    ["Shipping", "Shipping boxes"],
  ])("tells %j from %j at one price", (one, other) => {
    const refused = expect.objectContaining({
      reason: "unclear_evidence",
      field: "charges",
    });
    const item = "Shipping boxes";
    expect(() => agree(reading(one, item), reading(other, item))).toThrow(
      refused,
    );
    expect(() => agree(reading(other, item), reading(one, item))).toThrow(
      refused,
    );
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

  it("allows a cited preorder title with full payment and still refuses a balance", () => {
    const item = "Pre-Order: The Sample Spring Journal";
    const quote = `${item}\n28 Edition × 1\n\n$30.00`;
    const text = [
      quote,
      "Shipping\n$10.00",
      TOTAL,
      `${VISA_LINE} — $40.00`,
    ].join("\n");
    const lines = [
      { amount: 30, lineKind: "principal" },
      { amount: 10, lineKind: "shipping" },
    ] as const;
    expect(statesTotal(text, 40, lines)).toBe(false);
    expect(statesTotal(text, 40, lines, [quote])).toBe(true);
    expect(
      statesTotal(`${text}\nRemaining balance $10.00`, 40, lines, [quote]),
    ).toBe(false);
  });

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

  it("refuses a duplicate target even when both items have the same price", async () => {
    const left = items(["Acme pine mug", 12], ["Acme oak tray", 12]);
    const right = items(["Tray, oak", 12], ["Mug, pine", 12]);
    expect(
      await pairsHold(left, right, [
        { a: 1, b: 2 },
        { a: 2, b: 1 },
      ]),
    ).toBe(true);
    expect(
      await pairsHold(left, right, [
        { a: 1, b: 2 },
        { a: 2, b: 2 },
      ]),
    ).toBe(false);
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

describe("recommendation and promotional sections on stored pages and receipt mails", () => {
  const storedPage = (
    text: string,
    overrides: Partial<BrowserCommandObservation> = {},
  ) =>
    fromPartial<BrowserCommandObservation>({
      finalUrl: "https://store.example/orders/SYN-4001",
      title: "Order details",
      kind: "order",
      headings: ["Order details", "You may also like"],
      text,
      tables: [],
      challenge: { detected: false },
      truncated: false,
      observedAt: "2026-05-05T12:00:00.000Z",
      ...overrides,
    });

  const claim = (
    lines: Array<{ title: string; amount: number }>,
    total: number,
    overrides: Partial<ItemizedOrderClaim> = {},
  ): ItemizedOrderClaim => ({
    orderId: "SYN-4001",
    orderedAt: "2026-05-01",
    currency: "USD",
    total,
    subtotal: null,
    lines: lines.map(({ title, amount }) => ({
      title,
      quantity: 1,
      unit: null,
      unitPrice: null,
      amount,
    })),
    charges: [],
    payments: [
      {
        tender: "card",
        label: "Visa ending in 4242",
        amount: total,
        cardLastFour: "4242",
      },
    ],
    refunds: [],
    tenderNotes: [],
    tender: "single_payment",
    confidence: "high",
    warnings: [],
    answers: YES,
    ...overrides,
  });

  it("refuses a recommended product after items on a stored order page", () => {
    const pageWithAd = storedPage(
      [
        "Order #SYN-4001",
        "Order placed May 1, 2026",
        "Cedar Mug",
        "$15.00",
        "Order total $27.00",
        "Visa ending in 4242",
        "",
        "You may also like",
        "Brass Keychain",
        "$12.00",
      ].join("\n"),
    );
    expect(() =>
      checkStoredPage(
        pageWithAd,
        claim(
          [
            { title: "Cedar Mug", amount: 15 },
            { title: "Brass Keychain", amount: 12 },
          ],
          27,
        ),
      ),
    ).toThrow(
      /"Brass Keychain" appears only in a recommendation or promotional section/u,
    );
  });

  it("keeps the same product when it is both bought and recommended on a page", () => {
    const pageWithRepeat = storedPage(
      [
        "Order #SYN-4001",
        "Order placed May 1, 2026",
        "Cedar Mug",
        "$15.00",
        "Order total $15.00",
        "Visa ending in 4242",
        "",
        "Customers also bought",
        "Cedar Mug",
        "$15.00",
        "Brass Keychain",
        "$12.00",
      ].join("\n"),
    );
    expect(() =>
      checkStoredPage(
        pageWithRepeat,
        claim([{ title: "Cedar Mug", amount: 15 }], 15),
      ),
    ).not.toThrow();
  });

  it("keeps real items in page.tables even when page.text ends with a recommendation heading", () => {
    const pageWithTable = storedPage(
      [
        "Order #SYN-4001",
        "Order placed May 1, 2026",
        "Order total $15.00",
        "Visa ending in 4242",
        "You may also like",
        "Brass Keychain $12.00",
      ].join("\n"),
      {
        tables: [{ rows: [["Cedar Mug", "$15.00"]] }],
      },
    );
    expect(() =>
      checkStoredPage(
        pageWithTable,
        claim([{ title: "Cedar Mug", amount: 15 }], 15),
      ),
    ).not.toThrow();
  });

  it("keeps real items whose names contain heading-like words on a page", () => {
    const pageWithHeadingWords = storedPage(
      [
        "Order #SYN-4001",
        "Order placed May 1, 2026",
        "Recommended Daily Planner",
        "$18.00",
        "Sponsored Athlete Cap",
        "$22.00",
        "Order total $40.00",
        "Visa ending in 4242",
      ].join("\n"),
      { headings: ["Order details"] },
    );
    expect(() =>
      checkStoredPage(
        pageWithHeadingWords,
        claim(
          [
            { title: "Recommended Daily Planner", amount: 18 },
            { title: "Sponsored Athlete Cap", amount: 22 },
          ],
          40,
        ),
      ),
    ).not.toThrow();
  });

  it("handles recommendations placed before items on a stored order page", () => {
    const pageLeadingAds = storedPage(
      [
        "Recommended for you",
        "Brass Keychain",
        "$12.00",
        "",
        "Order Summary",
        "Order #SYN-4001",
        "Order placed May 1, 2026",
        "Cedar Mug",
        "$15.00",
        "Order total $15.00",
        "Visa ending in 4242",
      ].join("\n"),
    );
    expect(() =>
      checkStoredPage(
        pageLeadingAds,
        claim([{ title: "Cedar Mug", amount: 15 }], 15),
      ),
    ).not.toThrow();

    expect(() =>
      checkStoredPage(
        storedPage(pageLeadingAds.text.replace("$15.00\nVisa", "$27.00\nVisa")),
        claim(
          [
            { title: "Cedar Mug", amount: 15 },
            { title: "Brass Keychain", amount: 12 },
          ],
          27,
        ),
      ),
    ).toThrow(
      /"Brass Keychain" appears only in a recommendation or promotional section \(under "Recommended for you"\)/u,
    );
  });

  it("keeps pages with no recommendation heading unchanged", () => {
    const plainPage = storedPage(
      [
        "Order #SYN-4001",
        "Order placed May 1, 2026",
        "Cedar Mug",
        "$15.00",
        "Order total $15.00",
        "Visa ending in 4242",
      ].join("\n"),
      { headings: ["Order details"] },
    );
    expect(() =>
      checkStoredPage(
        plainPage,
        claim([{ title: "Cedar Mug", amount: 15 }], 15),
      ),
    ).not.toThrow();
  });

  it("preserves existing sum-mismatch behaviour when lines do not sum to total", () => {
    const pageWithAd = storedPage(
      [
        "Order #SYN-4001",
        "Order placed May 1, 2026",
        "Cedar Mug",
        "$15.00",
        "Order total $15.00",
        "Visa ending in 4242",
        "You may also like",
        "Brass Keychain",
        "$12.00",
      ].join("\n"),
    );
    expect(() =>
      checkStoredPage(
        pageWithAd,
        claim(
          [
            { title: "Cedar Mug", amount: 15 },
            { title: "Brass Keychain", amount: 12 },
          ],
          15,
        ),
      ),
    ).toThrow(/The claim's own amounts disagree: items of 27\.00/u);
  });

  it("refuses ad lines in receipt mails and resets across multi-mail boundaries", () => {
    const multiMail = storedPage(
      [
        "--- Email 1 of 2 (EML-SYN1 · 2026-05-01 · Subject: Order confirmed) ---",
        "Order #SYN-4001",
        "Cedar Mug $15.00",
        "Order total $25.00",
        "Sponsored",
        "Brass Keychain $10.00",
        "",
        "--- Email 2 of 2 (EML-SYN2 · 2026-05-02 · Subject: Shipped) ---",
        "Order #SYN-4001",
        "Linen Towel $10.00",
      ].join("\n"),
      { headings: [] },
    );
    expect(() =>
      checkReceiptMail(
        multiMail,
        claim(
          [
            { title: "Cedar Mug", amount: 15 },
            { title: "Linen Towel", amount: 10 },
          ],
          25,
        ),
      ),
    ).not.toThrow();

    expect(() =>
      checkReceiptMail(
        multiMail,
        claim(
          [
            { title: "Cedar Mug", amount: 15 },
            { title: "Brass Keychain", amount: 10 },
          ],
          25,
        ),
      ),
    ).toThrow(
      /"Brass Keychain" appears only in a recommendation or promotional section \(under "Sponsored"\)/u,
    );
  });

  it("tells the browser page-reader prompt to exclude recommendations and promotional sections", () => {
    const prompt = browserOrderExtractionRequest({
      pageUrl: "https://store.example/orders/SYN-4001",
      title: "Order details",
      compactText: "Order #SYN-4001",
      tables: "",
    }).systemPrompts.join("\n");
    expect(prompt).toMatch(
      /Exclude recommendations, upsells, sponsored and promotional sections/u,
    );
  });
});
