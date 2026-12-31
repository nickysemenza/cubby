import { extractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { expect, it } from "vite-plus/test";

import {
  corroboratesOrderId,
  linksNameAnotherOrder,
  mailLinkTargets,
  printedNumbers,
  printsOrderNumber,
  receiptCitationError,
} from "./mail-order-proof";
const id = "SYN-1001";
type Citation = [
  layout: string,
  body: string | null,
  /** What Pi quotes, when not the whole body. */
  quote?: string | null,
  number?: string,
  tracking?: string,
];
const cite = (
  [, body, quote = body, number = id, tracking]: Citation,
  totalQuote: string | null = "Total $40.00",
  order = {},
  totalLine = totalQuote,
) =>
  corroboratesOrderId(
    {
      orderId: number,
      currency: "USD",
      printedGrandTotal: 40,
      sourceReferences: {
        orderId: quote,
        orderedAt: null,
        printedGrandTotal: totalQuote,
        lines: [],
        payments: [],
      },
      ...order,
    },
    { bodyText: body && `${body}\n${totalLine}` },
    tracking ? [{ number: tracking, carrier: null }] : [],
  );

it.each<Citation>([
  ["after a word", "Reference SYN-1001"],
  ["alone in the quote", "Reference · SYN-1001", id],
  ["a quote over two lines", "Reference ·\r\nSYN-1001", "Reference · SYN-1001"],
  ["another case", "Reference syn-1001"],
  ["a number sign", "Order #SYN-1001"],
  ["brackets, quotes and a full stop", 'Your order ("SYN-1001").'],
  ["a comma", "Order SYN-1001, placed today"],
  ["a bold line in plain text", "*Order Confirmed*\n*# SYN-1001*"],
  ["after a bold label", "*Order number: *SYN-1001"],
  ["a table row", "Order | SYN-1001 | 2 items | $8.00"],
  ["beside a link", "Order SYN-1001 https://shop.example/account#other"],
  ["after a date", "Placed 12/01/2026 or later: SYN-1001"],
  ["digits before a date", "Reference 1001 12/01/2026", undefined, "1001"],
  ["digits before a count", "Reference 1001 2 items", undefined, "1001"],
  [
    "digits before a new line",
    "Reference 1001\n2026 Synthetic Way",
    undefined,
    "1001",
  ],
])("takes a number printed as a whole word: %s", (...citation) => {
  expect(cite(citation)).toBe(true);
});

it.each(["Total CAD $40.00", "Total -$40.00"])(
  "refuses a USD 40 claim with the verbatim quote %s",
  (total) => {
    expect(cite(["verbatim", "Order SYN-1001"], total)).toBe(false);
  },
);

const visa = "Visa ending in 4242 $40.00";
const receipt = (item = "Pine mug $40.00", paymentRows = visa) =>
  `${item}\nGrand total $40.00\n${paymentRows}`;

const repairCandidate = () =>
  extractedOrderCandidate.parse({
    orderId: id,
    merchant: null,
    currency: "USD",
    orderedAt: null,
    printedGrandTotal: 40,
    lines: [{ title: "Pine mug", amount: 40 }],
    payments: [{ tender: "card", cardLastFour: "4242", amount: 40 }],
    sourceReferences: {
      orderId: `Order ${id}`,
      orderedAt: null,
      printedGrandTotal: "Grand total $40.00",
      lines: ["Pine mug $40.00"],
      payments: [visa],
    },
  });

it("refuses a shipping date as the order date even when the charge matches", () => {
  const candidate = repairCandidate();
  const shipping = "Shipped on 2026-04-08";
  candidate.orderedAt = "2026-04-08";
  candidate.sourceReferences!.orderedAt = shipping;
  expect(receiptCitationError(candidate, `${shipping}\n${receipt()}`)).toMatch(
    /printed order date/u,
  );
});

it("refuses an estimated total even when the charge matches", () => {
  const candidate = repairCandidate();
  const estimate = "Estimated total $40.00";
  candidate.sourceReferences!.printedGrandTotal = estimate;
  expect(
    receiptCitationError(
      candidate,
      receipt().replace("Grand total $40.00", estimate),
    ),
  ).toMatch(/final order total/u);
});

it.each([undefined, "unknown", "stored_value"] as const)(
  "refuses tender %s for a printed card payment",
  (tender) => {
    const candidate = repairCandidate();
    candidate.payments[0]!.tender = tender;
    expect(receiptCitationError(candidate, receipt())).toMatch(
      /printed tender/u,
    );
  },
);

it("requires exactly the card ending printed on the cited row", () => {
  const candidate = repairCandidate();
  delete candidate.payments[0]!.cardLastFour;
  expect(receiptCitationError(candidate, receipt())).toMatch(/printed tender/u);
  const noEnding = "Paid with Visa $40.00";
  candidate.sourceReferences!.payments = [noEnding];
  const body = receipt(undefined, noEnding);
  expect(receiptCitationError(candidate, body)).toBeNull();
  candidate.payments[0]!.cardLastFour = "4242";
  expect(receiptCitationError(candidate, body)).toMatch(/printed tender/u);
});

it("requires payments to cite rows distinct from items", () => {
  const candidate = repairCandidate();
  candidate.lines[0]!.title = "Visa ending in 4242";
  candidate.sourceReferences!.lines = [visa];
  expect(receiptCitationError(candidate, receipt(visa, ""))).toMatch(
    /own printed row/u,
  );
});

it.each([
  ["Birthday card", "Birthday card $40.00"],
  ["Leather wallet", "Leather wallet\n$40.00"],
])("accepts %s as fully cited merchandise", (title, item) => {
  const candidate = repairCandidate();
  candidate.lines[0]!.title = title;
  candidate.sourceReferences!.lines = [item];
  expect(receiptCitationError(candidate, receipt(item))).toBeNull();
  expect(
    receiptCitationError(candidate, receipt(item, `${visa}\nGift card $5.00`)),
  ).toMatch(/every priced tender/u);
});

it.each(["Card payment", "Charged to card", "Wallet balance applied"])(
  "refuses %s as the only item when the receipt prints merchandise separately",
  (title) => {
    const candidate = repairCandidate();
    const paymentRow = `${title} $40.00`;
    candidate.lines = [{ title, amount: 40, lineKind: "principal" }];
    candidate.payments = [];
    candidate.sourceReferences!.lines = [paymentRow];
    candidate.sourceReferences!.payments = [];
    expect(
      receiptCitationError(candidate, receipt(undefined, paymentRow)),
    ).toBe("Copy the printed amount and label for line 1 together.");
  },
);

it.each([
  "Gift card",
  "Cash",
  "Wallet",
  "Visa ending in 4242",
  "Card payment",
  "Charged to card",
  "Wallet balance applied",
])("refuses an omitted %s tender claimed as an item", (title) => {
  const candidate = repairCandidate();
  const item = `${title} $40.00`;
  candidate.lines[0]!.title = title;
  candidate.sourceReferences!.lines = [item];
  candidate.payments = [];
  candidate.sourceReferences!.payments = [];
  expect(receiptCitationError(candidate, receipt(item, ""))).toMatch(
    /every priced tender/u,
  );
});

it.each([
  "Tender: Card",
  "Card debited",
  "Debited from card",
  "Tender: Shopbux",
  "Debited from Shopbux",
])("refuses %s as merchandise before the total", (title) => {
  const candidate = repairCandidate();
  const tender = `${title} $40.00`;
  candidate.lines[0]!.title = title;
  candidate.sourceReferences!.lines = [tender];
  candidate.payments = [];
  candidate.sourceReferences!.payments = [];
  expect(
    receiptCitationError(candidate, receipt(`Pine mug $40.00\n${tender}`, "")),
  ).toEqual(expect.stringMatching(/every priced tender/u));
});

it("refuses a bare wallet claimed as merchandise with wrapped quantity and price", () => {
  const candidate = repairCandidate();
  const item = "Wallet\nQty: 1\n$40.00";
  candidate.lines = [
    { title: "Wallet", amount: 40, quantity: 1, lineKind: "principal" },
  ];
  candidate.payments = [];
  candidate.sourceReferences!.lines = [item];
  candidate.sourceReferences!.payments = [];
  expect(receiptCitationError(candidate, receipt(item, ""))).toMatch(
    /every priced tender/u,
  );
});

it.each(["Grand total $40.00", "Grand total\n$40.00"])(
  "keeps %s as the merchandise boundary when a later total is cited",
  (firstTotal) => {
    const candidate = repairCandidate();
    const item = "Leather wallet\n$40.00";
    const lastTotal = "Order total $40.00";
    candidate.lines[0]!.title = "Leather wallet";
    candidate.sourceReferences!.lines = [item];
    candidate.sourceReferences!.printedGrandTotal = lastTotal;
    expect(
      receiptCitationError(
        candidate,
        `${item}\n${firstTotal}\n${lastTotal}\n${visa}`,
      ),
    ).toBeNull();
    expect(
      receiptCitationError(
        candidate,
        `${firstTotal}\n${item}\n${lastTotal}\n${visa}`,
      ),
    ).toMatch(/printed amount and label/u);
  },
);

it.each([
  "Your order total $40.00",
  "Your order total\n$40.00",
  "Your order total\n\u2060\n$40.00",
  "Order total $40.00",
])("refuses an adjustment printed after %j", (firstTotal) => {
  const candidate = repairCandidate();
  const item = "Pine mug $35.00";
  const shipping = "Shipping $5.00";
  candidate.lines[0]!.amount = 35;
  candidate.lines.push({ title: "Shipping", amount: 5, lineKind: "shipping" });
  candidate.sourceReferences!.lines = [item, shipping];
  const lastTotal = `Grand total $40.00\n${visa}`;
  expect(
    receiptCitationError(
      candidate,
      `${item}\n${shipping}\n${firstTotal}\n${lastTotal}`,
    ),
  ).toBeNull();
  expect(
    receiptCitationError(
      candidate,
      `${item}\n${firstTotal}\n${shipping}\n${lastTotal}`,
    ),
  ).toEqual(expect.stringMatching(/printed amount and label/u));
});

it("requires the final total citation to use a whole label", () => {
  const candidate = repairCandidate();
  const broadTotal = "Your order total $40.00";
  candidate.sourceReferences!.printedGrandTotal = broadTotal;
  expect(
    receiptCitationError(candidate, `Pine mug $40.00\n${broadTotal}\n${visa}`),
  ).toMatch(/labeled final order total/u);
});

it.each([
  "Qty: 2\nPine mug $40.00",
  "Pine mug $40.00\nQty: 2",
  "Pine mug $40.00\n| Quantity | 2 |",
])("rejects an uncited standalone quantity in %s", (item) => {
  expect(receiptCitationError(repairCandidate(), receipt(item))).toMatch(
    /standalone printed quantity/u,
  );
});

it.each([
  ["Pine mug $40.00", 2, false],
  ["Pine mug $40.00", 1, true],
  ["Pine mug $40.00", undefined, true],
  ["Pine mug Qty: 2 $40.00", undefined, false],
  ["Pine mug Qty: 2\nQuantity: 2\n$40.00", 2, true],
  ["Pine mug\nQty:\n2\n$40.00", 2, true],
  ["Pine mug\n| Quantity | 2 |\n$40.00", 2, true],
  ["Pine mug Qty: 2\nQuantity: 3\n$40.00", 2, false],
] as const)(
  "checks every quantity in %s against %s",
  (item, quantity, accepted) => {
    const candidate = repairCandidate();
    candidate.lines[0]!.quantity = quantity;
    candidate.sourceReferences!.lines = [item];
    expect(receiptCitationError(candidate, receipt(item)) === null).toBe(
      accepted,
    );
  },
);

it.each([
  ["Print 8 × 10\nQty: 1\n$40.00", "Print 8 × 10", 1, true],
  ["Print 8 × 10\nQty: 1\n$40.00", "Print 8", 10, false],
  ["Print 8 × 10\n$40.00", "Print 8 × 10", 1, true],
  ["Print 8 × 10\n$40.00", "Print 8", 10, false],
  ["Print 8 × 10 × 1\n$40.00", "Print 8 × 10", 1, true],
  ["Print 8 × 10 × 12\nQty: 1\n$40.00", "Print 8 × 10 × 12", 1, true],
  [
    "Sample Journal Spring\r\n28 Edition × 1\r\n\r\n$40.00",
    "Sample Journal Spring 28 Edition",
    1,
    true,
  ],
] as const)(
  "distinguishes dimensions from quantity in %s",
  (item, title, quantity, accepted) => {
    const candidate = repairCandidate();
    Object.assign(candidate.lines[0]!, { title, quantity });
    candidate.sourceReferences!.lines = [item];
    expect(receiptCitationError(candidate, receipt(item)) === null).toBe(
      accepted,
    );
  },
);

it.each([
  `Declined ${visa}`,
  `Payment failed\n${visa}`,
  `${visa}\nPayment status: Pending`,
  `${visa}\nAuthorization was denied`,
  `Saved ${visa}`,
  `${visa}\nMastercard ending in 9900`,
  `${visa}\nMastercard ending in\n9900`,
  `${visa}\nAuthorization declined\nPaid with Mastercard $40.00`,
  `Voided ${visa}\nPaid with Mastercard $40.00`,
])("refuses contradictory payment evidence in %s", (rows) => {
  const candidate = repairCandidate();
  candidate.sourceReferences!.payments = [
    rows.split("\n").find((row) => row.endsWith(visa))!,
  ];
  const body = receipt(undefined, rows);
  expect(receiptCitationError(candidate, body)).toMatch(
    /unsettled payment|competing card ending|priced tender/u,
  );
  candidate.payments = [];
  candidate.sourceReferences!.payments = [];
  expect(receiptCitationError(candidate, body)).toMatch(
    /unsettled payment|competing card ending|priced tender/u,
  );
});

it.each([
  "Visa or cash $40.00",
  "Gift card or Visa $40.00",
  "Phone ending in 4242 $40.00",
])("rejects an ambiguous card tender in %s", (row) => {
  const candidate = repairCandidate();
  candidate.sourceReferences!.payments = [row];
  if (!row.includes("4242")) delete candidate.payments[0]!.cardLastFour;
  expect(receiptCitationError(candidate, receipt(undefined, row))).toMatch(
    /printed tender/u,
  );
});

it("requires priced payments when printed and accepts a receipt with no tender rows", () => {
  const candidate = repairCandidate();
  candidate.payments = [];
  candidate.sourceReferences!.payments = [];
  expect(receiptCitationError(candidate, receipt())).toMatch(
    /every priced tender/u,
  );
  expect(
    receiptCitationError(
      candidate,
      receipt(undefined, "Visa $5.00 | Gift card $35.00"),
    ),
  ).toMatch(/every priced tender/u);
  expect(receiptCitationError(candidate, receipt(undefined, ""))).toBeNull();
});

it("accepts fully cited split tenders and checks their exact sum", () => {
  const candidate = repairCandidate();
  const first = "Visa ending in 4242 $15.10";
  const second = "Mastercard ending in 9900\n$10.20";
  const third = "Gift card $14.70";
  candidate.payments = [
    { tender: "card", cardLastFour: "4242", amount: 15.1 },
    { tender: "card", cardLastFour: "9900", amount: 10.2 },
    { tender: "stored_value", amount: 14.7 },
  ];
  candidate.sourceReferences!.payments = [first, second, third];
  expect(
    receiptCitationError(
      candidate,
      receipt(undefined, [first, second, third].join("\n")),
    ),
  ).toBeNull();
  candidate.payments.pop();
  candidate.sourceReferences!.payments.pop();
  expect(
    receiptCitationError(
      candidate,
      receipt(undefined, [first, second].join("\n")),
    ),
  ).toMatch(/payment amounts must add up/u);
});

it("rejects unsupported charge times and line sums", () => {
  const candidate = repairCandidate();
  candidate.payments[0]!.chargedAt = "2026-01-01T00:00:00Z";
  expect(receiptCitationError(candidate, receipt())).toMatch(/charge time/u);
  delete candidate.payments[0]!.chargedAt;
  const item = "Pine mug $39.99";
  candidate.lines[0]!.amount = 39.99;
  candidate.sourceReferences!.lines = [item];
  expect(receiptCitationError(candidate, receipt(item))).toMatch(
    /line amounts must add up/u,
  );
  candidate.lines[0]!.amount = 39.991;
  expect(receiptCitationError(candidate, receipt(item))).toMatch(
    /printed amount and label/u,
  );
});

it.each<Citation>([
  ["no quote", "Reference SYN-1001", null],
  ["no body", null, id],
  ["a quote without it", "Reference SYN-1001", "Reference"],
  ["a quote the body lacks", "Reference SYN-1001", "Receipt SYN-1001"],
  ["a quote that goes on", "Reference SYN-1001", "SYN-1001 extra"],
  ["a cut quote", "Reference SYN-1001", "SYN-100"],
  ["another number later", "Order SYN-1001-B, not SYN-1001", "Order SYN-1001"],
  ["a letter before", "Reference ASYN-1001"],
  ["a star inside", "Reference SYN-1001*B"],
  ["a hyphen", "Reference SYN-1001-B", "Reference SYN-1001"],
  ["a hyphen that never breaks", "Reference SYN-1001\u2011B"],
  ["a dot and a digit", "Reference SYN-1001.2"],
  ["a dot and a letter", "Reference SYN-1001.B"],
  ["a dotted prefix", "Reference AB.SYN-1001"],
  ["a soft hyphen", "Reference SYN-1001\u00adB"],
  ["a zero-width space", "Reference SYN-1001\u200bB"],
  ["a zero-width no-break space", "Reference SYN-1001\ufeffB"],
  ["a query", "https://shop.example/orders?orderId=SYN-1001&ref=1"],
  ["a fragment", "https://shop.example/account#SYN-1001"],
  ["an apostrophe", "https://shop.example/member's/account#SYN-1001"],
  ["no scheme", "www.shop.example/account#SYN-1001"],
  ["no path", "shop.example?campaign=SYN-1001"],
  ["a mail address", "mailto:help@shop.example?subject=SYN-1001"],
  [
    "words around a link",
    "Your purchase shop.example/account#SYN-1001 Thank you",
    "Your purchase SYN-1001",
  ],
  ["a tracking number", "Parcel SYN-1001", undefined, id, "SYN1001"],
  [
    "a part of one on its own line",
    "Parcel\n9012",
    undefined,
    "9012",
    "1234 5678 9012",
  ],
  ["a carrier's format", "1Z999AA10000000001", undefined, "1Z999AA10000000001"],
])("holds a number that is missing or part of another: %s", (...citation) => {
  expect(cite(citation)).toBe(false);
});

it.each<[string, string | null, boolean, object?, string?]>([
  ["its own amount", "Total $40.00", true],
  ["its own amount twice", "Total $40.00 USD 40.00", true],
  ["no quote", null, false],
  ["no amount", "Order total", false],
  ["another amount", "Total $45.00", false],
  ["a longer amount", "Total $1,240.00", false],
  ["two amounts", "Subtotal $40.00 Total $45.00", false],
  ["no total", "Total $40.00", false, { printedGrandTotal: null }],
  ["no currency", "Total $40.00", false, { currency: null }],
  ["a cut amount", "40.00", false, {}, "Total $1,240.00"],
  ["a cut amount", "$40.00", false, {}, "Total CA$40.00"],
  ["a line of preview text", "Total $40.00", false, {}, "Thank you"],
])("checks the total's quote: %s", (_, quote, taken, order, line) => {
  expect(cite(["", "Reference SYN-1001"], quote, order, line)).toBe(taken);
});

it.each([
  ["a word", "Kettle SYN-700100 delivered", ["SYN-700100"]],
  ["brackets", "Kettle [syn-700100]", ["SYN-700100"]],
  ["a sentence's end", "It is SYN-700100.", ["SYN-700100"]],
  ["an invisible mark", "Kettle \u200eSYN-\u200b700100", ["SYN-700100"]],
  ["one number twice", "SYN-700100 SYN-700100", ["SYN-700100"]],
  ["two numbers", "SYN-700100 SYN-700200", ["SYN-700100", "SYN-700200"]],
  ["a short number", "Kettle SYN-7001, $40.00, 2026", []],
])("reads the long numbers an Email prints: %s", (_, text, numbers) => {
  expect(printedNumbers(text)).toEqual(numbers);
});

it("derives targets from live links, unique sender orders and parcel evidence only", () => {
  const order = {
    id: "a",
    vendorId: "seller",
    orderId: "SYN-1001",
    basis: "order_id",
  };
  const known = {
    orderIds: ["#syn-1001"],
    senderVendor: { id: "seller" },
    purchases: [order],
    shipments: [{ purchaseId: "b" }, { purchaseId: "b" }],
    linkablePurchaseIds: ["stale"],
  };
  expect([...mailLinkTargets(["linked"], known)]).toEqual(["linked", "a", "b"]);
  const unindexed = { ...known, orderIds: [], shipments: [] };
  expect([
    ...mailLinkTargets([], { ...unindexed, printedOrderId: "SYN-1001" }),
  ]).toEqual(["a"]);
  expect([...mailLinkTargets([], unindexed)]).toEqual([]);
  expect([
    ...mailLinkTargets([], { ...known, senderVendor: null, shipments: [] }),
  ]).toEqual([]);
  expect([
    ...mailLinkTargets([], {
      ...known,
      purchases: [order, { ...order, id: "other" }],
      shipments: [...known.shipments, { purchaseId: "c" }],
    }),
  ]).toEqual([]);
  expect([
    ...mailLinkTargets([], {
      ...known,
      purchases: [
        { ...order, basis: "thread" },
        { ...order, vendorId: "another" },
      ],
      shipments: [],
    }),
  ]).toEqual([]);
});

it.each([
  ["https://shop.example/track?orderId=123-7654321-0000002", true],
  ["https://shop.example/your-orders/123-7654321-0000002", true],
  [
    "https://shop.example/r?U=https%3A%2F%2Fshop.example%2Ft%3ForderID%3D123-7654321-0000002%26p%3D0",
    true,
  ],
  [
    "https://shop.example/r?U=https%253A%252F%252Fshop.example%252Ft%253Forder_id%253D123-7654321-0000002",
    true,
  ],
  ["https://shop.example/track?orderId=123-7654321-0000001", false],
  ["https://shop.example/orders/2f9c1b7e4a", false],
  ["https://shop.example/order-history?ref_=123-7654321-0000002", false],
  ["https://shop.example/product?itemId=123-7654321-0000002", false],
])("reads another order's number from a link: %s", (href, expected) => {
  expect(linksNameAnotherOrder([{ href }], "123-7654321-0000001")).toBe(
    expected,
  );
});

it.each([
  ["a plain number", "100-2000001-3000001", true],
  ["one with dots", "SYN.3395-0000-9490", true],
  ["letters only, in another case", "synabc", true],
  ["another order", "100-2000009-3000009", false],
  ["a part of a number", "2000001", false],
  ["a carrier's parcel", "1Z999AA10123456791", false],
  ["the mail's own tracking", "SYN-TRACK-778899", false],
])("reads whether a mail prints an order number: %s", (_case, id, expected) => {
  const text =
    "Order #100-2000001-3000001.\nReceipt (SYN.3395-0000-9490)\nBooking: SYNABC\nParcels 1Z999AA10123456791, SYN-TRACK-778899";
  expect(
    printsOrderNumber(id, text, [
      { number: "SYN-TRACK-778899", carrier: null },
    ]),
  ).toBe(expected);
});

it.each([
  [
    "quoted footer",
    "Reference ID: [#0a1b2c3d4e5f60718293a4b5c6d7e8f9#]",
    "Reference ID: [#0a1b2c3d4e5f60718293a4b5c6d7e8f9#]",
  ],
  [
    "bare token quoted from footer",
    "Reference ID: [#0a1b2c3d4e5f60718293a4b5c6d7e8f9#]",
    "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  ],
  [
    "hash footer without brackets",
    "Reference ID: #0a1b2c3d4e5f60718293a4b5c6d7e8f9",
    "Reference ID: #0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  ],
])("refuses a Reference ID message footer token: %s", (_case, body, quote) => {
  expect(
    cite(["footer", body, quote, "0a1b2c3d4e5f60718293a4b5c6d7e8f9"]),
  ).toBe(false);
});
