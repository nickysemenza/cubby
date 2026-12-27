import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import { extractUrlAsin } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { describe, expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { purchaseStateOf } from "../repo/purchase-state";
import {
  conservationRefusal,
  orderFromJsonLd,
  pageConflictCues,
  paidOtherwise,
  settlementDoubts,
  tenderClean,
  isOnlyEstimated,
  withWholePayment,
} from "./ai-receipt-extraction";
import { etagMatches } from "./browser-policy";
import {
  approvalScope,
  registrableDomain,
  resolveVendorCandidates,
  sameStoreOrigin,
  type VendorDomainRow,
} from "./domain-scope";

describe("domains", () => {
  it("recognizes private suffix roots as non-registrable", () => {
    for (const root of ["pages.dev", "github.io", "myshopify.com"]) {
      expect(registrableDomain(root)).toBeNull();
    }
    expect(registrableDomain("acme.pages.dev")).toBe("acme.pages.dev");
  });

  it("spells a printed order number one way", () => {
    expect(normalizeOrderKey("Order ID: #syn-1234-2")).toBe("SYN-1234-2");
    expect(normalizeOrderKey("   #abc-99  ")).toBe("ABC-99");
  });

  it("matches weak and strong ETags in If-None-Match", () => {
    expect(etagMatches('W/"abc"', 'W/"abc"')).toBe(true);
    expect(etagMatches('"other", "abc"', 'W/"abc"')).toBe(true);
    expect(etagMatches("*", 'W/"abc"')).toBe(true);
    expect(etagMatches('W/"abd"', 'W/"abc"')).toBe(false);
    expect(etagMatches(null, 'W/"abc"')).toBe(false);
  });
});

const line = (
  patch: Partial<BrowserExtractedOrder["lines"][number]> = {},
): BrowserExtractedOrder["lines"][number] => ({
  title: "x",
  quantity: 1,
  unit: null,
  unitPrice: null,
  amount: 10,
  sku: null,
  sourceBlockIds: [],
  productLinkId: null,
  imageId: null,
  ...patch,
});

const order = (
  patch: Partial<BrowserExtractedOrder> = {},
): BrowserExtractedOrder => ({
  orderId: "SYN-1001",
  orderedAt: "2026-01-15",
  merchantName: "Synthetic shop",
  currency: "USD",
  total: 12.5,
  subtotal: 10,
  lines: [line({ title: "Synthetic widget", amount: 10 })],
  charges: [{ kind: "tax", label: "Tax", amount: 2.5 }],
  payments: [
    {
      tender: "card",
      label: "Card ending 0000",
      amount: 12.5,
      cardLastFour: "0000",
    },
  ],
  refunds: [],
  tenderNotes: [],
  tender: "single_payment",
  confidence: "high",
  warnings: [],
  ...patch,
});

describe("AI receipt gates", () => {
  it("conserves to the cent", () => {
    expect(conservationRefusal(order())).toBeNull();
    expect(conservationRefusal(order({ total: 12.51 }))).toBe("sum_mismatch");
    expect(conservationRefusal(order({ total: null }))).toBe("missing_total");
    expect(conservationRefusal(order({ currency: "EUR" }))).toBe(
      "foreign_currency",
    );
    expect(
      conservationRefusal(
        order({
          lines: [line({ amount: null })],
        }),
      ),
    ).toBe("unpriced_line");
    expect(
      conservationRefusal(
        order({
          total: 10.005,
          charges: [],
          lines: [line({ amount: 10.005 })],
        }),
      ),
    ).toBe("fractional_cents");
    expect(conservationRefusal(order({ lines: [] }))).toBe("no_lines");
    // A currency the page never stated is never assumed to be USD.
    expect(conservationRefusal(order({ currency: null }))).toBe(
      "missing_currency",
    );
    expect(conservationRefusal(order({ currency: "usd" }))).toBeNull();
  });

  it("flags gift cards, points and split tender", () => {
    expect(tenderClean(order())).toBe(true);
    // No tender notes is not proof of one plain payment.
    expect(tenderClean(order({ tender: "not_printed" }))).toBe(false);
    expect(tenderClean(order({ tender: "split_or_stored_value" }))).toBe(false);
    expect(tenderClean(order({ tenderNotes: ["Paid partly by card"] }))).toBe(
      false,
    );
    expect(
      tenderClean(
        order({
          charges: [
            { kind: "discount", label: "Gift card applied", amount: -5 },
          ],
        }),
      ),
    ).toBe(false);
  });

  type Payment = BrowserExtractedOrder["payments"][number];
  const unpriced = (patch: Partial<Payment> = {}) => ({
    ...order().payments[0]!,
    amount: null,
    ...patch,
  });
  it.each<[string, Partial<BrowserExtractedOrder>, boolean]>([
    ["one card", {}, true],
    ["one wallet", { payments: [unpriced({ tender: "wallet" })] }, true],
    ["one bank", { payments: [unpriced({ tender: "bank" })] }, true],
    ["a split", { tender: "split_or_stored_value" }, false],
    ["an unknown tender", { payments: [unpriced({ tender: "other" })] }, false],
    ["points", { payments: [unpriced({ tender: "points" })] }, false],
    ["two cards", { payments: [unpriced(), unpriced()] }, false],
    ["no payment", { payments: [] }, false],
    ["a printed amount", { payments: order().payments }, false],
    ["cash", { payments: [unpriced({ label: "Cash" })] }, false],
    [
      "a gift card label",
      { payments: [unpriced({ label: "Gift card" })] },
      false,
    ],
    ["a warning", { warnings: ["A refund is pending"] }, false],
    ["a tender note", { tenderNotes: ["Paid partly by card"] }, false],
    ["no total", { total: null }, false],
  ])(
    "reads a payment not printed as the whole total for %s: %j",
    (_what, patch, clean) => {
      const read = order({
        tender: "not_printed",
        payments: [unpriced()],
        ...patch,
      });
      expect(tenderClean(read)).toBe(false);
      expect(tenderClean(withWholePayment(read))).toBe(clean);
    },
  );

  const off = (
    label: string,
    amount: number,
    kind: "discount" | "fee" = "discount",
  ) => ({ kind, label, amount });
  const missing = line({ title: "Synthetic lamp", amount: 4 });
  const [widget] = order().lines;
  const [tax] = order().charges;
  it.each([
    "Out of stock (1)",
    "Out-of-stock",
    "Item unavailable",
    "Removed",
    "Not charged",
  ])("drops the item a charge takes off again: %s", (label) => {
    const read = order({
      lines: [widget!, missing],
      charges: [off(label, -4), tax!],
    });
    expect(conservationRefusal(read)).toBe("subtotal_mismatch");
    expect(withWholePayment(read)).toEqual(order());
  });

  it("drops an item printed with only its unit price", () => {
    const read = order({
      lines: [widget!, { ...missing, amount: null, unitPrice: 4 }],
      charges: [tax!, off("Out of stock", -4)],
    });
    expect(withWholePayment(read)).toEqual(order());
  });

  it.each([
    ["a list price above what was charged", { unitPrice: 15 }, null],
    ["a printed count of three for two", { quantity: 3, unitPrice: 5 }, null],
    ["a price below what was charged", { unitPrice: 8 }, "line_arithmetic"],
    [
      "the charge as the price of each",
      { quantity: 3, unitPrice: 10 },
      "line_arithmetic",
    ],
    [
      "a price per weight",
      { quantity: 3, unit: "lb", unitPrice: 5 },
      "line_arithmetic",
    ],
  ])("reads %s beside the line's amount", (_what, patch, refusal) => {
    const read = order({ lines: [{ ...widget!, ...patch }] });
    expect(conservationRefusal(read)).toBe("line_arithmetic");
    expect(conservationRefusal(withWholePayment(read))).toBe(refusal);
  });

  it.each<[string, Partial<BrowserExtractedOrder>]>([
    ["no line of that price", { charges: [off("Out of stock", -3)] }],
    [
      "two lines of that price",
      { lines: [missing, { ...missing, title: "Synthetic rug" }] },
    ],
    [
      "one of two units, beside an item of that price",
      { lines: [missing, line({ title: "Pair", quantity: 2, amount: 8 })] },
    ],
    [
      "a fee of that price",
      { charges: [off("Bag fee", 4, "fee"), off("Bag fee removed", -4)] },
    ],
    ["an ordinary discount", { charges: [off("Coupon", -4)] }],
    ["a positive charge", { charges: [off("Out of stock fee", 4, "fee")] }],
  ])("keeps every line and charge with %s", (_what, patch) => {
    const read = order({
      lines: [widget!, missing],
      charges: [off("Out of stock", -4)],
      ...patch,
    });
    expect(withWholePayment(read)).toEqual(read);
  });

  it.each<[string, number | null, boolean]>([
    ["Orchard Rewards Basil", 10, true],
    ["Five Points Oat Milk, 32 oz", 10, true],
    ["Orchard Rewards Basil", -10, false],
    ["Orchard Rewards Basil", 0, false],
    ["Orchard Rewards Basil", null, false],
    ["Rewards", 10, false],
    ["Rewards applied", 10, false],
    ["500 points redeemed", 10, false],
    ["Paid with points", 10, false],
    ["Paid with Orchard points", 10, false],
    ["Points payment", 10, false],
    ["Rewards credit", 10, false],
    ["Points balance", 10, false],
    ["Gift card", 10, false],
    ["Orchard Rewards gift card", 10, false],
    ["$50 e-gift card", 10, false],
    ["Store credit", 10, false],
    ["Spa voucher", 10, false],
    ["Oak tray (refund pending)", 10, false],
  ])("reads the line %j at %j as goods: %j", (title, amount, clean) => {
    const [line] = order().lines;
    expect(tenderClean(order({ lines: [{ ...line!, title, amount }] }))).toBe(
      clean,
    );
  });

  const clean = { conservation: null, corroborated: true };

  it("settles only when every gate passes", () => {
    expect(settlementDoubts(order(), clean)).toEqual([]);
    expect(
      settlementDoubts(order({ tender: "split_or_stored_value" }), {
        ...clean,
        conservation: "sum_mismatch",
      }),
    ).toEqual(["sum_mismatch", "ambiguous_tender"]);
  });

  it("lets the bank stand only for a payment that is not given at all", () => {
    const paidBy = (patch: Partial<BrowserExtractedOrder>) =>
      settlementDoubts(order(patch), { ...clean, mayLackPayment: true });
    expect(paidBy({ payments: [] })).toEqual([]);
    expect(settlementDoubts(order({ payments: [] }), clean)).toEqual([
      "ambiguous_tender",
    ]);
    expect(paidBy({ payments: [], tender: "split_or_stored_value" })).toEqual([
      "ambiguous_tender",
    ]);
    expect(paidBy({ payments: [unpriced({ label: "Gift card" })] })).toEqual([
      "ambiguous_tender",
    ]);
  });

  it("needs independent ledger corroboration, never a printed id alone", () => {
    expect(
      settlementDoubts(order(), { ...clean, corroborated: false }),
    ).toEqual(["uncorroborated"]);
    expect(settlementDoubts(order({ confidence: "medium" }), clean)).toEqual([
      "low_confidence",
    ]);
    expect(
      settlementDoubts(order({ warnings: ["blurry total"] }), clean),
    ).toEqual(["extraction_warnings"]);
  });

  it("reads a schema.org Order before any model call", () => {
    const tier1 = orderFromJsonLd([
      {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: "SYN-2002",
        orderDate: "2026-02-01T10:00:00Z",
        seller: { "@type": "Organization", name: "Synthetic shop" },
        totalPaymentDue: {
          "@type": "PriceSpecification",
          price: "20.00",
          priceCurrency: "USD",
        },
        acceptedOffer: [
          {
            "@type": "Offer",
            price: "10.00",
            eligibleQuantity: { value: 2 },
            itemOffered: {
              "@type": "Product",
              name: "Synthetic gadget",
              sku: "G-1",
            },
          },
        ],
      },
    ]);
    expect(tier1).toMatchObject({
      orderId: "SYN-2002",
      orderedAt: "2026-02-01",
      total: 20,
      currency: "USD",
      // No paymentMethod printed: the markup never proves one plain tender.
      tender: "not_printed",
      confidence: "high",
      lines: [
        { title: "Synthetic gadget", quantity: 2, amount: 20, sku: "G-1" },
      ],
    });
    expect(orderFromJsonLd([{ "@type": "Product", name: "x" }])).toBeNull();
    const unstated = orderFromJsonLd([
      {
        "@type": "Order",
        orderNumber: "SYN-2003",
        paymentMethod: "https://schema.org/CreditCard",
        totalPaymentDue: { price: "10.00" },
        acceptedOffer: [{ price: "10.00", itemOffered: { name: "x" } }],
      },
    ]);
    expect(unstated).toMatchObject({
      currency: null,
      // A named method is a note, never a payment of the total.
      tender: "not_printed",
      payments: [],
    });
    expect(conservationRefusal(unstated!)).toBe("missing_currency");
  });
});

describe("Tier 1 lifecycle and markup cues", () => {
  it.each<[string, object, string[]]>([
    ["a gift card", { paymentMethod: "GiftCard" }, ["page_conflict_cue"]],
    [
      "store credit",
      { paymentMethod: { name: "Store credit" } },
      ["page_conflict_cue"],
    ],
    ["a card named after rewards", { paymentMethod: "Visa Rewards" }, []],
    ["rewards alone", { paymentMethod: "Rewards" }, ["page_conflict_cue"]],
    [
      "a cancelled item",
      { orderedItem: { orderItemStatus: "https://schema.org/OrderCancelled" } },
      ["order_status_ordercancelled"],
    ],
    [
      "a refunded invoice",
      { partOfInvoice: { paymentStatus: "Refunded" } },
      ["order_status_refunded"],
    ],
    [
      "a paid invoice of a shipped gift card",
      {
        orderedItem: {
          name: "Synthetic gift card",
          orderItemStatus: "Shipped",
        },
        partOfInvoice: { paymentStatus: "PaymentComplete" },
      },
      [],
    ],
  ])("reads %s in the markup", (_, order, cues) => {
    expect(
      pageConflictCues({ jsonLd: [{ "@type": "Order", ...order }] }),
    ).toEqual(cues);
  });

  it("never trusts a cancelled, returned or problem Order as high confidence", () => {
    for (const status of [
      "https://schema.org/OrderCancelled",
      "OrderReturned",
      { "@id": "https://schema.org/OrderProblem" },
    ]) {
      const tier1 = orderFromJsonLd([
        {
          "@type": "Order",
          orderNumber: "SYN-3003",
          orderDate: "2026-02-01",
          orderStatus: status,
          totalPaymentDue: { price: "10.00", priceCurrency: "USD" },
          acceptedOffer: [{ price: "10.00", itemOffered: { name: "x" } }],
        },
      ])!;
      expect(tier1.confidence).toBe("medium");
      expect(tier1.warnings).toHaveLength(1);
    }
    expect(
      pageConflictCues({
        jsonLd: [{ "@type": "Order", orderStatus: "OrderCancelled" }],
      }),
    ).toEqual(["order_status_ordercancelled"]);
    // Order matching drops a printed label; counting a page's orders must not.
    expect(
      pageConflictCues({
        jsonLd: ["Order #1001", "Return #1001"].map((orderNumber) => ({
          "@type": "Order",
          orderNumber,
        })),
      }),
    ).toEqual(["order_identity_conflict"]);
    expect(
      pageConflictCues({
        jsonLd: [{ "@type": "Order", orderStatus: "OrderDelivered" }],
      }),
    ).toEqual([]);
  });
});

describe("purchase stage", () => {
  it("does not treat passing quality checks as a payment receipt", () => {
    expect(
      purchaseStateOf({
        itemized: true,
        latestExtraction: "ready",
        checks: {
          purchase_itemization: "pass",
          settlement_reference: "pass",
          settlement_mismatch: "pass",
        },
      }).stage,
    ).toBe("itemized");
  });
  it("holds settlement when paperwork conflicts or the reference is waived", () => {
    for (const checks of [
      { settlement_reference: "pass", paperwork_mismatch: "gap" },
      { settlement_reference: "waived", paperwork_mismatch: "pass" },
    ]) {
      expect(
        purchaseStateOf({
          itemized: true,
          latestExtraction: "ok",
          checks,
          postedMatch: true,
        }).stage,
      ).toBe("itemized");
    }
  });
  it("climbs captured, itemized, settled and drops to needs_review", () => {
    expect(
      purchaseStateOf({
        itemized: false,
        latestExtraction: "ok",
        checks: null,
      }),
    ).toMatchObject({ stage: "captured", completenessScore: null });
    expect(
      purchaseStateOf({
        itemized: true,
        latestExtraction: "ok",
        checks: { purchase_itemization: "pass", settlement_reference: "gap" },
      }),
    ).toMatchObject({
      stage: "itemized",
      // purchase_itemization (3) / (3 + 2) = 60%
      completenessScore: 0.6,
      openGapCount: 1,
      openGaps: ["settlement_reference"],
    });
    expect(
      purchaseStateOf({
        itemized: true,
        latestExtraction: "ok",
        checks: {
          purchase_itemization: "pass",
          settlement_reference: "pass",
          order_id: "gap",
          // Removed / unknown keys are ignored instead of padding or dragging down the score.
          removed_legacy_check: "gap",
        },
        postedMatch: true,
      }),
    ).toMatchObject({
      stage: "settled",
      // (3 + 2) / (3 + 2 + 1) = 83%
      completenessScore: 0.83,
    });
    expect(
      purchaseStateOf({
        itemized: true,
        latestExtraction: "needs_review",
        checks: {},
      }).stage,
    ).toBe("needs_review");
    // Open purchase_itemization halves weighted completenessScore; terminal waiver caps at 0.99.
    expect(
      purchaseStateOf({
        itemized: false,
        latestExtraction: "ok",
        checks: {
          purchase_vendor_account: "pass",
          purchase_date: "pass",
          order_id: "pass",
          stated_total: "pass",
          purchase_itemization: "gap",
        },
      }).completenessScore,
    ).toBe(0.31);
    expect(
      purchaseStateOf({
        itemized: false,
        latestExtraction: "ok",
        checks: {
          purchase_vendor_account: "pass",
          purchase_date: "pass",
          order_id: "pass",
          stated_total: "pass",
          purchase_itemization: "waived",
        },
      }).completenessScore,
    ).toBe(0.99);
    // A waiting waiver (e.g. history_expired) flips back to an open gap and halves the score.
    expect(
      purchaseStateOf({
        itemized: false,
        latestExtraction: "ok",
        checks: {
          purchase_vendor_account: "pass",
          purchase_date: "pass",
          order_id: "pass",
          stated_total: "pass",
          purchase_itemization: "waived",
        },
        waitingChecks: new Set(["purchase_itemization"]),
      }),
    ).toMatchObject({
      completenessScore: 0.31,
      openGaps: ["purchase_itemization"],
    });
    expect(
      purchaseStateOf({
        itemized: false,
        latestExtraction: "ok",
        checks: {
          purchase_vendor_account: "pass",
          purchase_date: "pass",
          order_id: "pass",
          stated_total: "gap",
          purchase_itemization: "not_applicable",
        },
      }).completenessScore,
    ).toBe(0.8);
  });
});

describe("store scope", () => {
  const candidatesFor: <T extends VendorDomainRow>(
    ...args: Parameters<typeof resolveVendorCandidates<T>>
  ) => T[] = (...args) => resolveVendorCandidates(...args).candidates;

  it("reads an ASIN only from an Amazon address", () => {
    const path = "/Some-Mug/dp/b0synmug01/ref=x";
    expect(extractUrlAsin(`https://www.amazon.com${path}`)).toBe("B0SYNMUG01");
    expect(extractUrlAsin(`https://smile.amazon.co.uk${path}`)).toBe(
      "B0SYNMUG01",
    );
    for (const host of ["shop.example", "notamazon.com", "amazon.com.example"])
      expect(extractUrlAsin(`https://${host}${path}`)).toBeNull();
  });

  it("reads registrable domains with private suffixes", () => {
    expect(registrableDomain("account.shop.example.com")).toBe("example.com");
    expect(registrableDomain("acme.myshopify.com")).toBe("acme.myshopify.com");
    expect(registrableDomain("www.example.co.uk")).toBe("example.co.uk");
  });

  it("lets the most specific recorded domain win and refuses other ties", () => {
    const parent = { id: "parent", domains: ["example.com"] };
    const child = { id: "child", domains: ["fresh.example.com"] };
    expect(candidatesFor("www.fresh.example.com", [parent, child])).toEqual([
      child,
    ]);
    expect(candidatesFor("www.example.com", [parent, child])).toEqual([parent]);
    const twin = { id: "twin", domains: ["example.com"] };
    expect(candidatesFor("www.example.com", [parent, twin])).toHaveLength(2);
    // A Vendor that lists the domain only as its sibling's yields to its owner.
    expect(
      candidatesFor("www.example.com", [parent, twin], (row) =>
        row.id === "twin" ? ["example.com"] : [],
      ),
    ).toEqual([parent]);
    expect(candidatesFor("www.other.example", [parent])).toEqual([]);
  });

  it("narrows domain ties by explicit browserDomains, then root homepage over brand sub-paths", () => {
    const store = {
      id: "store",
      domains: ["megastore.example"],
      website: "https://www.megastore.example/",
    };
    const privateBrand = {
      id: "brand",
      domains: ["megastore.example"],
      website: "https://www.megastore.example/stores/house-brand",
    };
    expect(
      candidatesFor("www.megastore.example", [privateBrand, store]),
    ).toEqual([store]);

    // Explicit browserDomains beats sub-path website matches on the same domain,
    // but ties with another Vendor's root homepage rather than silently outranking it.
    const explicit = {
      id: "explicit",
      domains: ["megastore.example"],
      explicitDomains: ["megastore.example"],
      website: "https://www.megastore.example/orders",
    };
    expect(
      candidatesFor("www.megastore.example", [privateBrand, explicit]),
    ).toEqual([explicit]);
    expect(
      candidatesFor("www.megastore.example", [store, explicit]),
    ).toHaveLength(2);

    // Two root-homepage Vendors remain a primary tie (eligible for account tie-break).
    const secondRoot = {
      id: "root-brand",
      domains: ["megastore.example"],
      website: "https://megastore.example",
    };
    expect(
      resolveVendorCandidates("www.megastore.example", [store, secondRoot]),
    ).toEqual({ candidates: [store, secondRoot], primaryTie: true });

    // Two sub-path-only Vendors are NOT a primary tie.
    const secondSubPath = {
      id: "brand-b",
      domains: ["megastore.example"],
      website: "https://www.megastore.example/stores/other-brand",
    };
    expect(
      resolveVendorCandidates("www.megastore.example", [
        privateBrand,
        secondSubPath,
      ]),
    ).toEqual({ candidates: [privateBrand, secondSubPath], primaryTie: false });

    // A root website on a shorter parent domain cannot break a tie at a more specific subdomain.
    const subA = {
      id: "sub-a",
      domains: ["shop.megastore.example", "megastore.example"],
      website: "https://megastore.example/",
    };
    const subB = {
      id: "sub-b",
      domains: ["shop.megastore.example"],
      website: "https://shop.megastore.example/stores/b",
    };
    expect(candidatesFor("shop.megastore.example", [subA, subB])).toHaveLength(
      2,
    );

    // Sibling reconciliation runs before explicit browserDomains so a sibling
    // alias can never outrank the domain owner.
    const owner = {
      id: "owner",
      domains: ["megastore.example"],
      website: "https://www.megastore.example/",
    };
    const siblingAlias = {
      id: "sibling",
      domains: ["megastore.example"],
      explicitDomains: ["megastore.example"],
      website: "https://www.grocer.example/",
    };
    expect(
      candidatesFor("www.megastore.example", [owner, siblingAlias], (row) =>
        row.id === "sibling" ? ["megastore.example"] : [],
      ),
    ).toEqual([owner]);

    // Explicit default ports (`:443`) and empty query/hash delimiters (`/?`, `/#`)
    // do not qualify as root homepage URLs.
    const withDefaultPort = {
      id: "port",
      domains: ["megastore.example"],
      website: "https://www.megastore.example:443/",
    };
    const withEmptyQuery = {
      id: "query",
      domains: ["megastore.example"],
      website: "https://www.megastore.example/?",
    };
    expect(
      candidatesFor("www.megastore.example", [privateBrand, withDefaultPort]),
    ).toHaveLength(2);
    expect(
      candidatesFor("www.megastore.example", [privateBrand, withEmptyQuery]),
    ).toHaveLength(2);

    // Marketplace roots and seller subdomains are never eligible for
    // account-based tie-breaking (`primaryTie: false`).
    const marketA = {
      id: "market-a",
      domains: ["etsy.com"],
      website: "https://www.etsy.com/",
    };
    const marketB = {
      id: "market-b",
      domains: ["etsy.com"],
      website: "https://etsy.com",
    };
    expect(
      resolveVendorCandidates("seller.etsy.com", [marketA, marketB]),
    ).toEqual({ candidates: [marketA, marketB], primaryTie: false });
  });

  it("never identifies a Vendor by a bare hosting platform", () => {
    const hosted = { domains: ["myshopify.com"] };
    expect(candidatesFor("acme.myshopify.com", [hosted])).toEqual([]);
    const tenant = { domains: ["acme.myshopify.com"] };
    expect(candidatesFor("acme.myshopify.com", [hosted, tenant])).toEqual([
      tenant,
    ]);
  });

  it("scopes a page to its store, or to the tenant on a shared platform", () => {
    expect(approvalScope("account.example.com")).toBe("example.com");
    expect(approvalScope("acme.myshopify.com")).toBe("acme.myshopify.com");
    expect(approvalScope("myshopify.com")).toBeNull();
    expect(approvalScope("shop.acme.square.site")).toBe("acme.square.site");
    expect(approvalScope("www.etsy.com")).toBe("etsy.com");
    expect(sameStoreOrigin("acme.myshopify.com", "other.myshopify.com")).toBe(
      false,
    );
    expect(sameStoreOrigin("www.example.com", "orders.example.com")).toBe(true);
  });

  it("stores only plain HTTPS pages", () => {
    expect(verifiedPageUrl("https://shop.example.com/orders/5550001#top")).toBe(
      "https://shop.example.com/orders/5550001",
    );
    expect(
      verifiedPageUrl("https://shop.example.com/order-details?orderID=555"),
    ).toBe("https://shop.example.com/order-details?orderID=555");
    for (const url of [
      "https://shop.example.com/orders/1?accessToken=abc",
      "https://shop.example.com/orders/1?action=cancel",
      "https://shop.example.com/orders/1?email=member%40example.com",
      "https://shop.example.com/orders/1/cancel",
      "http://shop.example.com/orders/1",
      "https://user:pw@shop.example.com/orders/1",
      "https://shop.example.com:8443/orders/1",
      "https://shop.example.com/redirect?to=x",
      "https://shop.example.com/orders/1?token=abc",
      "https://shop.example.com/orders/1?utm_source=mail",
      "https://shop.example.com/orders/1?X-Amz-Signature=abc",
    ])
      expect(verifiedPageUrl(url)).toBeNull();
  });
});

describe("payment and refund gates", () => {
  it("settles a single card payment equal to the total only", () => {
    const card = {
      tender: "card" as const,
      label: "Card ending 0000",
      amount: 12.5,
      cardLastFour: "0000",
    };
    expect(tenderClean(order({ payments: [card] }))).toBe(true);
    expect(
      tenderClean(
        order({
          payments: [
            { ...card, amount: 7.5 },
            // (split tender)
            {
              tender: "gift_card",
              label: "Gift card",
              amount: 5,
              cardLastFour: null,
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      conservationRefusal(order({ payments: [{ ...card, amount: 11 }] })),
    ).toBe("payment_mismatch");
    expect(
      tenderClean(
        order({
          refunds: [
            {
              label: "Refund",
              amount: 2,
              toStoredValue: false,
              reference: null,
              creditedAt: null,
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it("never reads single_payment without a full-total printed payment", () => {
    const card = {
      tender: "card" as const,
      label: "Card ending 0000",
      amount: 12.5,
      cardLastFour: "0000",
    };
    expect(tenderClean(order({ payments: [] }))).toBe(false);
    expect(tenderClean(order({ payments: [{ ...card, amount: null }] }))).toBe(
      false,
    );
    expect(tenderClean(order({ payments: [{ ...card, amount: 10 }] }))).toBe(
      false,
    );
  });

  it("never excuses weighed arithmetic because the unit price is the amount", () => {
    // 3 lb at $10/lb is $30, never a $10 line.
    expect(
      conservationRefusal(
        order({
          lines: [line({ quantity: 3, unit: "lb", unitPrice: 10, amount: 10 })],
          subtotal: 10,
          total: 12.5,
        }),
      ),
    ).toBe("line_arithmetic");
    expect(
      conservationRefusal(
        order({
          lines: [line({ quantity: 3, unitPrice: 3.33, amount: 10 })],
          subtotal: 10,
          total: 12.5,
        }),
      ),
    ).toBeNull();
  });

  it("checks weighted line arithmetic and the printed subtotal", () => {
    expect(
      conservationRefusal(
        order({
          lines: [line({ quantity: 1.5, unit: "lb", unitPrice: 4, amount: 6 })],
          subtotal: 6,
          total: 8.5,
          payments: [],
        }),
      ),
    ).toBeNull();
    expect(
      conservationRefusal(
        order({
          lines: [line({ quantity: 1.5, unit: "lb", unitPrice: 4, amount: 7 })],
          subtotal: 7,
          total: 9.5,
          payments: [],
        }),
      ),
    ).toBe("line_arithmetic");
    expect(conservationRefusal(order({ subtotal: 11 }))).toBe(
      "subtotal_mismatch",
    );
  });

  it("holds an order that carries a refund", () => {
    expect(
      settlementDoubts(
        order({
          refunds: [
            {
              label: "Refund",
              amount: 2,
              toStoredValue: false,
              reference: null,
              creditedAt: null,
            },
          ],
        }),
        { conservation: null, corroborated: true, paidInFull: true },
      ),
    ).toContain("refund_present");
  });

  // Both readings call each of these one card payment of the whole total.
  const labelled = (label: string, cardLastFour: string | null = "4242") =>
    order({
      payments: [{ tender: "card", label, amount: 12.5, cardLastFour }],
    });
  it.each<[string, string | null, boolean]>([
    ["Rewards Visa ending in 4242", "4242", true],
    ["Visa Check Card ending in 4242", "4242", true],
    // Without a card number, the words are all that shows other money.
    ["Rewards", null, false],
    ["Rewards ending in 4242", "4242", false],
    ["Rewards Visa ending in 1234", "4242", false],
    ["Check", null, false],
    ["Gift card ending in 4242", "4242", false],
    ["Rewards gift card ending in 4242", "4242", false],
    ["Cash", "4242", false],
    ["Points ending in 4242", "4242", false],
    ["Store credit ending in 4242", "4242", false],
    ["Split payment, Visa ending in 4242", "4242", false],
    ["Refund to Rewards Visa ending in 4242", "4242", false],
  ])("reads the label %j with the card %j as one card: %j", (...given) => {
    const [label, ending, isCard] = given;
    // Not even a final charge of the whole total clears another tender.
    for (const paidInFull of [false, true])
      expect(tenderClean(labelled(label, ending), paidInFull)).toBe(isCard);
  });

  it("asks of a linked mail's card label what a page's is asked", () => {
    expect(paidOtherwise(labelled("Rewards Visa ending in 4242"))).toBe(false);
    expect(paidOtherwise(labelled("Rewards", null))).toBe(true);
    expect(paidOtherwise(labelled("Gift card ending in 4242"))).toBe(true);
  });
});

describe("a doubt that is only an estimated label", () => {
  it.each([
    ["Estimated Total"],
    ["Estimated Order Total"],
    ["Order total labelled 'Estimated total'"],
    ["total is labelled estimated"],
    ["Estimated Total is not final"],
    ["Estimated tax to be collected:"],
    ["Estimated Total", "Estimated sales tax"],
  ])("is settled by the bank: %j", (...warnings) => {
    expect(isOnlyEstimated({ warnings })).toBe(true);
  });
  it.each([
    [],
    ["Estimated"],
    ["Order total is not final"],
    ["Estimated weight"],
    ["Estimated total weight"],
    ["Estimated total $20.00"],
    ["Estimated total, pending"],
    ["Estimated total is illegible"],
    ["Estimated total is before the gift card"],
    ["Estimated refund total"],
    ["Estimated Total", "Not yet shipped"],
  ])("is not one of these: %j", (...warnings) => {
    expect(isOnlyEstimated({ warnings })).toBe(false);
  });
});
