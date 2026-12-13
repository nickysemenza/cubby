import { DEFAULT_BROWSER_COMPANION_SETTINGS } from "@cubby/schemas/browser-companion";
import { describe, expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { purchaseStateOf } from "../repo/purchase-state";
import {
  autoSettleDecision,
  conservationRefusal,
  orderFromJsonLd,
  tenderClean,
  type AutoSettleFacts,
} from "./ai-receipt-extraction";
import {
  approveDomain,
  etagMatches,
  isApprovedHost,
  orderDetailUrl,
  originCoversDomain,
  resolveAccountPolicy,
} from "./browser-policy";

const settings = DEFAULT_BROWSER_COMPANION_SETTINGS;

describe("VendorAccount browser overrides", () => {
  it("inherits the member default until an account overrides it, then resets", () => {
    const inherited = resolveAccountPolicy(
      {
        browserPassiveCaptureOverride: null,
        browserQuietBackfillOverride: null,
        browserBackgroundFetchOverride: null,
      },
      settings,
    );
    expect(inherited.passiveCapture).toEqual({
      mode: "inherit",
      storedValue: null,
      value: settings.passiveOrderCapture,
      fallbackValue: settings.passiveOrderCapture,
      source: "memberBrowserCompanionSettings",
      matchesFallback: true,
      canReset: false,
    });
    const overridden = resolveAccountPolicy(
      {
        browserPassiveCaptureOverride: false,
        browserQuietBackfillOverride: settings.quietOrderListBackfill,
        browserBackgroundFetchOverride: null,
      },
      { ...settings, backgroundOrderFetch: false },
    );
    expect(overridden.passiveCapture).toMatchObject({
      mode: "explicit",
      value: false,
      fallbackValue: true,
      matchesFallback: false,
      canReset: true,
    });
    // An explicit value equal to the default is still an override to reset.
    expect(overridden.quietBackfill).toMatchObject({
      mode: "explicit",
      matchesFallback: true,
      canReset: true,
    });
    expect(overridden.backgroundFetch).toMatchObject({
      mode: "inherit",
      value: false,
    });
  });

  it("gates inherited capture on approved domains and blocks denied domains", () => {
    const empty = {
      browserPassiveCaptureOverride: null,
      browserQuietBackfillOverride: null,
      browserBackgroundFetchOverride: null,
    };
    expect(
      resolveAccountPolicy(empty, settings, ["amazon.com"]).passiveCapture,
    ).toMatchObject({ mode: "inherit", value: true, fallbackValue: true });
    expect(
      resolveAccountPolicy(empty, settings, ["shop.example"]).passiveCapture,
    ).toMatchObject({ mode: "inherit", value: false, fallbackValue: false });
    expect(
      resolveAccountPolicy(
        { ...empty, browserPassiveCaptureOverride: true },
        settings,
        ["shop.example"],
      ).passiveCapture,
    ).toMatchObject({ mode: "explicit", value: true, fallbackValue: false });
    expect(
      resolveAccountPolicy(
        { ...empty, browserPassiveCaptureOverride: true },
        settings,
        ["chase.com"],
      ).passiveCapture,
    ).toMatchObject({ mode: "inherit", value: false, fallbackValue: false });
  });
});

describe("domains", () => {
  it("never approves a built-in or member-denied domain", () => {
    expect(
      approveDomain(settings, "https://www.example-retailer.test/item").settings
        .approvedDomains,
    ).toContain("example-retailer.test");
    const denied = { ...settings, deniedDomains: ["example-retailer.test"] };
    expect(
      approveDomain(denied, "https://shop.example-retailer.test/item"),
    ).toEqual({ settings: denied, approved: false });
    expect(isApprovedHost("smile.amazon.com", settings)).toBe(true);
    expect(
      isApprovedHost("smile.amazon.com", {
        ...settings,
        deniedDomains: ["amazon.com"],
      }),
    ).toBe(false);
  });

  it("reads Chrome host permission patterns", () => {
    expect(originCoversDomain("https://*.amazon.com/*", "amazon.com")).toBe(
      true,
    );
    expect(originCoversDomain("https://www.amazon.com/*", "amazon.com")).toBe(
      true,
    );
    expect(originCoversDomain("https://example.test/*", "amazon.com")).toBe(
      false,
    );
    expect(originCoversDomain("<all_urls>", "amazon.com")).toBe(false);
  });

  it("builds order URLs only for proven vendors and printed order ids", () => {
    expect(orderDetailUrl(["amazon.com"], "111-0000000-0000001")).toBe(
      "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001",
    );
    expect(
      orderDetailUrl(["wholefoodsmarket.com"], "111-0000000-0000001"),
    ).toContain("/fopo/order-details");
    expect(orderDetailUrl(["example.test"], "111-0000000-0000001")).toBeNull();
    expect(orderDetailUrl(["amazon.com"], "../../evil")).toBeNull();
  });

  it("matches weak and strong ETags in If-None-Match", () => {
    expect(etagMatches('W/"abc"', 'W/"abc"')).toBe(true);
    expect(etagMatches('"other", "abc"', 'W/"abc"')).toBe(true);
    expect(etagMatches("*", 'W/"abc"')).toBe(true);
    expect(etagMatches('W/"abd"', 'W/"abc"')).toBe(false);
    expect(etagMatches(null, 'W/"abc"')).toBe(false);
  });
});

const order = (
  patch: Partial<BrowserExtractedOrder> = {},
): BrowserExtractedOrder => ({
  orderId: "SYN-1001",
  orderedAt: "2026-01-15",
  merchantName: "Synthetic shop",
  currency: "USD",
  total: 12.5,
  lines: [{ title: "Synthetic widget", quantity: 1, amount: 10, sku: null }],
  charges: [{ kind: "tax", label: "Tax", amount: 2.5 }],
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
          lines: [{ title: "x", quantity: 1, amount: null, sku: null }],
        }),
      ),
    ).toBe("unpriced_line");
    expect(
      conservationRefusal(
        order({
          total: 10.005,
          charges: [],
          lines: [{ title: "x", quantity: 1, amount: 10.005, sku: null }],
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

  const clean: AutoSettleFacts = {
    autoSettleEnabled: true,
    conservation: null,
    validatorRefusal: null,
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
      tender: "single_payment",
    });
    expect(conservationRefusal(unstated!)).toBe("missing_currency");
  });
});

describe("purchase stage", () => {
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
      completenessScore: 0.5,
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
          purchase_project: "not_applicable",
          purchase_category: "gap",
        },
      }),
    ).toMatchObject({ stage: "settled", completenessScore: 0.67 });
    expect(
      purchaseStateOf({
        itemized: true,
        latestExtraction: "needs_review",
        checks: {},
      }).stage,
    ).toBe("needs_review");
  });
});
