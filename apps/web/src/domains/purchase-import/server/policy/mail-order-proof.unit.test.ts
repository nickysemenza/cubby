import { expect, it } from "vite-plus/test";

import {
  corroboratesOrderId,
  linksNameAnotherOrder,
  mailLinkTargets,
  printedNumbers,
  printsOrderNumber,
  soleLinkedOrder,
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

const own = "https://www.shop.example/";
const other = "https://parcels.example/";
it.each([
  ["a query", [`${own}returns?orderId=SYN-800100&ref=9`], true],
  ["a path", [`${own}orders/SYN-800100/`], true],
  ["a detail page", [`${own}order/detail/SYN-800100?ws=order_reminder`], true],
  [
    "its own redirect",
    [
      `${own}r?U=https%3A%2F%2Fshop.example%2Ft%3Fa%3D1%26orderID%3DSYN-800100%26p`,
    ],
    true,
  ],
  [
    "a redirect encoded twice",
    [`${own}r?U=shop.example%252Forders%252FSYN-800100%253Fp`],
    true,
  ],
  [
    "two links to one order",
    [`${other}?orderId=SYN-800100`, `${own}orders/SYN-800100`],
    true,
  ],
  ["another host", [`${other}?orderId=SYN-800100`], false],
  [
    "a host that only ends like it",
    ["https://myshop.example/orders/SYN-800100"],
    false,
  ],
  ["reorder", [`${own}reorder/SYN-800100`], false],
  ["backorder", [`${own}backorder/SYN-800100`], false],
  ["a sort", [`${own}items?sort_order=80010012`], false],
  ["buy again", [`${own}orders/buy-again/SYN-800100`], false],
  ["buy again in one word", [`${own}order-buy-again/SYN-800100`], false],
  [
    "a redirect to another host",
    [`${own}r?U=https%3A%2F%2Fother.invalid%2Forders%2FSYN-800100`],
    false,
  ],
  ["a short number", [`${own}orders/80010`], false],
  ...[
    "orders/SYN-800200",
    "orders/70",
    "order-status/A7",
    "reorder/70-8003",
  ].map((second): [string, string[], boolean] => [
    `a second number in ${second}`,
    [`${own}orders/SYN-800100`, own + second],
    false,
  ]),
  [
    "a second number in one link",
    [`${own}orders/SYN-800100?back=/orders/view/orderId=70-8003`],
    false,
  ],
] satisfies [string, string[], boolean][])(
  "offers the one order that links name: %s",
  (_case, links, expected) => {
    expect(soleLinkedOrder(links, "shop.example")).toBe(
      expected ? "SYN-800100" : null,
    );
  },
);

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
