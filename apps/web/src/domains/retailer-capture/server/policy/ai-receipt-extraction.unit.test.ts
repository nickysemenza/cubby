import { describe, expect, it } from "vite-plus/test";

import {
  captureInputFromExtraction,
  conservationRefusal,
  isCleanPaymentMethod,
  normalizeCountedLineAmounts,
  orderFromJsonLd,
  outingFromJsonLd,
  previewOnlyReasons,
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

const tenderOf = (paymentMethod?: unknown) => {
  const extracted = orderFromJsonLd([order(paymentMethod)]);
  if (!extracted) throw new Error("expected an order");
  return { clean: tenderClean(extracted), tender: extracted.tender };
};

describe("JSON-LD tender", () => {
  it.each([
    "Visa",
    "http://schema.org/CreditCard",
    "https://schema.org/CreditCard",
    "http://purl.org/goodrelations/v1#MasterCard",
    "American Express",
    "Apple Pay",
    "Cash",
    { "@id": "http://purl.org/goodrelations/v1#VISA" },
    { "@type": "PaymentMethod", name: "Debit card" },
  ])(
    "never manufactures a payment from one plain tender %j alone",
    (method) => {
      // `paymentMethod` names a method, never an amount paid: no payment is
      // made up for the total, so the order is never tender-clean on it.
      expect(isCleanPaymentMethod(method)).toBe(true);
      expect(tenderOf(method)).toEqual({ clean: false, tender: "not_printed" });
      expect(orderFromJsonLd([order(method)])!.payments).toEqual([]);
    },
  );

  it("never turns cash into a card payment", () => {
    const extracted = orderFromJsonLd([order("Cash")])!;
    expect(extracted.payments).toEqual([]);
    expect(extracted.tenderNotes).toEqual(["Cash"]);
    // A model read claiming a card paid in cash is not clean either.
    expect(
      tenderClean({
        ...extracted,
        tender: "single_payment",
        tenderNotes: [],
        payments: [
          { tender: "card", label: "Cash", amount: 10, cardLastFour: null },
        ],
      }),
    ).toBe(false);
    expect(
      tenderClean({
        ...extracted,
        tender: "single_payment",
        tenderNotes: [],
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
        ...orderFromJsonLd([order()])!,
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
    "Account balance",
    "Split payment",
    "Partial payment",
    "Pending",
    "PayLaterPlus",
    "Visa 50%",
    "Visa / Gift",
  ])("never passes stored value or an unrecognized method %j", (method) => {
    expect(isCleanPaymentMethod(method)).toBe(false);
    expect(tenderOf(method)).toEqual({
      clean: false,
      tender: "split_or_stored_value",
    });
  });

  it("holds several methods as a split and none as not printed", () => {
    expect(tenderOf(["Visa", "Mastercard"])).toEqual({
      clean: false,
      tender: "split_or_stored_value",
    });
    expect(
      tenderOf(["Visa", { "@type": "PaymentMethod", name: "GiftCard" }]),
    ).toEqual({
      clean: false,
      tender: "split_or_stored_value",
    });
    expect(
      tenderOf(["Visa", { "@type": "PaymentMethod", name: ["GiftCard"] }]),
    ).toEqual({
      clean: false,
      tender: "split_or_stored_value",
    });
    expect(tenderOf()).toEqual({ clean: false, tender: "not_printed" });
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
    const extracted = orderFromJsonLd([order("Visa")])!;
    expect(previewOnlyReasons(extracted)).toEqual([]);
    expect(
      previewOnlyReasons({ ...extracted, total: null, currency: null }),
    ).toEqual(["missing_total", "missing_currency"]);
    expect(
      previewOnlyReasons({ ...extracted, lines: [], currency: "dollars" }),
    ).toEqual(["no_lines", "missing_currency"]);
  });
});

describe("date normalization for capture ingestion", () => {
  it("produces valid ingest input from printed human dates", () => {
    const extracted = orderFromJsonLd([order("Visa")])!;
    const out = captureInputFromExtraction(
      { ...extracted, orderedAt: "April 5, 2026", merchantName: "  " },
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

describe("a line's SKU in the captured receipt", () => {
  it.each([
    ["the one its row proved", "SYN-ROW", "SYN-ROW"],
    ["none on the reader's word alone", undefined, undefined],
  ])("is %s", (_, proven, kept) => {
    const extracted = orderFromJsonLd([order("Visa")])!;
    const [line] = extracted.lines;
    const { orders } = captureInputFromExtraction(
      { ...extracted, lines: [{ ...line!, sku: "SYN-READER" }] },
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
    const base = orderFromJsonLd([order("Visa")])!;
    const raw = {
      ...base,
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
    const base = orderFromJsonLd([order("Visa")])!;
    const [line] = base.lines;
    const { lines } = normalizeCountedLineAmounts({
      ...base,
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
      const base = orderFromJsonLd([order("Visa")])!;
      const [line] = base.lines;
      const { lines } = normalizeCountedLineAmounts({
        ...base,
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
    const base = orderFromJsonLd([order("Visa")])!;
    const raw = {
      ...base,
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
