import {
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  type BrowserClipInput,
  type BrowserEvidenceDocument,
} from "@cubby/schemas/browser-companion";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import {
  canFirstVisitEnrich,
  decidePreReadOrderRoute,
} from "../policy/order-clip-route";
import { receiptFingerprint } from "../policy/receipt-fingerprint";
import type { AccountRow } from "../repo/grants";
import type { PurchaseState } from "../repo/purchase-state";
import {
  ClipRefusal,
  formatEvidenceDoc,
  handleClip,
  lineLinksFor,
  replayAliases,
  resolveEvidenceBindings,
  safeLineEvidence,
  titlesMatch,
  type ClipOrderMemory,
  type ClipPorts,
  type ClipPurchase,
  type ClipStoreVendor,
} from "./clip-handler";

// Every merchant, order, amount and shortcode here is synthetic.
const account: AccountRow = {
  vendorAccountId: "00000000-0000-4000-8000-000000000003",
  vendorAccountShortcode: "VACCT-AAAA",
  ledgerPartyId: "00000000-0000-4000-8000-000000000001",
  vendorId: "00000000-0000-4000-8000-000000000002",
  vendorShortcode: "VEN-AAAA",
  vendorName: "Synthetic shop",
  website: "https://shop.example.test",
  browserDomains: [],
  orderUrlTemplate: null,
  historyBookmark: null,
  memberName: "Synthetic member",
};

const extracted: BrowserExtractedOrder = {
  orderId: "SYN-1001",
  orderedAt: "2026-01-15",
  merchantName: "Synthetic shop",
  currency: "USD",
  total: 12.5,
  subtotal: 10,
  lines: [
    {
      title: "Synthetic widget",
      quantity: 1,
      unit: null,
      unitPrice: null,
      amount: 10,
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    },
  ],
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
};

const PURCHASE = parseShortcodeFor("purchase", "PUR-AAAA");

const store: ClipStoreVendor = {
  vendorId: parseEntityId("vendor", account.vendorId),
  vendorShortcode: account.vendorShortcode,
  vendorName: account.vendorName,
  domains: ["shop.example.test"],
  vendorIds: [parseEntityId("vendor", account.vendorId)],
};

const NO_MEMORY: ClipOrderMemory = {
  locatedOrderId: null,
  purchase: null,
  ambiguous: false,
  held: false,
  fingerprint: null,
};

const state = (patch: Partial<PurchaseState> = {}): PurchaseState => ({
  stage: "settled",
  completenessScore: 1,
  openGapCount: 0,
  openGaps: [],
  itemized: true,
  unlinkedItemCount: 0,
  missingCoverCount: 1,
  hasHeldEvidence: false,
  ...patch,
});

const booked = (patch: Partial<PurchaseState> = {}): ClipPurchase => ({
  id: "00000000-0000-4000-8000-0000000000cc",
  shortcode: PURCHASE,
  orderId: "SYN-1001",
  vendorId: account.vendorId,
  state: state(patch),
});

function ports(overrides: Partial<ClipPorts> = {}) {
  return {
    extractOrder: vi.fn(async () => extracted),
    extractProduct: vi.fn(async () => null),
    resolveStore: vi.fn(async () => ({
      kind: "resolved" as const,
      vendor: store,
    })),
    ensureAccount: vi.fn(async () => ({
      kind: "resolved" as const,
      account,
      vendor: store,
    })),
    ledgerCorroborates: vi.fn(async () => true),
    orderMemory: vi.fn(async (): Promise<ClipOrderMemory> => NO_MEMORY),
    findHold: vi.fn(async () => false),
    rememberOrder: vi.fn(async () => undefined),
    readPurchase: vi.fn(async (): Promise<ClipPurchase | null> => null),
    enrichOrder: vi.fn(async () => ({
      matchedLineCount: 1,
      ambiguousLineCount: 0,
      unmatchedLineCount: 0,
      enrichedProductsCount: 1,
      linkedProductsCount: 0,
      attachedCoversCount: 1,
      queuedEnrichmentCount: 1,
      attachedMedia: [parseShortcodeFor("image", "IMG-CCCC")],
    })),
    ingestOrder: vi.fn(async ({ gateReasons }: { gateReasons: string[] }) => {
      const held = gateReasons.length > 0;
      return {
        kind: "ingested" as const,
        purchaseId: held ? null : "00000000-0000-4000-8000-0000000000cc",
        purchaseShortcode: held ? null : PURCHASE,
        stage: held ? ("needs_review" as const) : ("settled" as const),
        reviewReasons: gateReasons,
      };
    }),
    findProduct: vi.fn(async () => null),
    createProduct: vi.fn(async () => ({ shortcode: "PRD-AAAA", name: "x" })),
    recordProductEvidence: vi.fn(async () => true),
    findRecipeByUrl: vi.fn(async () => ({ kind: "none" as const })),
    importRecipe: vi.fn(async () => ({ shortcode: "REC-AAAA", title: "x" })),
    attachStaged: vi.fn(async ({ uploadId }) => uploadId),
    ...overrides,
  } satisfies ClipPorts;
}

const input = (patch: Partial<BrowserClipInput> = {}): BrowserClipInput => ({
  destination: "order",
  pageUrl: "https://shop.example.test/orders/SYN-1001",
  title: "Order SYN-1001",
  compactText: "Order SYN-1001 Synthetic widget $10.00 Tax $2.50 Total $12.50",
  ...patch,
});

const APPROVED = DEFAULT_BROWSER_COMPANION_SETTINGS;

const run = (
  clip: BrowserClipInput,
  p: ClipPorts,
  settings = DEFAULT_BROWSER_COMPANION_SETTINGS,
) =>
  handleClip(
    {
      deniedDomains: [
        ...new Set(["bank.example.test", ...settings.deniedDomains]),
      ],
      ports: p,
    },
    clip,
  );

describe("order clips", () => {
  it("settles a conserved, single-tender order the ledger corroborates", async () => {
    const p = ports();
    const out = await run(input(), p);
    expect(out).toMatchObject({
      destination: "order",
      stage: "settled",
      entity: { kind: "purchase", shortcode: PURCHASE },
      reviewReasons: [],
    });
    expect(p.ingestOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        externalKey: "clip:shop.example.test:SYN-1001",
        gateReasons: [],
      }),
    );
  });

  it("never settles on a printed order id alone", async () => {
    const p = ports({ ledgerCorroborates: vi.fn(async () => false) });
    const out = await run(input(), p);
    expect(out).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: ["uncorroborated"],
    });
  });

  it.each([
    ["not_printed" as const, [], "ambiguous_tender"],
    ["split_or_stored_value" as const, [], "ambiguous_tender"],
    ["single_payment" as const, ["Gift card applied"], "ambiguous_tender"],
  ])(
    "holds tender %s with notes %j as %s",
    async (tender, tenderNotes, reason) => {
      const p = ports({
        extractOrder: vi.fn(async () => ({
          ...extracted,
          tender,
          tenderNotes,
        })),
      });
      const out = await run(input(), p);
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toContain(reason);
    },
  );

  it("holds a foreign-currency read and never assumes USD", async () => {
    const foreign = ports({
      extractOrder: vi.fn(async () => ({ ...extracted, currency: "EUR" })),
    });
    expect((await run(input(), foreign)).reviewReasons).toContain(
      "foreign_currency",
    );
    expect(foreign.ledgerCorroborates).not.toHaveBeenCalled();

    const unstated = ports({
      extractOrder: vi.fn(async () => ({ ...extracted, currency: null })),
    });
    expect(await run(input(), unstated)).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: ["missing_currency"],
    });
    expect(unstated.ingestOrder).not.toHaveBeenCalled();
  });

  it("returns a held preview for an order missing both its total and currency", async () => {
    const p = ports({
      extractOrder: vi.fn(async () => ({
        ...extracted,
        total: null,
        currency: null,
      })),
    });
    const out = await run(input(), p);
    expect(out).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: ["missing_total", "missing_currency"],
      preview: { total: null },
    });
    expect(p.ensureAccount).not.toHaveBeenCalled();
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("returns a held preview without ingesting an order with no lines", async () => {
    const p = ports({
      extractOrder: vi.fn(async () => ({ ...extracted, lines: [] })),
    });
    const out = await run(input(), p);
    expect(out).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: ["no_lines"],
      preview: { total: 12.5, lines: [] },
    });
    expect(p.ensureAccount).not.toHaveBeenCalled();
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("holds an unpriced line with its own reason", async () => {
    const p = ports({
      extractOrder: vi.fn(async () => ({
        ...extracted,
        lines: [{ ...extracted.lines[0]!, amount: null }],
      })),
    });
    const out = await run(input(), p);
    expect(out.reviewReasons).toContain("unpriced_line");
    expect(p.ingestOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        gateReasons: expect.arrayContaining(["unpriced_line"]),
      }),
    );
  });

  it("holds for review, writing no Purchase, when a gate fails", async () => {
    const p = ports({
      extractOrder: vi.fn(async () => ({ ...extracted, total: 13 })),
    });
    const out = await run(input(), p);
    expect(out.stage).toBe("needs_review");
    expect(out.entity).toBeNull();
    expect(out.reviewReasons).toContain("sum_mismatch");
    expect(p.ingestOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        gateReasons: expect.arrayContaining(["sum_mismatch"]),
      }),
    );
    expect(p.ledgerCorroborates).not.toHaveBeenCalled();
  });

  it("holds when the server re-reads auto-settle off under lock", async () => {
    const p = ports({
      ingestOrder: vi.fn(async () => ({
        kind: "ingested" as const,
        purchaseId: null,
        purchaseShortcode: null,
        stage: "needs_review" as const,
        reviewReasons: ["auto_settle_disabled"],
      })),
    });
    expect(await run(input(), p)).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: ["auto_settle_disabled"],
    });
  });

  it("refuses when the grant was revoked mid-clip", async () => {
    const p = ports({
      ingestOrder: vi.fn(async () => ({
        kind: "refused" as const,
        reason: "grant_revoked" as const,
      })),
    });
    await expect(run(input(), p)).rejects.toMatchObject({
      code: "grant_revoked",
    });
  });

  it("asks the ledger when the read has no printed id", async () => {
    const p = ports({
      extractOrder: vi.fn(async () => ({ ...extracted, orderId: null })),
      ledgerCorroborates: vi.fn(async () => true),
    });
    expect((await run(input(), p)).stage).toBe("settled");
    expect(p.ledgerCorroborates).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: null, total: 12.5 }),
    );
  });

  it("does not ingest when the vendor is unknown or ambiguous", async () => {
    const p = ports({
      resolveStore: vi.fn(async () => ({ kind: "ambiguous" as const })),
    });
    const out = await run(input(), p);
    expect(out).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["vendor_ambiguous"],
    });
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("uses JSON-LD alone when no visible text exists, and supplements payment when receipt text is present", async () => {
    const p = ports();
    const jsonLdOrder = {
      "@type": "Order",
      orderNumber: "SYN-1001",
      orderDate: "2026-01-15",
      totalPaymentDue: { price: "10.00", priceCurrency: "USD" },
      acceptedOffer: [
        { price: "10.00", itemOffered: { name: "Synthetic widget" } },
      ],
    };
    await run(
      input({
        destination: "auto",
        compactText: undefined,
        jsonLd: [jsonLdOrder],
      }),
      p,
    );
    expect(p.extractOrder).not.toHaveBeenCalled();
    expect(p.ingestOrder).toHaveBeenCalledOnce();

    // JSON-LD never carries printed payment amounts, so when visible receipt
    // text is present, the model supplements payment details while keeping
    // any JSON-LD conflict signals.
    const withText = ports();
    await run(
      input({
        destination: "auto",
        compactText: "Order #SYN-1001 Visa ending 0000 $12.50",
        jsonLd: [jsonLdOrder],
      }),
      withText,
    );
    expect(withText.extractOrder).toHaveBeenCalledOnce();
  });

  it("refuses a denied domain before reading anything", async () => {
    const p = ports();
    await expect(
      run(input({ pageUrl: "https://www.bank.example.test/statement" }), p),
    ).rejects.toBeInstanceOf(ClipRefusal);
    expect(p.extractOrder).not.toHaveBeenCalled();
  });
});

describe("generic order memory", () => {
  it("answers a passive revisit of an unchanged order with zero AI calls", async () => {
    const first = ports();
    await run(
      input({ trigger: "passive", orderId: "SYN-1001" }),
      first,
      APPROVED,
    );
    const remembered = vi.mocked(first.rememberOrder).mock.calls[0]![0];
    expect(remembered).toMatchObject({
      orderKey: "order:SYN-1001",
      orderId: "SYN-1001",
    });
    expect(remembered.fingerprint).toMatch(/^[a-f0-9]{64}$/u);

    const again = ports({
      orderMemory: vi.fn(async () => ({
        ...NO_MEMORY,
        purchase: booked({ missingCoverCount: 0 }),
        fingerprint: remembered.fingerprint,
      })),
    });
    const out = await run(
      input({ trigger: "passive", orderId: "SYN-1001" }),
      again,
      APPROVED,
    );
    expect(out).toMatchObject({
      deduped: true,
      stage: "settled",
      entity: { kind: "purchase", shortcode: PURCHASE },
    });
    expect(again.extractOrder).not.toHaveBeenCalled();
    expect(again.ingestOrder).not.toHaveBeenCalled();
  });

  it("reads again when the receipt changed since the last visit", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({
        ...NO_MEMORY,
        purchase: booked(),
        fingerprint: "0".repeat(64),
      })),
    });
    const out = await run(
      input({ trigger: "passive", orderId: "SYN-1001" }),
      p,
      APPROVED,
    );
    expect(out.deduped).toBe(false);
    expect(p.extractOrder).toHaveBeenCalledOnce();
  });

  it("holds a passive order at an unknown store without reading it", async () => {
    const p = ports({
      resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
    });
    const out = await run(input({ trigger: "passive" }), p, APPROVED);
    expect(out).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["vendor_unknown"],
    });
    expect(p.extractOrder).not.toHaveBeenCalled();
    expect(p.orderMemory).not.toHaveBeenCalled();
  });

  it("matches an opaque locator page to its printed order number", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({
        ...NO_MEMORY,
        locatedOrderId: "#501234",
      })),
      extractOrder: vi.fn(async () => ({ ...extracted, orderId: "#501234" })),
    });
    await run(
      input({
        pageUrl: "https://shop.example.test/account/orders/5550001234567",
        orderLocatorUrl:
          "https://shop.example.test/account/orders/5550001234567",
        targetPurchaseId: PURCHASE,
      }),
      {
        ...p,
        readPurchase: vi.fn(async () => ({
          ...booked({ itemized: false }),
          orderId: "501234",
        })),
      },
    );
    expect(p.orderMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        urls: expect.arrayContaining([
          "https://shop.example.test/account/orders/5550001234567",
        ]),
      }),
    );
    expect(p.rememberOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orderKey: "order:501234",
        detailUrl: "https://shop.example.test/account/orders/5550001234567",
      }),
    );
  });
});

describe("enrich clips", () => {
  const lineEvidence = [
    {
      title: "Synthetic widget",
      amount: 10,
      productUrl: "https://shop.example.test/products/synthetic-widget",
      stagedMediaKey: parseShortcodeFor("image", "IMG-BBBB"),
    },
  ];

  it("links lines and covers on an itemized order without any money write", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
    });
    const out = await run(
      input({ intent: "enrich", orderId: "SYN-1001", lineEvidence }),
      p,
    );
    expect(out).toMatchObject({
      intent: "enrich",
      stage: "updated",
      entity: { kind: "purchase", shortcode: PURCHASE },
      enrichment: { matchedLineCount: 1, attachedCoversCount: 1 },
    });
    expect(p.enrichOrder).toHaveBeenCalledOnce();
    expect(p.extractOrder).not.toHaveBeenCalled();
    expect(p.ingestOrder).not.toHaveBeenCalled();
    expect(p.ledgerCorroborates).not.toHaveBeenCalled();
    expect(p.ensureAccount).not.toHaveBeenCalled();
  });

  it("enriches instead of re-reading when a saved, unchanged order has gaps", async () => {
    const clip = input({ orderId: "SYN-1001", lineEvidence });
    const p = ports({
      orderMemory: vi.fn(async () => ({
        ...NO_MEMORY,
        purchase: booked(),
        fingerprint: await receiptFingerprint(clip, "SYN-1001"),
      })),
    });
    const out = await run(clip, p);
    expect(out.enrichment).not.toBeNull();
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("never swallows a changed receipt (a new refund) as an enrichment", async () => {
    const before = input({ orderId: "SYN-1001", lineEvidence });
    const recorded = await receiptFingerprint(before, "SYN-1001");
    const refunded = input({
      orderId: "SYN-1001",
      lineEvidence,
      compactText: `${before.compactText} Refund issued $10.00`,
    });
    for (const trigger of ["manual", "passive"] as const) {
      const p = ports({
        orderMemory: vi.fn(async () => ({
          ...NO_MEMORY,
          purchase: booked(),
          fingerprint: recorded,
        })),
        extractOrder: vi.fn(async () => ({
          ...extracted,
          refunds: [
            {
              label: "Refund",
              amount: 10,
              toStoredValue: false,
              reference: null,
              creditedAt: null,
            },
          ],
        })),
      });
      const out = await run({ ...refunded, trigger }, p, APPROVED);
      expect(p.enrichOrder).not.toHaveBeenCalled();
      expect(p.extractOrder).toHaveBeenCalledOnce();
      expect(p.ingestOrder).toHaveBeenCalledOnce();
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toContain("refund_present");
    }
  });

  it("reads and ingests a save when no fingerprint was recorded to compare", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
    });
    await run(input({ orderId: "SYN-1001", lineEvidence }), p);
    expect(p.ingestOrder).toHaveBeenCalledOnce();
  });

  it("refuses to enrich an order Cubby has not itemized", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({
        ...NO_MEMORY,
        purchase: booked({ itemized: false }),
      })),
    });
    await expect(
      run(input({ intent: "enrich", orderId: "SYN-1001", lineEvidence }), p),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(p.enrichOrder).not.toHaveBeenCalled();
  });
});

describe("line links", () => {
  it("matches titles as printed, refusing short prefixes", () => {
    expect(
      titlesMatch("Synthetic Widget, 2-pack", "synthetic widget 2 pack"),
    ).toBe(true);
    expect(
      titlesMatch(
        "Synthetic organic oats",
        "Synthetic organic oats, 32 oz bag",
      ),
    ).toBe(true);
    expect(titlesMatch("Oats", "Oats with raisins")).toBe(false);
  });

  it("links one row to one line and keeps product links on the store", () => {
    const order: BrowserExtractedOrder = {
      ...extracted,
      lines: [
        { ...extracted.lines[0]!, title: "Synthetic widget", amount: 10 },
        { ...extracted.lines[0]!, title: "Synthetic gadget", amount: 4 },
        { ...extracted.lines[0]!, title: "Synthetic gadget", amount: 4 },
      ],
    };
    const links = lineLinksFor(
      order,
      [
        {
          title: "Synthetic widget",
          amount: 10,
          productUrl: "https://shop.example.test/p/widget?utm_source=mail",
          imageUrl: "https://cdn.example.test/widget.jpg",
        },
        {
          title: "Synthetic gadget",
          productUrl: "https://elsewhere.example.test/p/gadget",
        },
      ],
      "shop.example.test",
    );
    expect(links.get(0)).toEqual({
      imageUrl: "https://cdn.example.test/widget.jpg",
    });
    expect(links.has(1)).toBe(false);
    expect(links.has(2)).toBe(false);
  });
});

describe("review blockers", () => {
  it("holds a page whose displayed order number differs from the read", async () => {
    const p = ports();
    const out = await run(input({ orderId: "SYN-9999" }), p);
    expect(out).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["identity_mismatch"],
    });
    expect(p.ledgerCorroborates).not.toHaveBeenCalled();
    expect(p.ingestOrder).not.toHaveBeenCalled();
    expect(p.rememberOrder).not.toHaveBeenCalled();
  });

  it("holds a page whose printed number and Order markup disagree", async () => {
    const p = ports();
    const out = await run(
      input({
        orderId: "SYN-1001",
        jsonLd: [{ "@type": "Order", orderNumber: "SYN-2002" }],
      }),
      p,
    );
    expect(out.reviewReasons).toEqual(["identity_mismatch"]);
    expect(p.orderMemory).not.toHaveBeenCalled();
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("never reads or ingests an order with an unreleased hold", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, held: true })),
    });
    const out = await run(input({ orderId: "#syn-1001" }), p);
    expect(out.reviewReasons).toEqual(["existing_browser_hold"]);
    expect(p.extractOrder).not.toHaveBeenCalled();
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("never trusts cancelled Order markup as a clean Tier 1 read", async () => {
    const cancelled = {
      "@type": "Order",
      orderNumber: "SYN-1001",
      orderDate: "2026-01-15",
      orderStatus: "https://schema.org/OrderCancelled",
      paymentMethod: "https://schema.org/CreditCard",
      totalPaymentDue: { price: "10.00", priceCurrency: "USD" },
      acceptedOffer: [
        { price: "10.00", itemOffered: { name: "Synthetic widget" } },
      ],
    };
    // No model read available: the markup's own read is held.
    const p = ports({ extractOrder: vi.fn(async () => null) });
    const out = await run(input({ jsonLd: [cancelled] }), p);
    expect(p.extractOrder).toHaveBeenCalledOnce();
    expect(out.stage).toBe("needs_review");
    expect(out.reviewReasons).toEqual(
      expect.arrayContaining(["order_status_ordercancelled"]),
    );
  });

  it("sends clean markup to the model when the page prints a refund", async () => {
    const p = ports();
    await run(
      input({
        compactText: "Order SYN-1001 Total $10.00 Refunded $10.00",
        jsonLd: [
          {
            "@type": "Order",
            orderNumber: "SYN-1001",
            orderDate: "2026-01-15",
            totalPaymentDue: { price: "10.00", priceCurrency: "USD" },
            acceptedOffer: [
              { price: "10.00", itemOffered: { name: "Synthetic widget" } },
            ],
          },
        ],
      }),
      p,
    );
    expect(p.extractOrder).toHaveBeenCalledOnce();
  });

  it("refuses passive clips on member-denied domains", async () => {
    const p = ports();
    await expect(
      run(
        input({
          trigger: "passive",
          pageUrl: "https://bank.example.test/orders/SYN-1001",
        }),
        p,
      ),
    ).rejects.toMatchObject({ code: "domain_denied" });
    expect(p.extractOrder).not.toHaveBeenCalled();
  });

  it("keeps public CDN image links, drops off-store product links and denied hosts", () => {
    const links = lineLinksFor(
      extracted,
      [
        {
          title: "Synthetic widget",
          amount: 10,
          productUrl: "https://other.store.test/p/widget",
          imageUrl: "https://cdn.other.test/widget.jpg",
        },
      ],
      "shop.example.test",
      { vendorDomains: ["shop.example.test"], deniedDomains: [] },
    );
    expect(links.get(0)).toEqual({
      imageUrl: "https://cdn.other.test/widget.jpg",
    });
    const denied = lineLinksFor(
      extracted,
      [
        {
          title: "Synthetic widget",
          amount: 10,
          imageUrl: "https://images.shopcdn.test/widget.jpg",
        },
      ],
      "shop.example.test",
      { vendorDomains: ["shopcdn.test"], deniedDomains: ["shopcdn.test"] },
    );
    expect(denied.size).toBe(0);
  });
});

describe("round 2 containment", () => {
  const STAGED = parseShortcodeFor("image", "IMG-DDDD");
  const lineEvidence = [
    {
      title: "Synthetic widget",
      amount: 10,
      productUrl: "https://shop.example.test/products/synthetic-widget",
      imageUrl: "https://shop.example.test/img/widget.jpg",
      stagedMediaKey: STAGED,
    },
  ];

  describe("durable sibling-wide holds", () => {
    it("names one receipt by the same aliases from any spelling of its URLs", async () => {
      const held = await replayAliases(
        [
          "https://shop.example.test/orders/view?id=55500/",
          "https://www.shop.example.test/orders/canonical/",
        ],
        [null],
      );
      const later = await replayAliases(
        ["https://shop.example.test/orders/canonical"],
        ["#syn-1001"],
      );
      expect(held.filter((alias) => later.includes(alias))).toHaveLength(1);
      expect(later).toContain("order:SYN-1001");
    });

    it("checks a hold by alias before enrichment and never enriches a held order", async () => {
      const findHold = vi.fn(async () => true);
      const p = ports({
        findHold,
        orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
      });
      const out = await run(
        input({
          intent: "enrich",
          orderId: "SYN-1001",
          canonicalUrl: "https://shop.example.test/orders/canonical",
          orderLocatorUrl: "https://shop.example.test/orders/5550001",
          lineEvidence,
        }),
        p,
      );
      expect(out).toMatchObject({
        stage: "needs_review",
        reviewReasons: ["existing_browser_hold"],
      });
      const aliases = await replayAliases(
        [
          "https://shop.example.test/orders/canonical",
          "https://shop.example.test/orders/5550001",
        ],
        ["SYN-1001"],
      );
      expect(findHold).toHaveBeenCalledWith({
        vendorIds: store.vendorIds,
        orderId: "SYN-1001",
        aliases: expect.arrayContaining(aliases),
      });
      expect(p.enrichOrder).not.toHaveBeenCalled();
      expect(p.extractOrder).not.toHaveBeenCalled();
      expect(p.ingestOrder).not.toHaveBeenCalled();
    });

    it("persists every page, canonical, locator and order alias on ingest", async () => {
      const p = ports();
      await run(
        input({
          canonicalUrl: "https://shop.example.test/orders/canonical",
          orderLocatorUrl: "https://shop.example.test/orders/5550001",
        }),
        p,
      );
      const expected = await replayAliases(
        [
          "https://shop.example.test/orders/SYN-1001",
          "https://shop.example.test/orders/canonical",
          "https://shop.example.test/orders/5550001",
        ],
        ["SYN-1001"],
      );
      expect(p.ingestOrder).toHaveBeenCalledWith(
        expect.objectContaining({ replayAliases: expected }),
      );
    });
  });

  describe("order identity across every Order node", () => {
    it("holds markup naming two orders, even in @graph with no displayed number", async () => {
      const p = ports();
      const out = await run(
        input({
          jsonLd: [
            {
              "@graph": [
                { "@type": "Order", orderNumber: "SYN-1001" },
                { "@type": "Order", orderNumber: ["SYN-3003"] },
              ],
            },
          ],
        }),
        p,
      );
      expect(out.reviewReasons).toEqual([
        "identity_mismatch",
        "order_identity_conflict",
      ]);
      expect(p.ingestOrder).not.toHaveBeenCalled();
      expect(p.extractOrder).not.toHaveBeenCalled();
    });

    it("holds when a second Order node disagrees with the order read", async () => {
      const p = ports();
      const out = await run(
        input({
          jsonLd: [
            { "@type": "Order", orderNumber: "SYN-1001" },
            { "@type": "Order", confirmationNumber: "SYN-4004" },
          ],
        }),
        p,
      );
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toContain("identity_mismatch");
      expect(p.ingestOrder).not.toHaveBeenCalled();
    });
  });

  describe("deterministic conflicts survive every extraction path", () => {
    it.each([
      ["array orderStatus", ["OrderCancelled"]],
      ["schema.org URL", "https://schema.org/OrderReturned"],
      ["nested value", { value: "OrderProblem" }],
    ])(
      "holds a %s even when the model reads a clean order",
      async (_label, orderStatus) => {
        const p = ports();
        const out = await run(
          input({
            jsonLd: [
              { "@type": "Order", orderNumber: "SYN-1001", orderStatus },
            ],
          }),
          p,
        );
        expect(p.extractOrder).toHaveBeenCalledOnce();
        expect(out.stage).toBe("needs_review");
        expect(
          out.reviewReasons.some((reason) =>
            reason.startsWith("order_status_"),
          ),
        ).toBe(true);
      },
    );

    it("holds an array-valued cancelled status with the model unavailable", async () => {
      const p = ports({ extractOrder: vi.fn(async () => null) });
      const out = await run(
        input({
          jsonLd: [
            {
              "@type": "Order",
              orderNumber: "SYN-1001",
              orderDate: "2026-01-15",
              orderStatus: ["OrderCancelled"],
              totalPaymentDue: { price: "10.00", priceCurrency: "USD" },
              acceptedOffer: [
                { price: "10.00", itemOffered: { name: "Synthetic widget" } },
              ],
            },
          ],
        }),
        p,
      );
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toContain("order_status_ordercancelled");
    });

    it.each([
      "Cancellation requested",
      "Refunds issued",
      "Payment voided",
      "Split payment",
      "Store credit applied",
    ])("never lets a clean model read clear the cue %j", async (cue) => {
      const p = ports();
      const out = await run(
        input({ compactText: `${input().compactText} ${cue}` }),
        p,
      );
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toContain("page_conflict_cue");
    });
  });

  describe("fingerprint and order before enrichment", () => {
    it("changes the fingerprint when only a cancellation cue appears", async () => {
      const before = input({ orderId: "SYN-1001", lineEvidence });
      const after = input({
        orderId: "SYN-1001",
        lineEvidence,
        compactText: `${before.compactText} Cancellation`,
      });
      expect(await receiptFingerprint(after, "SYN-1001")).not.toBe(
        await receiptFingerprint(before, "SYN-1001"),
      );
      const status = (orderStatus: string) =>
        receiptFingerprint(
          input({
            jsonLd: [
              { "@type": "Order", orderNumber: "SYN-1001", orderStatus },
            ],
          }),
          "SYN-1001",
        );
      expect(await status("OrderCancelled")).not.toBe(
        await status("OrderDelivered"),
      );
    });

    it("never routes a page with a conflict cue to enrichment, even unchanged", async () => {
      const clip = input({
        orderId: "SYN-1001",
        lineEvidence,
        compactText: `${input().compactText} Refunds`,
      });
      const p = ports({
        orderMemory: vi.fn(async () => ({
          ...NO_MEMORY,
          purchase: booked(),
          fingerprint: await receiptFingerprint(clip, "SYN-1001"),
        })),
      });
      const out = await run({ ...clip, intent: "enrich" }, p);
      expect(p.enrichOrder).not.toHaveBeenCalled();
      expect(p.ingestOrder).toHaveBeenCalledOnce();
      expect(out.stage).toBe("needs_review");
    });
  });

  describe("enrichment image hosts", () => {
    it("keeps public CDN thumbnails, drops off-store product links, private hosts and denied image hosts", () => {
      const safe = safeLineEvidence(
        [
          {
            title: "Synthetic widget",
            productUrl: "https://elsewhere-shop.test/p/widget",
            imageUrl: "https://cdn.commerce.example.test/widget.jpg",
            stagedMediaKey: STAGED,
            sku: "SKU-1",
          },
          {
            title: "Synthetic gadget",
            productUrl: "https://shop.example.test/p/gadget",
            imageUrl: "https://cdn.vendor.example.test/gadget.jpg",
            stagedMediaKey: STAGED,
          },
          {
            title: "Synthetic denied",
            imageUrl: "https://bank.example.test/thing.jpg",
            stagedMediaKey: STAGED,
          },
          {
            title: "Synthetic loopback",
            imageUrl: "https://127.0.0.1/thing.jpg",
            stagedMediaKey: STAGED,
          },
          {
            title: "Synthetic local",
            imageUrl: "https://images.local/thing.jpg",
            stagedMediaKey: STAGED,
          },
          {
            title: "Synthetic internal",
            imageUrl: "https://images.internal/thing.jpg",
            stagedMediaKey: STAGED,
          },
          {
            title: "Synthetic sublocalhost",
            imageUrl: "https://static.localhost/thing.jpg",
            stagedMediaKey: STAGED,
          },
        ],
        "shop.example.test",
        {
          vendorDomains: ["vendor.example.test"],
          deniedDomains: ["bank.example.test"],
        },
      );
      expect(safe).toEqual([
        {
          title: "Synthetic widget",
          sku: "SKU-1",
          imageUrl: "https://cdn.commerce.example.test/widget.jpg",
          stagedMediaKey: STAGED,
        },
        {
          title: "Synthetic gadget",
          productUrl: "https://shop.example.test/p/gadget",
          imageUrl: "https://cdn.vendor.example.test/gadget.jpg",
          stagedMediaKey: STAGED,
        },
        { title: "Synthetic denied" },
        { title: "Synthetic loopback" },
        { title: "Synthetic local" },
        { title: "Synthetic internal" },
        { title: "Synthetic sublocalhost" },
      ]);
    });

    it("enables product linking only when trigger is explicitly manual", async () => {
      const p = ports({
        orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
      });
      await run(
        input({
          intent: "enrich",
          orderId: "SYN-1001",
          lineEvidence: [
            {
              title: "Synthetic widget",
              imageUrl: "https://bank.example.test/pixel.jpg",
              stagedMediaKey: STAGED,
            },
          ],
        }),
        p,
        {
          ...APPROVED,
          deniedDomains: ["bank.example.test"],
        },
      );
      expect(p.enrichOrder).toHaveBeenLastCalledWith(
        expect.objectContaining({
          lines: [{ title: "Synthetic widget" }],
          linkUnlinkedProducts: false,
        }),
      );
      await run(
        input({
          intent: "enrich",
          trigger: "manual",
          orderId: "SYN-1001",
          lineEvidence: [{ title: "Synthetic widget" }],
        }),
        p,
        APPROVED,
      );
      expect(p.enrichOrder).toHaveBeenLastCalledWith(
        expect.objectContaining({
          linkUnlinkedProducts: true,
        }),
      );
    });
  });

  describe("product matching scope", () => {
    it("matches store-issued ids only at the exact store Vendor", async () => {
      const sibling = parseEntityId(
        "vendor",
        "00000000-0000-4000-8000-0000000000f1",
      );
      const findProduct = vi.fn(async () => null);
      const p = ports({
        findProduct,
        resolveStore: vi.fn(async () => ({
          kind: "resolved" as const,
          vendor: { ...store, vendorIds: [store.vendorId, sibling] },
        })),
      });
      await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/products/widget",
          jsonLd: [{ "@type": "Product", name: "Synthetic widget", sku: "S1" }],
        }),
        p,
      );
      expect(findProduct).toHaveBeenCalledWith(
        expect.objectContaining({
          vendorIds: [store.vendorId, sibling],
          exactVendorIds: [store.vendorId],
        }),
      );
    });
  });

  describe("structured evidence binding & first-visit enrichment", () => {
    const IMG1 = parseShortcodeFor("image", "IMG-AAAA");
    const IMG2 = parseShortcodeFor("image", "IMG-AAAB");
    const doc: BrowserEvidenceDocument = {
      blocks: [
        {
          id: "b1",
          text: "Synthetic widget — Red · $10.00",
          groupId: "g1",
          linkIds: ["L1"],
          imageIds: ["I1"],
        },
        {
          id: "b2",
          text: "Synthetic widget — Blue · $10.00",
          groupId: "g2",
          linkIds: ["L2"],
          imageIds: ["I2"],
          collapsed: true,
        },
      ],
      links: [
        {
          id: "L1",
          href: "https://shop.example.test/products/widget?variant=red",
          text: "Synthetic widget",
          groupId: "g1",
        },
        {
          id: "L2",
          href: "https://shop.example.test/products/widget?variant=blue",
          text: "Synthetic widget",
          groupId: "g2",
        },
        {
          id: "L3",
          href: "https://other.invalid/products/hijack",
          text: "Off-store link",
          groupId: "g1",
        },
      ],
      images: [
        {
          id: "I1",
          url: "https://cdn.example.test/red.jpg",
          alt: "Red widget",
          groupId: "g1",
          stagedMediaKey: IMG1,
        },
        {
          id: "I2",
          url: "https://cdn.example.test/blue.jpg",
          alt: "Blue widget",
          groupId: "g2",
          stagedMediaKey: IMG2,
        },
      ],
    };

    it("binds identical-title items in distinct groups deterministically and rejects cross-group or invented IDs", () => {
      expect(formatEvidenceDoc(doc)).toContain(
        "[b2 g=g2 collapsed] [L2] [I2] Synthetic widget — Blue · $10.00",
      );
      const order: BrowserExtractedOrder = {
        ...extracted,
        lines: [
          {
            ...extracted.lines[0]!,
            title: "Synthetic widget",
            amount: 10,
            sourceBlockIds: ["b1"],
            productLinkId: "L1",
            imageId: "I1",
          },
          {
            ...extracted.lines[0]!,
            title: "Synthetic widget",
            amount: 10,
            sourceBlockIds: ["b2"],
            productLinkId: "L2",
            imageId: "I2",
          },
          {
            ...extracted.lines[0]!,
            title: "Cross-group hijack",
            amount: 10,
            sourceBlockIds: ["b1"],
            productLinkId: "L2",
            imageId: "I2",
          },
          {
            ...extracted.lines[0]!,
            title: "Off-store link rejected",
            amount: 10,
            sourceBlockIds: ["b1"],
            productLinkId: "L3",
            imageId: "I99",
          },
          {
            ...extracted.lines[0]!,
            title: "Ungrounded citation rejected",
            amount: 10,
            sourceBlockIds: [],
            productLinkId: "L1",
            imageId: "I1",
          },
          {
            ...extracted.lines[0]!,
            title: "Duplicate staged key claimed once",
            amount: 10,
            sourceBlockIds: ["b1"],
            productLinkId: "L1",
            imageId: "I1",
          },
          {
            ...extracted.lines[0]!,
            title: "Multi-group citation rejected",
            amount: 10,
            sourceBlockIds: ["b1", "b2"],
            productLinkId: "L1",
            imageId: "I2",
          },
        ],
      };

      const { lineLinks, boundLines } = resolveEvidenceBindings(
        order,
        doc,
        "shop.example.test",
      );
      expect(lineLinks.get(0)).toEqual({
        productUrl: "https://shop.example.test/products/widget?variant=red",
        imageUrl: "https://cdn.example.test/red.jpg",
      });
      expect(lineLinks.get(1)).toEqual({
        productUrl: "https://shop.example.test/products/widget?variant=blue",
        imageUrl: "https://cdn.example.test/blue.jpg",
      });
      expect(lineLinks.has(2)).toBe(false);
      expect(lineLinks.has(3)).toBe(false);
      expect(lineLinks.has(4)).toBe(false);
      expect(lineLinks.has(6)).toBe(false);
      expect(boundLines.map((row) => row.stagedMediaKey)).toEqual([
        IMG1,
        IMG2,
        undefined,
      ]);
    });

    it("enriches a financially equivalent itemized Purchase on first passive visit and records its fingerprint", async () => {
      const p = ports({
        orderMemory: vi.fn(async () => ({
          ...NO_MEMORY,
          purchase: { ...booked({ missingCoverCount: 1 }), totalMinor: 1250n },
        })),
        extractOrder: vi.fn(async () => ({
          ...extracted,
          lines: [
            {
              ...extracted.lines[0]!,
              sourceBlockIds: ["b1"],
              productLinkId: "L1",
              imageId: "I1",
            },
          ],
        })),
      });
      const out = await run(
        input({
          trigger: "passive",
          orderId: "SYN-1001",
          compactText: "Order #SYN-1001 Total $12.50",
          evidenceDoc: doc,
        }),
        p,
        APPROVED,
      );
      expect(out.stage).toBe("updated");
      expect(p.ingestOrder).not.toHaveBeenCalled();
      expect(p.enrichOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          linkUnlinkedProducts: false,
          lines: [
            expect.objectContaining({
              title: "Synthetic widget",
              productUrl:
                "https://shop.example.test/products/widget?variant=red",
              imageUrl: "https://cdn.example.test/red.jpg",
              stagedMediaKey: IMG1,
            }),
          ],
        }),
      );
      expect(p.rememberOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orderId: "SYN-1001",
          fingerprint: expect.any(String),
        }),
      );
    });

    it("falls back to full ingestion when the booked total differs on first passive visit", async () => {
      const p = ports({
        orderMemory: vi.fn(async () => ({
          ...NO_MEMORY,
          purchase: { ...booked({ missingCoverCount: 1 }), totalMinor: 9999n },
        })),
        extractOrder: vi.fn(async () => ({
          ...extracted,
          lines: [
            {
              ...extracted.lines[0]!,
              sourceBlockIds: ["b1"],
              productLinkId: "L1",
              imageId: "I1",
            },
          ],
        })),
      });
      await run(
        input({
          trigger: "passive",
          orderId: "SYN-1001",
          compactText: "Order #SYN-1001 Total $12.50",
          evidenceDoc: doc,
        }),
        p,
        APPROVED,
      );
      expect(p.ingestOrder).toHaveBeenCalledOnce();
    });

    it("pure routing helper enforces hold priority and first-visit equivalence checks", () => {
      const state: PurchaseState = {
        stage: "settled",
        itemized: true,
        unlinkedItemCount: 0,
        missingCoverCount: 1,
        hasHeldEvidence: false,
        completenessScore: 0.8,
        openGapCount: 0,
        openGaps: [],
      };
      expect(
        decidePreReadOrderRoute({
          intent: "enrich",
          trigger: "manual",
          held: true,
          cues: [],
          fingerprint: "fp1",
          recordedFingerprint: "fp1",
          hasExistingPurchase: true,
          existingState: state,
          hasLineLinks: true,
          vendorResolved: true,
          storeKind: "resolved",
        }),
      ).toEqual({
        kind: "hold",
        reasons: ["existing_browser_hold"],
        useTier1Preview: false,
      });
      expect(
        canFirstVisitEnrich({
          trigger: "passive",
          intent: "save",
          recordedFingerprint: null,
          existing: { state, totalMinor: 1250n },
          extracted,
          cues: [],
          conservation: null,
          hasEnrichmentData: true,
        }),
      ).toBe(true);
      expect(
        canFirstVisitEnrich({
          trigger: "passive",
          intent: "save",
          recordedFingerprint: null,
          existing: { state, totalMinor: 1250n },
          extracted: {
            ...extracted,
            tender: "single_payment",
            payments: [
              {
                tender: "card",
                label: "Card 1",
                amount: 6,
                cardLastFour: "1111",
              },
              {
                tender: "card",
                label: "Card 2",
                amount: 6.5,
                cardLastFour: "2222",
              },
            ],
          },
          cues: [],
          conservation: null,
          hasEnrichmentData: true,
        }),
      ).toBe(false);
    });

    it("holds when high-confidence JSON-LD financial facts disagree with the payment-supplement model read", async () => {
      const p = ports({
        ledgerCorroborates: vi.fn(async () => true),
        extractOrder: vi.fn(async () => ({
          ...extracted,
          currency: "USD",
          total: 10,
          lines: [{ ...extracted.lines[0]!, amount: 10 }],
          charges: [],
          payments: [
            {
              tender: "card" as const,
              label: "Visa ending 0000",
              amount: 10,
              cardLastFour: "0000",
            },
          ],
        })),
      });
      const out = await run(
        input({
          orderId: "SYN-1001",
          compactText: "Order #SYN-1001 paid Visa ending 0000 $10.00",
          jsonLd: [
            {
              "@type": "Order",
              orderNumber: "SYN-1001",
              orderDate: "2026-01-15",
              price: 15,
              priceCurrency: "CAD",
              acceptedOffer: [
                {
                  "@type": "Offer",
                  itemOffered: { "@type": "Product", name: "Synthetic widget" },
                  price: 15,
                  orderQuantity: 1,
                },
              ],
            },
          ],
        }),
        p,
        APPROVED,
      );
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toContain("extraction_warnings");
    });

    it("merges verified fallback lineEvidence for uncited lines when evidenceDoc bindings are partial", async () => {
      const p = ports({
        orderMemory: vi.fn(async () => ({
          ...NO_MEMORY,
          purchase: { ...booked({ missingCoverCount: 2 }), totalMinor: 2000n },
        })),
        extractOrder: vi.fn(async () => ({
          ...extracted,
          total: 20,
          subtotal: 20,
          charges: [],
          payments: [
            {
              tender: "card" as const,
              label: "Visa ending 0000",
              amount: 20,
              cardLastFour: "0000",
            },
          ],
          lines: [
            {
              ...extracted.lines[0]!,
              title: "Synthetic widget",
              amount: 10,
              sourceBlockIds: ["b1"],
              productLinkId: "L1",
              imageId: "I1",
            },
            {
              ...extracted.lines[0]!,
              title: "Synthetic gadget",
              amount: 10,
              sourceBlockIds: [],
              productLinkId: null,
              imageId: null,
            },
          ],
        })),
      });
      const out = await run(
        input({
          trigger: "passive",
          orderId: "SYN-1001",
          compactText: "Order #SYN-1001 Total $20.00",
          evidenceDoc: doc,
          lineEvidence: [
            {
              title: "Synthetic widget",
              amount: 10,
              productUrl:
                "https://shop.example.test/products/widget?variant=red",
              imageUrl: "https://cdn.example.test/red.jpg",
              stagedMediaKey: IMG1,
            },
            {
              title: "Synthetic gadget",
              amount: 10,
              productUrl: "https://shop.example.test/products/gadget",
              imageUrl: "https://cdn.example.test/gadget.jpg",
              stagedMediaKey: IMG2,
            },
          ],
        }),
        p,
        APPROVED,
      );
      expect(out.stage).toBe("updated");
      expect(p.enrichOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          lines: [
            expect.objectContaining({
              title: "Synthetic widget",
              stagedMediaKey: IMG1,
            }),
            expect.objectContaining({
              title: "Synthetic gadget",
              productUrl: "https://shop.example.test/products/gadget",
              stagedMediaKey: IMG2,
            }),
          ],
        }),
      );
    });
  });

  describe("recipe clips", () => {
    const STAGED = parseShortcodeFor("image", "IMG-AAAA");

    it("attaches browser-staged photos to imported recipes and falls back to compactText when recipeHtml is absent", async () => {
      const p = ports();
      const out = await run(
        input({
          destination: "recipe",
          pageUrl: "https://recipes.example.test/chili-oil",
          title: "Synthetic Chili Oil",
          compactText: "Ingredients: 1 cup oil, 2 tbsp chili flakes.",
          stagedMediaKeys: [STAGED],
        }),
        p,
      );
      expect(out.stage).toBe("created");
      expect(out.attachedMedia).toEqual([STAGED]);
      expect(p.importRecipe).toHaveBeenCalledWith({
        text: "Ingredients: 1 cup oil, 2 tbsp chili flakes.",
        url: "https://recipes.example.test/chili-oil",
        hasStagedImages: true,
      });
      expect(p.attachStaged).toHaveBeenCalledWith({
        entityKind: "recipe",
        entityId: "REC-AAAA",
        uploadId: STAGED,
        sourcePageUrl: "https://recipes.example.test/chili-oil",
      });
    });

    it("deduplicates an existing recipe by URL without importing a duplicate, fills a missing cover, and refuses ambiguous URL matches", async () => {
      const p = ports({
        findRecipeByUrl: vi.fn(async () => ({
          kind: "matched" as const,
          recipe: {
            shortcode: "RCP-EXST",
            title: "Synthetic Existing Cookies",
            hasCover: false,
          },
        })),
      });
      const out = await run(
        input({
          destination: "recipe",
          pageUrl: "https://recipes.example.test/cookies",
          title: "Synthetic Existing Cookies",
          compactText: "Ingredients: flour, butter.",
          stagedMediaKeys: [STAGED],
        }),
        p,
      );
      expect(out.stage).toBe("updated");
      expect(out.deduped).toBe(false);
      expect(out.entity).toEqual({
        kind: "recipe",
        shortcode: "RCP-EXST",
        title: "Synthetic Existing Cookies",
      });
      expect(out.attachedMedia).toEqual([STAGED]);
      expect(p.importRecipe).not.toHaveBeenCalled();

      const pCovered = ports({
        findRecipeByUrl: vi.fn(async () => ({
          kind: "matched" as const,
          recipe: {
            shortcode: "RCP-EXST",
            title: "Synthetic Existing Cookies",
            hasCover: true,
          },
        })),
      });
      const outCovered = await run(
        input({
          destination: "recipe",
          pageUrl: "https://recipes.example.test/cookies",
          title: "Synthetic Existing Cookies",
          compactText: "Ingredients: flour, butter.",
          stagedMediaKeys: [STAGED],
        }),
        pCovered,
      );
      expect(outCovered.stage).toBe("updated");
      expect(outCovered.deduped).toBe(true);
      expect(outCovered.attachedMedia).toEqual([]);
      expect(pCovered.attachStaged).not.toHaveBeenCalled();
      expect(pCovered.importRecipe).not.toHaveBeenCalled();

      const pAmbiguous = ports({
        findRecipeByUrl: vi.fn(async () => ({
          kind: "ambiguous" as const,
          count: 2,
        })),
      });
      await expect(
        run(
          input({
            destination: "recipe",
            pageUrl: "https://recipes.example.test/cookies",
            title: "Synthetic Existing Cookies",
            compactText: "Ingredients: flour, butter.",
            stagedMediaKeys: [STAGED],
          }),
          pAmbiguous,
        ),
      ).rejects.toThrow(/More than one recipe/);
      expect(pAmbiguous.attachStaged).not.toHaveBeenCalled();
      expect(pAmbiguous.importRecipe).not.toHaveBeenCalled();

      const pMismatch = ports({
        findRecipeByUrl: vi.fn(async () => ({ kind: "none" as const })),
      });
      await expect(
        run(
          input({
            destination: "recipe",
            pageUrl: "https://recipes.example.test/other-page",
            title: "Other Page",
            compactText: "Ingredients: flour.",
            stagedMediaKeys: [STAGED],
            targetRecipeId: parseShortcodeFor("recipe", "RCP-EXST"),
          }),
          pMismatch,
        ),
      ).rejects.toThrow(/no longer matches the recipe/);
      expect(pMismatch.attachStaged).not.toHaveBeenCalled();
      expect(pMismatch.importRecipe).not.toHaveBeenCalled();

      const pWrongMatch = ports({
        findRecipeByUrl: vi.fn(async () => ({
          kind: "matched" as const,
          recipe: {
            shortcode: "RCP-BBBB",
            title: "Different Cookie Recipe",
            hasCover: false,
          },
        })),
      });
      await expect(
        run(
          input({
            destination: "recipe",
            pageUrl: "https://recipes.example.test/other-cookie",
            title: "Different Cookie Recipe",
            compactText: "Ingredients: flour.",
            stagedMediaKeys: [STAGED],
            targetRecipeId: parseShortcodeFor("recipe", "RCP-EXST"),
          }),
          pWrongMatch,
        ),
      ).rejects.toThrow(/no longer matches the recipe/);
      expect(pWrongMatch.attachStaged).not.toHaveBeenCalled();
      expect(pWrongMatch.importRecipe).not.toHaveBeenCalled();
    });

    it("records same-store listing evidence, ignores foreign canonical URLs, and only mints URL ASINs on Amazon retail hosts", async () => {
      const pForeign = ports();
      const outForeign = await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/dp/1234567890",
          canonicalUrl: "https://www.amazon.com/dp/B0FOREIGN1",
          title: "Synthetic Kettle",
          compactText: "Synthetic Kettle $29.99",
        }),
        pForeign,
      );
      expect(outForeign.stage).toBe("created");
      expect(pForeign.extractProduct).toHaveBeenCalledWith(
        expect.objectContaining({
          pageUrl: "https://shop.example.test/dp/1234567890",
        }),
      );
      expect(pForeign.findProduct).toHaveBeenCalledWith(
        expect.not.objectContaining({
          canonicalUrl: expect.anything(),
        }),
      );
      expect(pForeign.createProduct).toHaveBeenCalledWith(
        expect.objectContaining({
          asin: null,
          sourceUrl: "https://shop.example.test/dp/1234567890",
        }),
      );
      expect(pForeign.recordProductEvidence).toHaveBeenCalledWith({
        vendorId: account.vendorId,
        productShortcode: "PRD-AAAA",
        url: "https://shop.example.test/dp/1234567890",
        sku: null,
      });

      const pRetail = ports();
      await run(
        input({
          destination: "product",
          pageUrl: "https://www.amazon.com/dp/B0SYNTEST1",
          title: "Synthetic Kettle",
          compactText: "Synthetic Kettle $29.99",
        }),
        pRetail,
      );
      expect(pRetail.createProduct).toHaveBeenCalledWith(
        expect.objectContaining({
          asin: "B0SYNTEST1",
          sourceUrl: "https://www.amazon.com/dp/B0SYNTEST1",
        }),
      );
    });

    it("refuses 404 and error pages on both new clips and targeted refreshes while allowing legitimate numeric titles", async () => {
      const pError = ports({
        extractProduct: vi.fn(async () => null),
      });
      await expect(
        run(
          input({
            destination: "auto",
            pageUrl: "https://shop.example.test/missing",
            title: "404",
            compactText: "404 Page Not Found",
          }),
          pError,
        ),
      ).rejects.toThrow(/error or 404 page/i);
      expect(pError.createProduct).not.toHaveBeenCalled();

      // Targeted product refresh hitting a dead URL (even when the model echoes
      // the dead URL's ASIN into extracted.identifiers) is refused before
      // recording evidence or attaching media.
      const pTargeted404 = ports({
        extractProduct: vi.fn(async () => ({
          title: "404 - Page Not Found | Example",
          brand: null,
          variant: null,
          price: null,
          currency: null,
          identifiers: [{ kind: "asin" as const, value: "B0DEAD4041" }],
          confidence: "low" as const,
        })),
      });
      await expect(
        run(
          input({
            destination: "product",
            pageUrl: "https://www.amazon.com/dp/B0DEAD4041",
            title: "404 - Page Not Found | Example",
            compactText: "Page Not Found",
            targetProductId: parseShortcodeFor("product", "PRD-AAAA"),
            stagedMediaKeys: [STAGED],
          }),
          pTargeted404,
        ),
      ).rejects.toThrow(/error or 404 page/i);
      expect(pTargeted404.recordProductEvidence).not.toHaveBeenCalled();
      expect(pTargeted404.attachStaged).not.toHaveBeenCalled();

      // Legitimate product titles beginning with status numbers are never blocked.
      for (const title of [
        "404 Not Found T-Shirt",
        "500 Piece Puzzle",
        "400 Thread Count Sheets",
      ]) {
        const pReal = ports({
          extractProduct: vi.fn(async () => null),
        });
        const outReal = await run(
          input({
            destination: "product",
            pageUrl: "https://shop.example.test/products/legit-item",
            title,
            compactText: `${title} $24.00`,
          }),
          pReal,
        );
        expect(outReal.stage).toBe("created");
      }
    });

    it("refuses destination auto on generic homepages without product evidence while allowing priced or explicit product clips", async () => {
      const pHome = ports({
        extractProduct: vi.fn(async () => ({
          title: "Synthetic Marketplace: Furniture, Art and Design",
          brand: null,
          variant: null,
          price: null,
          currency: null,
          identifiers: [],
          confidence: "low" as const,
        })),
      });
      await expect(
        run(
          input({
            destination: "auto",
            pageUrl: "https://shop.example.test/",
            title: "Synthetic Marketplace: Furniture, Art and Design",
            compactText: "Shop antiques, art, and furniture.",
            stagedMediaKeys: [STAGED],
          }),
          pHome,
        ),
      ).rejects.toThrow(/doesn’t look like a product/i);
      expect(pHome.createProduct).not.toHaveBeenCalled();
      expect(pHome.attachStaged).not.toHaveBeenCalled();

      // Explicit destination: "product" still saves when the member chose it.
      const pExplicit = ports({
        extractProduct: vi.fn(async () => null),
      });
      const outExplicit = await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/",
          title: "Synthetic Marketplace",
          compactText: "Shop antiques and art.",
        }),
        pExplicit,
      );
      expect(outExplicit.stage).toBe("created");
    });
  });

  describe("cheap-AI clip pipeline (Jev + Clef-flash)", () => {
    it("rejects Jev-classified error_or_404 and login_or_challenge pages without side effects", async () => {
      const p = ports({
        classifyPage: vi.fn(async () => ({
          pageKind: "error_or_404" as const,
          confidence: 0.96,
        })),
      });
      await expect(
        run(
          input({
            destination: "auto",
            pageUrl: "https://shop.example.test/products/gone",
            title: "Oops — Item Removed",
            compactText: "Sorry, this listing is no longer available.",
          }),
          p,
        ),
      ).rejects.toMatchObject({ code: "invalid_payload" });
      expect(p.createProduct).not.toHaveBeenCalled();
      expect(p.attachStaged).not.toHaveBeenCalled();
    });

    it("clears boilerplate policy refund cues when Jev classifies them as boilerplate_policy", async () => {
      const p = ports({
        classifyOrderRefund: vi.fn(async () => "boilerplate_policy" as const),
      });
      const out = await run(
        input({
          compactText:
            "Order SYN-1001 Synthetic widget $10.00 Tax $2.50 Total $12.50. Buyer Protection Guarantee: orders are refunded in full if not delivered.",
        }),
        p,
      );
      expect(out.stage).toBe("settled");
      expect(out.reviewReasons).toEqual([]);
      expect(p.classifyOrderRefund).toHaveBeenCalledOnce();
    });

    it("attaches only the Clef-flash chosen hero image when multiple staged candidates are sent", async () => {
      const first = parseShortcodeFor("image", "IMG-AAAA");
      const winner = parseShortcodeFor("image", "IMG-BBBB");
      const p = ports({
        createProduct: vi.fn(async () => ({
          shortcode: "PRD-AAAA",
          name: "Synthetic Ceramic Mug",
        })),
        extractProduct: vi.fn(async () => ({
          title: "Synthetic Ceramic Mug",
          brand: "Acme",
          variant: null,
          price: 24,
          currency: "USD",
          identifiers: [],
          confidence: "high" as const,
        })),
        pickHeroMedia: vi.fn(async () => winner),
      });
      const out = await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/products/mug",
          title: "Synthetic Ceramic Mug",
          stagedMediaKeys: [first, winner],
        }),
        p,
      );
      expect(out.stage).toBe("created");
      expect(p.pickHeroMedia).toHaveBeenCalledWith({
        expectedTitle: "Synthetic Ceramic Mug",
        kind: "product",
        stagedMediaKeys: [first, winner],
      });
      expect(p.attachStaged).toHaveBeenCalledTimes(1);
      expect(p.attachStaged).toHaveBeenCalledWith(
        expect.objectContaining({ uploadId: winner }),
      );
      expect(out.attachedMedia).toEqual([winner]);
    });

    it("never lets Jev refund boilerplate clear non-refund conflict cues like gift cards", async () => {
      const p = ports({
        classifyOrderRefund: vi.fn(async () => "boilerplate_policy" as const),
      });
      const out = await run(
        input({
          compactText:
            "Order SYN-1001 Synthetic widget $10.00 Gift Card -$5.00 Total $12.50. Refund policy footer.",
        }),
        p,
      );
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toContain("page_conflict_cue");
      expect(p.classifyOrderRefund).not.toHaveBeenCalled();
    });

    it("offers a saved product label on a popup clip and skips passive revisits", async () => {
      const reviewProductLabel = vi.fn(async () => true);
      const p = ports({
        findProduct: vi.fn(async () => ({
          shortcode: "PRD-ABCDE",
          name: "Example flakes",
        })),
        reviewProductLabel,
      });
      const details = input({
        destination: "product",
        pageUrl: "https://shop.example.test/products/flakes",
        title: "Example flakes",
        labelEvidenceComplete: true,
        jsonLd: [
          {
            "@type": "Product",
            name: "Example flakes",
            gtin12: "012345678905",
          },
        ],
      });
      await expect(run({ ...details, trigger: "passive" }, p)).rejects.toThrow(
        /Only order pages/,
      );
      expect(reviewProductLabel).not.toHaveBeenCalled();
      await run(details, p);
      expect(reviewProductLabel).toHaveBeenCalledWith(
        "PRD-ABCDE",
        details.jsonLd,
      );
    });

    it("honors forceCreate so Save as new creates a new Product instead of updating a match", async () => {
      const p = ports({
        findProduct: vi.fn(async () => ({
          shortcode: "PRD-OLD1",
          name: "Existing Synthetic Kettle",
        })),
        createProduct: vi.fn(async () => ({
          shortcode: "PRD-NEW1",
          name: "New Synthetic Kettle",
        })),
        extractProduct: vi.fn(async () => ({
          title: "New Synthetic Kettle",
          brand: "Acme",
          variant: null,
          price: 49,
          currency: "USD",
          identifiers: [],
          confidence: "high" as const,
        })),
      });
      const out = await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/products/kettle",
          title: "New Synthetic Kettle",
          forceCreate: true,
        }),
        p,
      );
      expect(out.stage).toBe("created");
      expect(out.entity?.shortcode).toBe("PRD-NEW1");
      expect(p.findProduct).not.toHaveBeenCalled();
      expect(p.createProduct).toHaveBeenCalledOnce();
    });

    it("links a fuzzy Recipe match on a different URL when intent is enrich and selects one cover for Project clips", async () => {
      const first = parseShortcodeFor("image", "IMG-AAAA");
      const winner = parseShortcodeFor("image", "IMG-BBBB");
      const pRecipe = ports({
        findRecipeByUrl: vi.fn(async () => ({ kind: "none" as const })),
        findRecipeByShortcode: vi.fn(async () => ({
          shortcode: "RCP-FUZZ",
          title: "Synthetic Sourdough Loaf",
          hasCover: false,
        })),
        recordRecipeSourceUrl: vi.fn(async () => true),
        pickHeroMedia: vi.fn(async () => winner),
      });
      const recipeOut = await run(
        input({
          destination: "recipe",
          intent: "enrich",
          pageUrl: "https://blogs.example.test/mirror-sourdough",
          title: "Synthetic Sourdough Loaf",
          compactText: "Ingredients: flour, water, salt.",
          targetRecipeId: parseShortcodeFor("recipe", "RCP-FUZZ"),
          stagedMediaKeys: [first, winner],
        }),
        pRecipe,
      );
      expect(recipeOut.stage).toBe("updated");
      expect(recipeOut.deduped).toBe(false);
      expect(recipeOut.entity?.shortcode).toBe("RCP-FUZZ");
      expect(recipeOut.attachedMedia).toEqual([winner]);
      expect(pRecipe.recordRecipeSourceUrl).toHaveBeenCalledWith({
        recipeShortcode: "RCP-FUZZ",
        url: "https://blogs.example.test/mirror-sourdough",
      });
      expect(pRecipe.attachStaged).toHaveBeenCalledTimes(1);

      const pRecipeNoImg = ports({
        findRecipeByUrl: vi.fn(async () => ({ kind: "none" as const })),
        findRecipeByShortcode: vi.fn(async () => ({
          shortcode: "RCP-FUZZ",
          title: "Synthetic Sourdough Loaf",
          hasCover: true,
        })),
        recordRecipeSourceUrl: vi.fn(async () => true),
      });
      const recipeNoImgOut = await run(
        input({
          destination: "recipe",
          intent: "enrich",
          pageUrl: "https://blogs.example.test/mirror-sourdough",
          title: "Synthetic Sourdough Loaf",
          compactText: "Ingredients: flour, water, salt.",
          targetRecipeId: parseShortcodeFor("recipe", "RCP-FUZZ"),
        }),
        pRecipeNoImg,
      );
      expect(recipeNoImgOut.stage).toBe("updated");
      expect(recipeNoImgOut.deduped).toBe(false);
      expect(pRecipeNoImg.recordRecipeSourceUrl).toHaveBeenCalledWith({
        recipeShortcode: "RCP-FUZZ",
        url: "https://blogs.example.test/mirror-sourdough",
      });

      const pProject = ports({
        pickHeroMedia: vi.fn(async () => winner),
      });
      const projectOut = await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/products/lamp",
          title: "Synthetic Brass Lamp",
          targetProjectId: parseShortcodeFor("project", "PRJ-AAAA"),
          stagedMediaKeys: [first, winner],
        }),
        pProject,
      );
      expect(projectOut.stage).toBe("attached");
      expect(projectOut.attachedMedia).toEqual([winner]);
      expect(pProject.attachStaged).toHaveBeenCalledTimes(1);

      const pProjectRejected = ports({
        pickHeroMedia: vi.fn(async () => null),
      });
      await expect(
        run(
          input({
            destination: "product",
            pageUrl: "https://shop.example.test/products/lamp",
            title: "Synthetic Brass Lamp",
            targetProjectId: parseShortcodeFor("project", "PRJ-AAAA"),
            stagedMediaKeys: [first, winner],
          }),
          pProjectRejected,
        ),
      ).rejects.toMatchObject({ code: "invalid_payload" });
      expect(pProjectRejected.attachStaged).not.toHaveBeenCalled();
    });
  });
});
