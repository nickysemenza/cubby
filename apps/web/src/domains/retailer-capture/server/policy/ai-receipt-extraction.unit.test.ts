import { describe, expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import {
  captureInputFromExtraction,
  conservationRefusal,
  isCleanPaymentMethod,
  normalizeCountedLineAmounts,
  orderFromJsonLd,
  outingFromJsonLd,
  pageConflictCues,
  previewOnlyReasons,
  productFromJsonLd,
  resolveClipProductPrice,
  tenderClean,
} from "./ai-receipt-extraction";

// Every order number, item and amount here is synthetic.
const order = (paymentMethod?: unknown) => ({
  "@context": "https://schema.org",
  "@type": "Order",
  orderNumber: "SYN-5001",
  orderDate: "2026-02-01",
  ...(paymentMethod === undefined ? {} : { paymentMethod }),
  totalPaymentDue: { price: "10.00", priceCurrency: "USD" },
  acceptedOffer: [
    {
      "@type": "Offer",
      price: "10.00",
      itemOffered: { "@type": "Product", name: "Synthetic gadget" },
    },
  ],
});

/** A reader's order of the same page, which prints no payment. */
const read: BrowserExtractedOrder = {
  orderId: "SYN-5001",
  orderedAt: "2026-02-01",
  merchantName: null,
  currency: "USD",
  total: 10,
  subtotal: null,
  lines: [
    {
      title: "Synthetic gadget",
      quantity: 1,
      unit: null,
      unitPrice: 10,
      amount: 10,
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    },
  ],
  charges: [],
  payments: [],
  refunds: [],
  tenderNotes: [],
  tender: "not_printed",
  confidence: "high",
  warnings: [],
};

const tenderCues = (paymentMethod?: unknown) =>
  pageConflictCues({ jsonLd: [order(paymentMethod)] });

describe("JSON-LD tender", () => {
  it.each([
    "Visa",
    "http://schema.org/CreditCard",
    "https://schema.org/CreditCard",
    "http://purl.org/goodrelations/v1#MasterCard",
    "American Express",
    "Apple Pay",
    "Cash",
  ])("knows the one plain tender %j", (method) => {
    expect(isCleanPaymentMethod(method)).toBe(true);
    expect(tenderCues(method)).toEqual([]);
  });

  it.each([
    undefined,
    { "@id": "http://purl.org/goodrelations/v1#VISA" },
    { "@type": "PaymentMethod", name: "Debit card" },
  ])("sees no conflict in %j", (method) => {
    expect(tenderCues(method)).toEqual([]);
  });

  it("states what the order markup prints, and never a payment", () => {
    // `paymentMethod` names a method, never an amount paid.
    expect(orderFromJsonLd([order("Visa")])).toEqual({
      orderId: "SYN-5001",
      orderedAt: "2026-02-01",
      merchantName: null,
      currency: "USD",
      total: 10,
      lines: [{ title: "Synthetic gadget", quantity: 1, amount: 10 }],
    });
  });

  it("is never clean without a printed payment, nor for a card paid in cash", () => {
    expect(tenderClean(read)).toBe(false);
    expect(
      tenderClean({
        ...read,
        tender: "single_payment",
        payments: [
          { tender: "card", label: "Cash", amount: 10, cardLastFour: null },
        ],
      }),
    ).toBe(false);
    expect(
      tenderClean({
        ...read,
        tender: "single_payment",
        payments: [
          {
            tender: "card",
            label: "Card ending 0000",
            amount: 10,
            cardLastFour: "0000",
          },
        ],
      }),
    ).toBe(true);
  });

  it.each(["GiftCard123", "Gift card 123", "Credit applied", "Credits used"])(
    "never takes %j for a discount",
    (label) => {
      const paid = {
        ...read,
        tender: "single_payment" as const,
        payments: [
          {
            tender: "card" as const,
            label: "Visa",
            amount: 10,
            cardLastFour: null,
          },
        ],
      };
      const charge = { kind: "discount" as const, amount: -10 };
      expect(
        tenderClean({ ...paid, charges: [{ ...charge, label: "Promo" }] }),
      ).toBe(true);
      expect(tenderClean({ ...paid, charges: [{ ...charge, label }] })).toBe(
        false,
      );
    },
  );

  it.each([
    "GiftCard",
    "StoreCredit",
    "http://schema.org/GiftCard",
    "Visa gift card",
    "Voucher",
    "Rewards points",
    "Split payment",
    "Partial payment",
    "Pending",
  ])("holds stored value or a part payment %j", (method) => {
    expect(isCleanPaymentMethod(method)).toBe(false);
    expect(tenderCues(method)).toEqual(["page_conflict_cue"]);
  });

  it.each(["Account balance", "PayLaterPlus", "Visa 50%", "Visa / Gift", ""])(
    "never passes the unrecognized method %j as clean",
    (method) => {
      expect(isCleanPaymentMethod(method)).toBe(false);
    },
  );

  it.each<[unknown, string[]]>([
    [["Visa", "Mastercard"], ["split_payment_method"]],
    [
      ["Visa", { "@type": "PaymentMethod", name: "GiftCard" }],
      ["split_payment_method", "page_conflict_cue"],
    ],
    [
      ["Visa", { "@type": "PaymentMethod", name: ["GiftCard"] }],
      ["split_payment_method", "page_conflict_cue"],
    ],
    [
      { "@id": "https://schema.org/Visa", name: "GiftCard" },
      ["split_payment_method", "page_conflict_cue"],
    ],
  ])("holds several methods as a split: %j", (methods, cues) => {
    expect(tenderCues(methods)).toEqual(cues);
  });

  it("reads MonetaryAmount value and currency on totalPaymentDue", () => {
    const extracted = orderFromJsonLd([
      {
        ...order("Visa"),
        totalPaymentDue: {
          "@type": "MonetaryAmount",
          value: "10.00",
          currency: "USD",
        },
      },
    ]);
    expect(extracted?.total).toBe(10);
    expect(extracted?.currency).toBe("USD");
  });
});

describe("preview-only orders", () => {
  it("names every missing part, total and currency together", () => {
    expect(previewOnlyReasons(read)).toEqual([]);
    expect(
      previewOnlyReasons({ ...read, total: null, currency: null }),
    ).toEqual(["missing_total", "missing_currency"]);
    expect(
      previewOnlyReasons({ ...read, lines: [], currency: "dollars" }),
    ).toEqual(["no_lines", "missing_currency"]);
  });
});

describe("date normalization for capture ingestion", () => {
  it("produces valid ingest input from printed human dates", () => {
    const out = captureInputFromExtraction(
      { ...read, orderedAt: "April 5, 2026", merchantName: "  " },
      {
        vendorShortcode: "VEN-2222" as never,
        vendorName: "Synthetic Shop",
        vendorAccountShortcode: "VACCT-2222" as never,
        externalKey: "clip:shop.example:SYN-5001",
      },
    );
    expect(out.orders[0]?.orderedAt).toBe("2026-04-05");
    expect(out.orders[0]?.merchant).toBe("Synthetic Shop");
  });
});

describe("captured quantity units", () => {
  it("keeps explicit purchased weight separate from counts and package size", () => {
    const line = read.lines[0]!;
    const { orders } = captureInputFromExtraction(
      {
        ...read,
        lines: [
          { ...line, title: "Counter cheese", quantity: 1, unit: "lbs." },
          { ...line, title: "Packaged flour, 2 lb", quantity: 2, unit: null },
          { ...line, title: "Half a rope coil", quantity: 0.5, unit: null },
          { ...line, title: "Juice", quantity: 8, unit: "fl oz" },
          { ...line, title: "Estimated fruit", quantity: null, unit: "kg" },
        ],
      },
      {
        vendorShortcode: "VEN-2222" as never,
        vendorName: "Synthetic Shop",
        vendorAccountShortcode: undefined,
        externalKey: "clip:shop.example:SYN-5001",
      },
    );
    expect(
      orders[0]?.lines.map(({ quantity, quantityUnit }) => [
        quantity,
        quantityUnit,
      ]),
    ).toEqual([
      [1, "lb"],
      [2, undefined],
      [0.5, undefined],
      [8, undefined],
      [1, undefined],
    ]);
  });
});

describe("a line's SKU in the captured receipt", () => {
  it.each([
    ["the one its row proved", "SYN-ROW", "SYN-ROW"],
    ["none on the reader's word alone", undefined, undefined],
  ])("is %s", (_, proven, kept) => {
    const [line] = read.lines;
    const { orders } = captureInputFromExtraction(
      { ...read, lines: [{ ...line!, sku: "SYN-READER" }] },
      {
        vendorShortcode: "VEN-2222" as never,
        vendorName: "Synthetic Shop",
        vendorAccountShortcode: undefined,
        externalKey: "clip:shop.example:SYN-5001",
        lineLinks: new Map(proven ? [[0, { sku: proven }]] : []),
      },
    );
    expect(orders[0]?.lines[0]?.sku).toBe(kept);
  });
});

describe("counted line amount normalization", () => {
  it("computes integer-cent line totals when only integer count and whole-cent unitPrice are printed", () => {
    const raw = {
      ...read,
      total: 22.65,
      subtotal: 21.15,
      charges: [{ kind: "tax" as const, label: "Tax", amount: 1.5 }],
      payments: [
        {
          tender: "card" as const,
          label: "Visa",
          amount: 22.65,
          cardLastFour: "4242",
        },
      ],
      lines: [
        {
          title: "Synthetic Tile A",
          quantity: 3,
          unit: null,
          unitPrice: 4.25,
          amount: null,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
        {
          title: "Synthetic Tile B",
          quantity: 4,
          unit: null,
          unitPrice: 2.1,
          amount: null,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
      ],
    };
    const normalized = normalizeCountedLineAmounts(raw);
    expect(normalized.lines.map((l) => l.amount)).toEqual([12.75, 8.4]);
    expect(conservationRefusal(normalized)).toBeNull();
  });

  it.each([
    ["the price of one", 32, [24, 8]],
    ["the line total", 20, [12, 8]],
    ["the price of one when neither reading adds up", 25, [24, 8]],
    ["the price of one without a subtotal", null, [24, 8]],
  ])("reads a price beside a count as %s", (_what, subtotal, amounts) => {
    const [line] = read.lines;
    const { lines } = normalizeCountedLineAmounts({
      ...read,
      subtotal,
      lines: [
        { ...line!, quantity: 2, unitPrice: 12, amount: null },
        { ...line!, quantity: 1, unitPrice: null, amount: 8 },
      ],
    });
    expect(lines.map(({ amount }) => amount)).toEqual(amounts);
  });

  it.each([
    ["line totals by the subtotal", 25, 27, [12, 8, 5]],
    ["line totals by the total", null, 27, [12, 8, 5]],
    ["prices of one by the subtotal", 43, 45, [12, 16, 15]],
    ["prices of one by the total", null, 45, [12, 16, 15]],
  ])(
    "reads the prices beside counts as %s",
    (_what, subtotal, total, amounts) => {
      const [line] = read.lines;
      const { lines } = normalizeCountedLineAmounts({
        ...read,
        subtotal,
        total,
        charges: [{ kind: "tax", label: "Tax", amount: 2 }],
        lines: [
          { ...line!, quantity: 1, unitPrice: null, amount: 12 },
          { ...line!, quantity: 2, unitPrice: 8, amount: null },
          { ...line!, quantity: 3, unitPrice: 5, amount: null },
        ],
      });
      expect(lines.map(({ quantity }) => quantity)).toEqual([1, 2, 3]);
      expect(lines.map(({ amount }) => amount)).toEqual(amounts);
    },
  );

  it("never overwrites printed amounts or infers weighed/fractional-cent lines", () => {
    const raw = {
      ...read,
      lines: [
        {
          title: "Printed Amount Item",
          quantity: 2,
          unit: null,
          unitPrice: 3.0,
          amount: 5.5,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
        {
          title: "Weighed Produce",
          quantity: 2,
          unit: "lb",
          unitPrice: 2.5,
          amount: null,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
        {
          title: "Measure without its number",
          quantity: null,
          unit: "lb",
          unitPrice: 2.5,
          amount: null,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
        {
          title: "Fractional Unit Price",
          quantity: 3,
          unit: null,
          unitPrice: 1.115,
          amount: null,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
        {
          title: "Sub-Cent Drift Unit Price",
          quantity: 2,
          unit: null,
          unitPrice: 1.000000001,
          amount: null,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
        {
          title: "Unsafe Integer Quantity",
          quantity: 2 ** 53,
          unit: null,
          unitPrice: 0,
          amount: null,
          sku: null,
          sourceBlockIds: [],
          productLinkId: null,
          imageId: null,
        },
      ],
    };
    const normalized = normalizeCountedLineAmounts(raw);
    expect(normalized).toBe(raw);
    expect(normalized.lines.map((l) => l.amount)).toEqual([
      5.5,
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("JSON-LD outing extraction", () => {
  it("extracts schema.org Festival and MusicEvent metadata with deduplicated lineup", () => {
    const festival = {
      "@context": "https://schema.org",
      "@type": "Festival",
      name: "Synthetic Sound Festival",
      startDate: "2026-08-14T15:00:00Z",
      endDate: "2026-08-16T23:00:00Z",
      location: {
        "@type": "Place",
        name: "Synthetic Fairgrounds",
        address: {
          "@type": "PostalAddress",
          addressLocality: "Portland",
          addressRegion: "OR",
          addressCountry: "US",
        },
      },
      performer: [{ "@type": "MusicGroup", name: "Synthetic Opener" }],
      subEvent: [
        {
          "@type": "MusicEvent",
          performer: [
            { "@type": "MusicGroup", name: "Synthetic Headliner" },
            { "@type": "MusicGroup", name: "Synthetic Opener" },
          ],
        },
      ],
    };
    expect(outingFromJsonLd([festival])).toEqual({
      name: "Synthetic Sound Festival",
      kind: "festival",
      startDate: "2026-08-14",
      endDate: "2026-08-16",
      placeName: "Synthetic Fairgrounds",
      city: "Portland",
      region: "OR",
      country: "US",
      performers: ["Synthetic Opener", "Synthetic Headliner"],
    });
  });

  it("ignores non-event JSON-LD and omits single-day endDate", () => {
    expect(outingFromJsonLd([order("Visa")])).toBeNull();
    expect(
      outingFromJsonLd([
        {
          "@type": "ComedyEvent",
          name: "Synthetic Comedy Night",
          startDate: "2026-09-20",
          endDate: "2026-09-20",
          location: "Synthetic Club",
        },
      ]),
    ).toEqual({
      name: "Synthetic Comedy Night",
      kind: "comedy",
      startDate: "2026-09-20",
      endDate: null,
      placeName: "Synthetic Club",
      city: null,
      region: null,
      country: null,
      performers: [],
    });
  });
});

describe("productFromJsonLd", () => {
  it("classifies markup pricing as stated, silent, or unclear", () => {
    const read = (offers: unknown, others: unknown[] = []) =>
      productFromJsonLd([
        { "@type": "Product", name: "Synthetic Shirt", offers },
        ...others,
      ]);
    const offer = (price: string, priceCurrency = "USD") => ({
      "@type": "Offer",
      price,
      priceCurrency,
    });
    expect(read([offer("19.00"), offer("19")])).toMatchObject({
      price: 19,
      currency: "USD",
      priceState: { kind: "stated", price: 19 },
    });
    expect(
      read({
        "@type": "Offer",
        priceSpecification: { price: 14.5, priceCurrency: "USD" },
      }),
    ).toMatchObject({
      price: 14.5,
      priceState: { kind: "stated", price: 14.5 },
    });
    expect(
      productFromJsonLd([
        {
          "@type": "Product",
          name: "Synthetic Canvas Tote",
          brand: "Acme",
          url: "https://shop.example.test/tote",
        },
      ]),
    ).toMatchObject({ price: null, priceState: { kind: "silent" } });
    expect(read([offer("19.00"), offer("39.00")])?.priceState).toEqual({
      kind: "unclear",
    });
    expect(
      read(offer("19.00"), [
        {
          "@type": "Product",
          name: "Synthetic Shirt - Large",
          offers: offer("39.00"),
        },
      ])?.priceState,
    ).toEqual({ kind: "unclear" });
    expect(
      read({
        "@type": "Offer",
        priceSpecification: { price: 2500, priceCurrency: "JPY" },
      })?.priceState,
    ).toEqual({ kind: "unclear" });
    expect(read([offer("19.00"), offer("19.00", "CAD")])?.priceState).toEqual({
      kind: "unclear",
    });
  });

  it.each([
    ["the base model", "SYN-B2", { kind: "stated", price: 39 }],
    ["another model", "SYN-W-B2", { kind: "stated", price: 42 }],
    ["a SKU no offer has", "SYN-X", { kind: "unclear" }],
    ["a SKU offered at two prices", "SYN-DUP", { kind: "unclear" }],
    ["no SKU", undefined, { kind: "unclear" }],
  ])("prices several models by the page's SKU: %s", (_label, sku, expected) => {
    const offers = [
      ["SYN-B1", "39.0"],
      ["SYN-B2", "39.0"],
      ["SYN-W-B2", "42.0"],
      ["SYN-DUP", "50.0"],
      ["SYN-DUP", "55.0"],
    ].map(([code, price]) => ({
      "@type": "Offer",
      sku: code,
      price,
      priceCurrency: "USD",
    }));
    expect(
      productFromJsonLd([
        { "@type": "Product", name: "Synthetic Console", sku, offers },
      ])?.priceState,
    ).toEqual(expected);
  });

  it.each([
    [
      "unpriced lamp followed by priced bulb",
      [
        { "@type": "Product", name: "Synthetic Lamp" },
        {
          "@type": "Product",
          name: "Synthetic Bulb",
          offers: { "@type": "Offer", price: "7.00", priceCurrency: "USD" },
        },
      ],
    ],
    [
      "AggregateOffer JPY wrapping currency-less child offer",
      [
        {
          "@type": "Product",
          name: "Synthetic Kettle",
          offers: {
            "@type": "AggregateOffer",
            priceCurrency: "JPY",
            offers: [{ "@type": "Offer", price: 2500 }],
          },
        },
      ],
    ],
    [
      "direct price with foreign priceSpecification currency",
      [
        {
          "@type": "Product",
          name: "Synthetic Mug",
          offers: {
            "@type": "Offer",
            price: "19.00",
            priceSpecification: { priceCurrency: "EUR" },
          },
        },
      ],
    ],
    [
      "valid offer paired with unreadable offer",
      [
        {
          "@type": "Product",
          name: "Synthetic Mug",
          offers: [
            { "@type": "Offer", price: "19.00", priceCurrency: "USD" },
            { "@type": "Offer", price: "TBD", priceCurrency: "USD" },
          ],
        },
      ],
    ],
    [
      "zero-dollar offer",
      [
        {
          "@type": "Product",
          name: "Synthetic Free Guide",
          offers: { "@type": "Offer", price: "0.00", priceCurrency: "USD" },
        },
      ],
    ],
    [
      "sub-cent offer rounding to $0",
      [
        {
          "@type": "Product",
          name: "Synthetic Washer",
          offers: { "@type": "Offer", price: "0.004", priceCurrency: "USD" },
        },
      ],
    ],
    [
      "untitled Product with USD offer",
      [
        {
          "@type": "Product",
          offers: { "@type": "Offer", price: "19.00", priceCurrency: "USD" },
        },
      ],
    ],
    [
      "priced offer beside an offer with no price",
      [
        {
          "@type": "Product",
          name: "Synthetic Mug",
          offers: [
            { "@type": "Offer", price: "19.00", priceCurrency: "USD" },
            { "@type": "Offer", availability: "https://schema.org/OutOfStock" },
          ],
        },
      ],
    ],
    [
      "lowPrice alone without highPrice",
      [
        {
          "@type": "Product",
          name: "Synthetic Mug",
          offers: {
            "@type": "AggregateOffer",
            lowPrice: "19.00",
            priceCurrency: "USD",
          },
        },
      ],
    ],
    [
      "negative offer price",
      [
        {
          "@type": "Product",
          name: "Synthetic Bad Price",
          offers: { "@type": "Offer", price: "-4.50", priceCurrency: "USD" },
        },
      ],
    ],
  ])("marks unclear markup pricing for %s", (_label, docs) => {
    const parsed = productFromJsonLd(docs);
    expect(parsed?.price).toBeNull();
    expect(parsed?.priceState).toEqual({ kind: "unclear" });
  });

  it("agrees with brand-stripped reader titles on silent markup and refuses variant or identifier conflicts", () => {
    const markup = productFromJsonLd([
      {
        "@type": "Product",
        name: "Acme Mini",
        brand: "Acme",
        size: "Small",
        sku: "M1",
      },
    ]);
    for (const [title, brand] of [
      ["Acme Mini", "Acme"],
      ["Acme Mini", null],
      ["Mini", "Acme"],
      ["Mini", null],
    ] as const) {
      expect(
        resolveClipProductPrice(markup, {
          title,
          brand,
          variant: null,
          price: 39,
          currency: "USD",
          identifiers: [],
          confidence: "high",
        }),
      ).toBe(39);
    }
    expect(
      resolveClipProductPrice(markup, {
        title: "Acme Mini",
        brand: "Acme",
        variant: "Large",
        price: 39,
        currency: "USD",
        identifiers: [],
        confidence: "high",
      }),
    ).toBeNull();
    expect(
      resolveClipProductPrice(markup, {
        title: "Acme Mini",
        brand: "Acme",
        variant: null,
        price: 39,
        currency: "USD",
        identifiers: [{ kind: "sku", value: "M2" }],
        confidence: "high",
      }),
    ).toBeNull();
  });
});
