import {
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  updateMemberBrowserCompanionSettingsInput,
} from "@cubby/schemas/browser-companion";
import {
  canonicalOrderId as sharedCanonicalOrderId,
  normalizeOrderKey as sharedNormalizeOrderKey,
} from "@cubby/schemas/purchase-order-identity";
import {
  knownOrderIndexKey,
  originCoversDomain,
} from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { describe, expect, it } from "vite-plus/test";

import {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/policy/order-identity";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { purchaseStateOf } from "../repo/purchase-state";
import {
  autoSettleDecision,
  conservationRefusal,
  orderFromJsonLd,
  pageConflictCues,
  tenderClean,
  isOnlyEstimated,
  withWholePayment,
  type AutoSettleFacts,
} from "./ai-receipt-extraction";
import {
  etagMatches,
  isAllowedBrowserHost,
  resolveBrowserSettings,
} from "./browser-policy";
import {
  approvalScope,
  bestVendorMatch,
  registrableDomain,
  resolveVendorCandidates,
  sameStoreOrigin,
} from "./domain-scope";

const settings = DEFAULT_BROWSER_COMPANION_SETTINGS;

describe("domains", () => {
  it("starts new members with no denied sites (all HTTPS sites enabled)", () => {
    expect(settings.deniedDomains).toEqual([]);
    expect(isAllowedBrowserHost("www.example-retailer.test", settings)).toBe(
      true,
    );
  });

  it("blocks member-denied domains and their subdomains", () => {
    const denied = resolveBrowserSettings({
      deniedDomains: ["example-retailer.test"],
    });
    expect(isAllowedBrowserHost("example-retailer.test", denied)).toBe(false);
    expect(isAllowedBrowserHost("smile.example-retailer.test", denied)).toBe(
      false,
    );
    expect(isAllowedBrowserHost("other-retailer.test", denied)).toBe(true);
  });

  it("rejects wildcards in deniedDomains", () => {
    expect(() =>
      updateMemberBrowserCompanionSettingsInput.parse({
        deniedDomains: ["*"],
      }),
    ).toThrow(/Not a domain/i);
  });

  it("recognizes private suffix roots as non-registrable", () => {
    for (const root of ["pages.dev", "github.io", "myshopify.com"]) {
      expect(registrableDomain(root)).toBeNull();
    }
    expect(registrableDomain("acme.pages.dev")).toBe("acme.pages.dev");
  });

  it("reads Chrome host permission patterns", () => {
    expect(
      originCoversDomain(
        "https://*.example-retailer.test/*",
        "example-retailer.test",
      ),
    ).toBe(true);
    expect(
      originCoversDomain(
        "https://www.example-retailer.test/*",
        "example-retailer.test",
      ),
    ).toBe(true);
    expect(originCoversDomain("https://*/*", "*")).toBe(true);
    expect(originCoversDomain("https://example-retailer.test/*", "*")).toBe(
      false,
    );
    expect(
      originCoversDomain("https://example.test/*", "example-retailer.test"),
    ).toBe(false);
    expect(originCoversDomain("<all_urls>", "example-retailer.test")).toBe(
      false,
    );
  });

  it("matches weak and strong ETags in If-None-Match", () => {
    expect(etagMatches('W/"abc"', 'W/"abc"')).toBe(true);
    expect(etagMatches('"other", "abc"', 'W/"abc"')).toBe(true);
    expect(etagMatches("*", 'W/"abc"')).toBe(true);
    expect(etagMatches('W/"abd"', 'W/"abc"')).toBe(false);
    expect(etagMatches(null, 'W/"abc"')).toBe(false);
  });

  it("builds normalized known-index order keys from the shared order-identity helpers", () => {
    expect(canonicalOrderId).toBe(sharedCanonicalOrderId);
    expect(normalizeOrderKey).toBe(sharedNormalizeOrderKey);
    expect(knownOrderIndexKey("  VACCT-SYN1  ", "Order ID: #syn-1234-2")).toBe(
      "order:VACCT-SYN1:SYN-1234-2",
    );
    expect(knownOrderIndexKey("VACCT-SYN1", "   #abc-99  ")).toBe(
      "order:VACCT-SYN1:ABC-99",
    );
    expect(knownOrderIndexKey("   ", "SYN-1234")).toBeNull();
    expect(knownOrderIndexKey("VACCT-SYN1", "Order ID: #  ")).toBeNull();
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

  const clean: AutoSettleFacts = {
    autoSettleEnabled: true,
    conservation: null,
    refundPresent: false,
    vendor: "resolved",
    tenderClean: true,
    corroboratedByLedger: true,
    confidence: "high",
    warnings: [],
  };

  it("settles only when every gate passes", () => {
    expect(autoSettleDecision(clean)).toEqual({ settle: true, reasons: [] });
    expect(
      autoSettleDecision({ ...clean, autoSettleEnabled: false }).reasons,
    ).toEqual(["auto_settle_disabled"]);
    expect(
      autoSettleDecision({
        ...clean,
        conservation: "sum_mismatch",
        vendor: "ambiguous",
        tenderClean: false,
      }).reasons,
    ).toEqual(["sum_mismatch", "vendor_ambiguous", "ambiguous_tender"]);
  });

  it("needs independent ledger corroboration, never a printed id alone", () => {
    expect(
      autoSettleDecision({ ...clean, corroboratedByLedger: false }).reasons,
    ).toEqual(["uncorroborated"]);
    expect(
      autoSettleDecision({ ...clean, confidence: "medium" }).reasons,
    ).toEqual(["low_confidence"]);
    expect(
      autoSettleDecision({ ...clean, warnings: ["blurry total"] }).reasons,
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

describe("Tier 1 lifecycle and bundle cues", () => {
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
    expect(
      pageConflictCues({
        compactText: "Order total $10.00",
        tables: [{ rows: [["Gift card", "-$5.00"]] }],
      }),
    ).toEqual(["page_conflict_cue"]);
    expect(
      pageConflictCues({
        compactText: "Order total $10.00",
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
  it("reads registrable domains with private suffixes", () => {
    expect(registrableDomain("account.shop.example.com")).toBe("example.com");
    expect(registrableDomain("acme.myshopify.com")).toBe("acme.myshopify.com");
    expect(registrableDomain("www.example.co.uk")).toBe("example.co.uk");
  });

  it("lets the most specific recorded domain win and refuses other ties", () => {
    const parent = { id: "parent", domains: ["example.com"] };
    const child = { id: "child", domains: ["fresh.example.com"] };
    expect(bestVendorMatch("www.fresh.example.com", [parent, child])).toBe(
      child,
    );
    expect(bestVendorMatch("www.example.com", [parent, child])).toBe(parent);
    const twin = { id: "twin", domains: ["example.com"] };
    expect(bestVendorMatch("www.example.com", [parent, twin])).toBe(
      "ambiguous",
    );
    // A Vendor that lists the domain only as its sibling's yields to its owner.
    expect(
      bestVendorMatch("www.example.com", [parent, twin], (row) =>
        row.id === "twin" ? ["example.com"] : [],
      ),
    ).toBe(parent);
    expect(bestVendorMatch("www.other.example", [parent])).toBeNull();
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
      bestVendorMatch("www.megastore.example", [privateBrand, store]),
    ).toBe(store);

    // Explicit browserDomains beats sub-path website matches on the same domain,
    // but ties with another Vendor's root homepage rather than silently outranking it.
    const explicit = {
      id: "explicit",
      domains: ["megastore.example"],
      explicitDomains: ["megastore.example"],
      website: "https://www.megastore.example/orders",
    };
    expect(
      bestVendorMatch("www.megastore.example", [privateBrand, explicit]),
    ).toBe(explicit);
    expect(bestVendorMatch("www.megastore.example", [store, explicit])).toBe(
      "ambiguous",
    );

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
    expect(bestVendorMatch("shop.megastore.example", [subA, subB])).toBe(
      "ambiguous",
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
      bestVendorMatch("www.megastore.example", [owner, siblingAlias], (row) =>
        row.id === "sibling" ? ["megastore.example"] : [],
      ),
    ).toBe(owner);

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
      bestVendorMatch("www.megastore.example", [privateBrand, withDefaultPort]),
    ).toBe("ambiguous");
    expect(
      bestVendorMatch("www.megastore.example", [privateBrand, withEmptyQuery]),
    ).toBe("ambiguous");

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
    expect(bestVendorMatch("acme.myshopify.com", [hosted])).toBeNull();
    const tenant = { domains: ["acme.myshopify.com"] };
    expect(bestVendorMatch("acme.myshopify.com", [hosted, tenant])).toBe(
      tenant,
    );
  });

  it("approves the verified Vendor domain, else the registrable domain", () => {
    const deniedDomains: string[] = [];
    expect(
      approvalScope("orders.shop.example.com", {
        vendorDomains: ["shop.example.com"],
        deniedDomains,
      }),
    ).toBe("shop.example.com");
    expect(approvalScope("account.example.com", { deniedDomains })).toBe(
      "example.com",
    );
    expect(
      approvalScope("account.example.com", {
        deniedDomains: ["account.example.com"],
      }),
    ).toBeNull();
  });

  it("scopes shared platforms to the tenant", () => {
    const deniedDomains: string[] = [];
    expect(approvalScope("acme.myshopify.com", { deniedDomains })).toBe(
      "acme.myshopify.com",
    );
    expect(approvalScope("myshopify.com", { deniedDomains })).toBeNull();
    expect(approvalScope("shop.acme.square.site", { deniedDomains })).toBe(
      "acme.square.site",
    );
    expect(
      approvalScope("www.etsy.com", {
        vendorDomains: ["etsy.com"],
        deniedDomains,
      }),
    ).toBe("etsy.com");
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
      autoSettleDecision({
        autoSettleEnabled: true,
        conservation: null,
        vendor: "resolved",
        tenderClean: true,
        corroboratedByLedger: true,
        confidence: "high",
        warnings: [],
        refundPresent: true,
      }).reasons,
    ).toContain("refund_present");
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
