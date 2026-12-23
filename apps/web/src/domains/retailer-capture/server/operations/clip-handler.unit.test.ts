import {
  browserClipInput,
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  type BrowserClipInput,
  type BrowserEvidenceDocument,
} from "@cubby/schemas/browser-companion";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { bookedLineTitle } from "../policy/ai-receipt-extraction";
import {
  canFirstVisitEnrich,
  decidePreReadOrderRoute,
} from "../policy/order-clip-route";
import { receiptFingerprint } from "../policy/receipt-fingerprint";
import type { AccountRow } from "../repo/grants";
import type { PurchaseState } from "../repo/purchase-state";
import {
  ClipRefusal,
  collectSubmittedStagedMediaKeys,
  formatEvidenceDoc,
  handleClip,
  replayAliases,
  resolveEvidenceBindings,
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
  repairableGapCount: 0,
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
    isRecordedInFull: vi.fn(async () => true),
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

  // The page of a known order prints no payment. Cubby has its lines and charge.
  const known = {
    ...NO_MEMORY,
    purchase: { ...booked(), totalMinor: 1250n },
  };
  const unpaid = { ...extracted, payments: [], tender: "not_printed" as const };

  it.each([
    ["no payment", unpaid],
    ["a doubt", { ...extracted, warnings: ["Synthetic doubt"] }],
    ["no payment and a doubt", { ...unpaid, warnings: ["Synthetic doubt"] }],
  ])(
    "answers a complete order's page with %s, saving nothing",
    async (_, read) => {
      const p = ports({
        orderMemory: vi.fn(async () => known),
        extractOrder: vi.fn(async () => read),
      });
      expect(await run(input(), p)).toMatchObject({
        stage: "settled",
        deduped: true,
        entity: { kind: "purchase", shortcode: PURCHASE },
        reviewReasons: [],
      });
      expect(p.ingestOrder).not.toHaveBeenCalled();
      expect(p.enrichOrder).not.toHaveBeenCalled();
      expect(p.rememberOrder).toHaveBeenCalledWith(
        expect.objectContaining({ purchaseId: known.purchase.id }),
      );
    },
  );

  it.each<
    [string, Partial<ClipOrderMemory>, Partial<typeof extracted>?, string?]
  >([
    ["a new order", { purchase: null }],
    ["two purchases for the order", { ambiguous: true }],
    [
      "another recorded total",
      { purchase: { ...known.purchase, totalMinor: 1300n } },
    ],
    [
      "no recorded total",
      { purchase: { ...known.purchase, totalMinor: null } },
    ],
    [
      "a purchase without items",
      { purchase: { ...known.purchase, state: state({ itemized: false }) } },
    ],
    [
      "a purchase waiting for review",
      {
        purchase: {
          ...known.purchase,
          state: state({ hasHeldEvidence: true }),
        },
      },
    ],
    [
      "a purchase whose last reading needs review",
      {
        purchase: {
          ...known.purchase,
          state: state({ stage: "needs_review" }),
        },
      },
    ],
    [
      "a doubt about how it was paid",
      {},
      { warnings: ["Paid in part by gift card"] },
    ],
    [
      "a paid amount other than its total",
      {},
      {
        tender: "single_payment",
        payments: [{ ...extracted.payments[0]!, amount: 12 }],
      },
    ],
    ["a doubtful reading", {}, { confidence: "medium" }],
    ["a page conflict", {}, {}, "Refund issued $5.00"],
  ])("still holds a page with %s", async (_, memory, read = {}, text = "") => {
    const p = ports({
      orderMemory: vi.fn(async () => ({ ...known, ...memory })),
      extractOrder: vi.fn(async () => ({ ...unpaid, ...read })),
    });
    const page = input();
    const out = await run(
      { ...page, compactText: `${page.compactText} ${text}` },
      p,
    );
    expect(out.stage).toBe("needs_review");
    expect(out.deduped).not.toBe(true);
    expect(p.ingestOrder).toHaveBeenCalled();
  });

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
    expect(remembered.fingerprint).toMatch(/^v3:[a-f0-9]{64}$/u);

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
  const STAGED_COVER = parseShortcodeFor("image", "IMG-BBBB");
  const enrichDoc: BrowserEvidenceDocument = {
    blocks: [
      {
        id: "b1",
        text: "Synthetic widget $10.00",
        groupId: "g1",
        linkIds: ["L1"],
        imageIds: ["I1"],
      },
    ],
    links: [
      {
        id: "L1",
        href: "https://shop.example.test/products/synthetic-widget",
        text: "Synthetic widget",
        groupId: "g1",
      },
    ],
    images: [
      {
        id: "I1",
        url: "https://cdn.example.test/widget.jpg",
        alt: "Synthetic widget",
        groupId: "g1",
        stagedMediaKey: STAGED_COVER,
      },
    ],
  };
  const extractedBound: BrowserExtractedOrder = {
    ...extracted,
    lines: [
      {
        ...extracted.lines[0]!,
        sourceBlockIds: ["b1"],
        productLinkId: "L1",
        imageId: "I1",
      },
    ],
  };

  it("links lines and covers on an itemized order via read_to_enrich without any money write or fingerprint", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
      extractOrder: vi.fn(async () => extractedBound),
    });
    const out = await run(
      input({ intent: "enrich", orderId: "SYN-1001", evidenceDoc: enrichDoc }),
      p,
    );
    expect(out).toMatchObject({
      intent: "enrich",
      stage: "updated",
      entity: { kind: "purchase", shortcode: PURCHASE },
      enrichment: { matchedLineCount: 1, attachedCoversCount: 1 },
    });
    expect(p.extractOrder).toHaveBeenCalledOnce();
    expect(p.enrichOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        linkUnlinkedProducts: false,
        lines: [
          expect.objectContaining({
            title: "Synthetic widget",
            productUrl: "https://shop.example.test/products/synthetic-widget",
            imageUrl: "https://cdn.example.test/widget.jpg",
            stagedMediaKey: STAGED_COVER,
          }),
        ],
      }),
    );
    expect(p.rememberOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: "SYN-1001",
        fingerprint: null,
      }),
    );
    expect(p.ingestOrder).not.toHaveBeenCalled();
    expect(p.ledgerCorroborates).not.toHaveBeenCalled();
    expect(p.ensureAccount).not.toHaveBeenCalled();
  });

  it("routes an unchanged cover-missing save with a staged evidence image through read_to_enrich without ingesting", async () => {
    const clip = input({ orderId: "SYN-1001", evidenceDoc: enrichDoc });
    const p = ports({
      orderMemory: vi.fn(async () => ({
        ...NO_MEMORY,
        purchase: booked({ missingCoverCount: 1 }),
        fingerprint: await receiptFingerprint(clip, "SYN-1001"),
      })),
      extractOrder: vi.fn(async () => extractedBound),
    });
    const out = await run(clip, p);
    expect(out.enrichment).not.toBeNull();
    expect(p.ingestOrder).not.toHaveBeenCalled();
    expect(p.ensureAccount).not.toHaveBeenCalled();
    expect(p.rememberOrder).toHaveBeenCalledWith(
      expect.objectContaining({ fingerprint: null }),
    );
  });

  it("never swallows a changed receipt (a new refund) as an enrichment", async () => {
    const before = input({ orderId: "SYN-1001", evidenceDoc: enrichDoc });
    const recorded = await receiptFingerprint(before, "SYN-1001");
    const refunded = input({
      orderId: "SYN-1001",
      evidenceDoc: enrichDoc,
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
          ...extractedBound,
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
      extractOrder: vi.fn(async () => extractedBound),
    });
    await run(input({ orderId: "SYN-1001", evidenceDoc: enrichDoc }), p);
    expect(p.ingestOrder).toHaveBeenCalledOnce();
  });

  it("refuses to enrich an order Cubby has not itemized before paying for AI", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({
        ...NO_MEMORY,
        purchase: booked({ itemized: false }),
      })),
    });
    await expect(
      run(
        input({
          intent: "enrich",
          orderId: "SYN-1001",
          evidenceDoc: enrichDoc,
        }),
        p,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(p.extractOrder).not.toHaveBeenCalled();
    expect(p.enrichOrder).not.toHaveBeenCalled();
  });

  it("supports explicit manual enrich with bare title+amount rows (no link, image or SKU)", async () => {
    const p = ports({
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
      extractOrder: vi.fn(async () => extracted),
    });
    const out = await run(
      input({ intent: "enrich", trigger: "manual", orderId: "SYN-1001" }),
      p,
    );
    expect(out.stage).toBe("updated");
    expect(p.enrichOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        linkUnlinkedProducts: true,
        lines: [{ title: "Synthetic widget", quantity: 1, amount: 10 }],
      }),
    );
    expect(p.rememberOrder).toHaveBeenCalledWith(
      expect.objectContaining({ fingerprint: null }),
    );
    expect(p.ensureAccount).not.toHaveBeenCalled();
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("throws a retryable refusal on failed read_to_enrich read, and falls back to attach-only for manual target uploads", async () => {
    const pFail = ports({
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
      extractOrder: vi.fn(async () => null),
    });
    await expect(
      run(
        input({ intent: "enrich", trigger: "manual", orderId: "SYN-1001" }),
        pFail,
      ),
    ).rejects.toBeInstanceOf(ClipRefusal);
    expect(pFail.enrichOrder).not.toHaveBeenCalled();
    expect(pFail.ensureAccount).not.toHaveBeenCalled();
    expect(pFail.ingestOrder).not.toHaveBeenCalled();
    expect(pFail.rememberOrder).not.toHaveBeenCalled();

    const pAttach = ports({
      readPurchase: vi.fn(async () => booked()),
      extractOrder: vi.fn(async () => null),
    });
    const attached = await run(
      input({
        intent: "enrich",
        trigger: "manual",
        orderId: "SYN-1001",
        targetPurchaseId: PURCHASE,
        stagedMediaKeys: [STAGED_COVER],
      }),
      pAttach,
    );
    expect(attached.stage).toBe("attached");
    expect(attached.attachedMedia).toEqual([STAGED_COVER]);
    expect(pAttach.enrichOrder).not.toHaveBeenCalled();
    expect(pAttach.ensureAccount).not.toHaveBeenCalled();
    expect(pAttach.ingestOrder).not.toHaveBeenCalled();
    expect(pAttach.rememberOrder).not.toHaveBeenCalled();
  });

  it("holds read_to_enrich on order id mismatch or mid-read hold without enriching, ingesting or recording a fingerprint", async () => {
    const pMismatch = ports({
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
      extractOrder: vi.fn(async () => ({
        ...extractedBound,
        orderId: "SYN-9999",
      })),
    });
    const mismatchOut = await run(
      input({
        intent: "enrich",
        trigger: "manual",
        orderId: "SYN-1001",
        evidenceDoc: enrichDoc,
      }),
      pMismatch,
    );
    expect(mismatchOut).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["identity_mismatch"],
    });
    expect(pMismatch.enrichOrder).not.toHaveBeenCalled();
    expect(pMismatch.ensureAccount).not.toHaveBeenCalled();
    expect(pMismatch.ingestOrder).not.toHaveBeenCalled();
    expect(pMismatch.rememberOrder).not.toHaveBeenCalled();

    let holdChecks = 0;
    const pMidReadHold = ports({
      findHold: vi.fn(async () => {
        holdChecks += 1;
        return holdChecks > 1;
      }),
      orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
      extractOrder: vi.fn(async () => extractedBound),
    });
    const heldOut = await run(
      input({
        intent: "enrich",
        trigger: "manual",
        orderId: "SYN-1001",
        evidenceDoc: enrichDoc,
      }),
      pMidReadHold,
    );
    expect(heldOut).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["existing_browser_hold"],
    });
    expect(holdChecks).toBe(2);
    expect(pMidReadHold.enrichOrder).not.toHaveBeenCalled();
    expect(pMidReadHold.ensureAccount).not.toHaveBeenCalled();
    expect(pMidReadHold.ingestOrder).not.toHaveBeenCalled();
    expect(pMidReadHold.rememberOrder).not.toHaveBeenCalled();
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

  it("keeps verified product links on the store and drops off-store links", () => {
    const evidence: BrowserEvidenceDocument = {
      blocks: [
        {
          id: "b1",
          text: "Synthetic widget $10.00",
          groupId: "g1",
          linkIds: ["L1"],
          imageIds: ["I1"],
        },
        {
          id: "b2",
          text: "Synthetic gadget $4.00",
          groupId: "g2",
          linkIds: ["L2"],
        },
      ],
      links: [
        {
          id: "L1",
          href: "https://shop.example.test/p/widget?utm_source=mail",
          text: "Synthetic widget",
          groupId: "g1",
        },
        {
          id: "L2",
          href: "https://elsewhere.store.test/p/gadget",
          text: "Synthetic gadget",
          groupId: "g2",
        },
      ],
      images: [
        {
          id: "I1",
          url: "https://cdn.example.test/widget.jpg",
          groupId: "g1",
        },
      ],
    };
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
          title: "Synthetic gadget",
          amount: 4,
          sourceBlockIds: ["b2"],
          productLinkId: "L2",
          imageId: null,
        },
      ],
    };
    const { lineLinks } = resolveEvidenceBindings(
      order,
      evidence,
      "shop.example.test",
    );
    expect(lineLinks.get(0)).toEqual({
      imageUrl: "https://cdn.example.test/widget.jpg",
    });
    expect(lineLinks.has(1)).toBe(false);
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
    const { lineLinks: links } = resolveEvidenceBindings(
      {
        ...extracted,
        lines: [
          {
            ...extracted.lines[0]!,
            sourceBlockIds: ["b1"],
            productLinkId: "L1",
            imageId: "I1",
          },
        ],
      },
      {
        blocks: [
          {
            id: "b1",
            text: "Synthetic widget $10.00",
            groupId: "g1",
            linkIds: ["L1"],
            imageIds: ["I1"],
          },
        ],
        links: [
          {
            id: "L1",
            href: "https://other.store.test/p/widget",
            text: "Synthetic widget",
            groupId: "g1",
          },
        ],
        images: [
          {
            id: "I1",
            url: "https://cdn.other.test/widget.jpg",
            groupId: "g1",
          },
        ],
      },
      "shop.example.test",
      { vendorDomains: ["shop.example.test"], deniedDomains: [] },
    );
    expect(links.get(0)).toEqual({
      imageUrl: "https://cdn.other.test/widget.jpg",
    });
    const { lineLinks: denied } = resolveEvidenceBindings(
      {
        ...extracted,
        lines: [
          {
            ...extracted.lines[0]!,
            sourceBlockIds: ["b1"],
            imageId: "I1",
          },
        ],
      },
      {
        blocks: [
          {
            id: "b1",
            text: "Synthetic widget $10.00",
            groupId: "g1",
            imageIds: ["I1"],
          },
        ],
        links: [],
        images: [
          {
            id: "I1",
            url: "https://images.shopcdn.test/widget.jpg",
            groupId: "g1",
          },
        ],
      },
      "shop.example.test",
      { vendorDomains: ["shopcdn.test"], deniedDomains: ["shopcdn.test"] },
    );
    expect(denied.size).toBe(0);
  });
});

describe("round 2 containment", () => {
  const STAGED = parseShortcodeFor("image", "IMG-DDDD");
  const evidenceDoc: BrowserEvidenceDocument = {
    blocks: [
      {
        id: "b1",
        text: "Synthetic widget $10.00",
        groupId: "g1",
        linkIds: ["L1"],
        imageIds: ["I1"],
      },
    ],
    links: [
      {
        id: "L1",
        href: "https://shop.example.test/products/synthetic-widget",
        text: "Synthetic widget",
        groupId: "g1",
      },
    ],
    images: [
      {
        id: "I1",
        url: "https://shop.example.test/img/widget.jpg",
        groupId: "g1",
        stagedMediaKey: STAGED,
      },
    ],
  };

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
          evidenceDoc,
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
        reasons: [],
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
    it("computes a v3: fingerprint that changes on cancellation, same-price swaps, and price reallocations, but not ID renumbering", async () => {
      const before = input({ orderId: "SYN-1001", evidenceDoc });
      const beforeFp = await receiptFingerprint(before, "SYN-1001");
      expect(beforeFp).toMatch(/^v3:[a-f0-9]{64}$/u);

      const after = input({
        orderId: "SYN-1001",
        evidenceDoc,
        compactText: `${before.compactText} Cancellation`,
      });
      expect(await receiptFingerprint(after, "SYN-1001")).not.toBe(beforeFp);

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

      const renumberedDoc: BrowserEvidenceDocument = {
        blocks: [
          {
            id: "b99",
            text: "Order header banner",
          },
          {
            id: "b42",
            text: "Synthetic widget $10.00",
            groupId: "g77",
            linkIds: ["L55"],
            imageIds: ["I88"],
          },
        ],
        links: [
          {
            id: "L55",
            href: "https://shop.example.test/products/different-rule-url",
            text: "Synthetic widget",
            groupId: "g77",
          },
        ],
        images: [
          {
            id: "I88",
            url: "https://shop.example.test/img/widget-v2.jpg",
            groupId: "g77",
          },
        ],
      };
      expect(
        await receiptFingerprint(
          input({ orderId: "SYN-1001", evidenceDoc: renumberedDoc }),
          "SYN-1001",
        ),
      ).toBe(beforeFp);

      const swappedDoc: BrowserEvidenceDocument = {
        ...evidenceDoc,
        blocks: [
          {
            ...evidenceDoc.blocks[0]!,
            text: "Synthetic sprocket $10.00",
          },
        ],
      };
      expect(
        await receiptFingerprint(
          input({ orderId: "SYN-1001", evidenceDoc: swappedDoc }),
          "SYN-1001",
        ),
      ).not.toBe(beforeFp);

      const reallocatedDoc = (
        a: string,
        b: string,
      ): BrowserEvidenceDocument => ({
        blocks: [
          { id: "b1", text: `Synthetic alpha ${a}`, groupId: "g1" },
          { id: "b2", text: `Synthetic beta ${b}`, groupId: "g2" },
        ],
        links: [],
        images: [],
      });
      expect(
        await receiptFingerprint(
          input({
            orderId: "SYN-1001",
            compactText: "Order SYN-1001 Total $30.00",
            evidenceDoc: reallocatedDoc("$15.00", "$15.00"),
          }),
          "SYN-1001",
        ),
      ).not.toBe(
        await receiptFingerprint(
          input({
            orderId: "SYN-1001",
            compactText: "Order SYN-1001 Total $30.00",
            evidenceDoc: reallocatedDoc("$10.00", "$20.00"),
          }),
          "SYN-1001",
        ),
      );
    });

    it("never routes a page with a conflict cue to enrichment, even unchanged", async () => {
      const clip = input({
        orderId: "SYN-1001",
        evidenceDoc,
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
      const docWithHosts: BrowserEvidenceDocument = {
        blocks: [
          {
            id: "b1",
            text: "Synthetic widget SKU-1",
            groupId: "g1",
            linkIds: ["L1"],
            imageIds: ["I1"],
          },
          {
            id: "b2",
            text: "Synthetic gadget",
            groupId: "g2",
            linkIds: ["L2"],
            imageIds: ["I2"],
          },
          {
            id: "b3",
            text: "Synthetic denied",
            groupId: "g3",
            imageIds: ["I3"],
          },
          {
            id: "b4",
            text: "Synthetic loopback",
            groupId: "g4",
            imageIds: ["I4"],
          },
          {
            id: "b5",
            text: "Synthetic local",
            groupId: "g5",
            imageIds: ["I5"],
          },
          {
            id: "b6",
            text: "Synthetic internal",
            groupId: "g6",
            imageIds: ["I6"],
          },
          {
            id: "b7",
            text: "Synthetic sublocalhost",
            groupId: "g7",
            imageIds: ["I7"],
          },
        ],
        links: [
          {
            id: "L1",
            href: "https://elsewhere-shop.test/p/widget",
            groupId: "g1",
          },
          {
            id: "L2",
            href: "https://shop.example.test/p/gadget",
            groupId: "g2",
          },
        ],
        images: [
          {
            id: "I1",
            url: "https://cdn.commerce.example.test/widget.jpg",
            groupId: "g1",
            stagedMediaKey: STAGED,
          },
          {
            id: "I2",
            url: "https://cdn.vendor.example.test/gadget.jpg",
            groupId: "g2",
            stagedMediaKey: parseShortcodeFor("image", "IMG-DDDE"),
          },
          {
            id: "I3",
            url: "https://bank.example.test/thing.jpg",
            groupId: "g3",
            stagedMediaKey: STAGED,
          },
          {
            id: "I4",
            url: "https://127.0.0.1/thing.jpg",
            groupId: "g4",
            stagedMediaKey: STAGED,
          },
          {
            id: "I5",
            url: "https://images.local/thing.jpg",
            groupId: "g5",
            stagedMediaKey: STAGED,
          },
          {
            id: "I6",
            url: "https://images.internal/thing.jpg",
            groupId: "g6",
            stagedMediaKey: STAGED,
          },
          {
            id: "I7",
            url: "https://static.localhost/thing.jpg",
            groupId: "g7",
            stagedMediaKey: STAGED,
          },
        ],
      };
      const baseLine = (
        title: string,
        block: string,
        link: string | null,
        image: string,
        sku: string | null = null,
      ) => ({
        ...extracted.lines[0]!,
        title,
        quantity: null,
        amount: null,
        sku,
        sourceBlockIds: [block],
        productLinkId: link,
        imageId: image,
      });
      const { boundLines } = resolveEvidenceBindings(
        {
          ...extracted,
          lines: [
            baseLine("Synthetic widget", "b1", "L1", "I1", "SKU-1"),
            baseLine("Synthetic gadget", "b2", "L2", "I2"),
            baseLine("Synthetic denied", "b3", null, "I3"),
            baseLine("Synthetic loopback", "b4", null, "I4"),
            baseLine("Synthetic local", "b5", null, "I5"),
            baseLine("Synthetic internal", "b6", null, "I6"),
            baseLine("Synthetic sublocalhost", "b7", null, "I7"),
          ],
        },
        docWithHosts,
        "shop.example.test",
        {
          vendorDomains: ["vendor.example.test"],
          deniedDomains: ["bank.example.test"],
        },
      );
      expect(boundLines).toEqual([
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
          stagedMediaKey: parseShortcodeFor("image", "IMG-DDDE"),
        },
        { title: "Synthetic denied" },
        { title: "Synthetic loopback" },
        { title: "Synthetic local" },
        { title: "Synthetic internal" },
        { title: "Synthetic sublocalhost" },
      ]);
    });

    it("enables product linking only when trigger is explicitly manual", async () => {
      const deniedDoc: BrowserEvidenceDocument = {
        blocks: [
          {
            id: "b1",
            text: "Synthetic widget",
            groupId: "g1",
            imageIds: ["I1"],
          },
        ],
        links: [],
        images: [
          {
            id: "I1",
            url: "https://bank.example.test/pixel.jpg",
            groupId: "g1",
            stagedMediaKey: STAGED,
          },
        ],
      };
      const p = ports({
        orderMemory: vi.fn(async () => ({ ...NO_MEMORY, purchase: booked() })),
        extractOrder: vi.fn(async () => ({
          ...extracted,
          lines: [
            {
              ...extracted.lines[0]!,
              quantity: null,
              amount: null,
              sourceBlockIds: ["b1"],
              imageId: "I1",
            },
          ],
        })),
      });
      await run(
        input({
          intent: "enrich",
          trigger: "passive",
          orderId: "SYN-1001",
          evidenceDoc: deniedDoc,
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
          evidenceDoc: {
            blocks: [{ id: "b1", text: "Synthetic widget", groupId: "g1" }],
            links: [],
            images: [],
          },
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
      expect(boundLines).toHaveLength(7);
      expect(boundLines.map((row) => row.stagedMediaKey)).toEqual([
        IMG1,
        IMG2,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect(boundLines[4]).toEqual({
        title: "Ungrounded citation rejected",
        quantity: 1,
        amount: 10,
      });
    });

    it("drops unverified or hallucinated SKUs while keeping literally cited SKUs", () => {
      const skuDoc: BrowserEvidenceDocument = {
        blocks: [
          { id: "b1", text: "Synthetic mug SKU ab-123 $10.00", groupId: "g1" },
          { id: "b2", text: "Synthetic cup $8.00", groupId: "g2" },
        ],
        links: [],
        images: [],
      };
      const { boundLines } = resolveEvidenceBindings(
        {
          ...extracted,
          lines: [
            {
              ...extracted.lines[0]!,
              title: "Synthetic mug",
              sku: "AB-123",
              sourceBlockIds: ["b1"],
            },
            {
              ...extracted.lines[0]!,
              title: "Synthetic cup",
              sku: "HALLUCINATED-999",
              sourceBlockIds: ["b2"],
            },
          ],
        },
        skuDoc,
        "shop.example.test",
      );
      expect(boundLines[0]?.sku).toBe("AB-123");
      expect(boundLines[1]?.sku).toBeUndefined();
    });

    it("uses bookedLineTitle so weighed short titles match booked Expenses", () => {
      const line = {
        ...extracted.lines[0]!,
        title: "Apples",
        quantity: 1.2,
        unit: "lb",
        amount: 4,
      };
      const bookedName = bookedLineTitle(line);
      expect(bookedName).toBe("Apples (1.2 lb)");
      const { boundLines } = resolveEvidenceBindings(
        { ...extracted, lines: [line] },
        undefined,
        "shop.example.test",
      );
      expect(boundLines[0]?.title).toBe(bookedName);
      expect(titlesMatch(boundLines[0]!.title, bookedName)).toBe(true);
    });

    it("preserves the last grouped item block and legend inside the 24k formatEvidenceDoc budget", () => {
      const blocks: BrowserEvidenceDocument["blocks"] = [
        { id: "b0", text: `Boilerplate ${"x".repeat(580)}` },
      ];
      for (let i = 1; i <= 35; i++) {
        blocks.push({
          id: `u${i}`,
          text: `Footer banner ${i} ${"y".repeat(500)}`,
        });
      }
      const links: BrowserEvidenceDocument["links"] = [];
      for (let i = 1; i <= 85; i++) {
        blocks.push({
          id: `b${i}`,
          text: `Synthetic item #${i} $1.00`,
          groupId: `g${i}`,
          linkIds: [`L${i}`],
        });
        links.push({
          id: `L${i}`,
          href: `https://shop.example.test/products/item-${i}`,
          text: `Item ${i} link`,
          groupId: `g${i}`,
        });
      }
      const formatted = formatEvidenceDoc({ blocks, links, images: [] });
      expect(formatted.length).toBeLessThanOrEqual(24_000);
      expect(formatted).toContain("[b85 g=g85] [L85] Synthetic item #85 $1.00");
      expect(formatted).toContain("[L85 g=g85] Item 85 link");
    });

    it("rejects deprecated lineEvidence payloads and collects stagedMediaKeys from top-level and evidenceDoc images", () => {
      const LEGACY_KEY = parseShortcodeFor("image", "IMG-EE34");
      const EVIDENCE_KEY = parseShortcodeFor("image", "IMG-EV22");
      const TOP_KEY = parseShortcodeFor("image", "IMG-TP22");
      expect(
        browserClipInput.safeParse({
          destination: "order",
          pageUrl: "https://shop.example.test/orders/SYN-134",
          title: "Order SYN-134",
          lineEvidence: [
            {
              title: "Legacy widget",
              amount: 10,
              stagedMediaKey: LEGACY_KEY,
            },
          ],
        }).success,
      ).toBe(false);
      const parsed = browserClipInput.safeParse({
        destination: "order",
        pageUrl: "https://shop.example.test/orders/SYN-134",
        title: "Order SYN-134",
        stagedMediaKeys: [TOP_KEY],
        evidenceDoc: {
          blocks: [
            { id: "b1", text: "Synthetic widget $10.00", groupId: "g1" },
          ],
          links: [],
          images: [
            {
              id: "I1",
              url: "https://cdn.example.test/item.jpg",
              groupId: "g1",
              stagedMediaKey: EVIDENCE_KEY,
            },
          ],
        },
      });
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;
      const collected = collectSubmittedStagedMediaKeys(parsed.data);
      expect(collected).toEqual(
        expect.arrayContaining([TOP_KEY, EVIDENCE_KEY]),
      );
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
        repairableGapCount: 0,
        openGaps: [],
      };
      expect(
        decidePreReadOrderRoute({
          intent: "enrich",
          trigger: "manual",
          held: true,
          cues: [],
          fingerprint: "v3:fp1",
          recordedFingerprint: "v3:fp1",
          hasExistingPurchase: true,
          existingState: state,
          hasStagedEvidenceImage: true,
          vendorResolved: true,
          storeKind: "resolved",
        }),
      ).toEqual({
        kind: "hold",
        reasons: ["existing_browser_hold"],
        useTier1Preview: false,
      });
      expect(
        decidePreReadOrderRoute({
          intent: "save",
          trigger: "passive",
          held: false,
          cues: [],
          fingerprint: "v3:fp1",
          recordedFingerprint: "v3:fp1",
          hasExistingPurchase: true,
          existingState: state,
          hasStagedEvidenceImage: true,
          vendorResolved: true,
          storeKind: "resolved",
        }),
      ).toEqual({ kind: "read_to_enrich" });
      // Legacy unprefixed fingerprints are treated as absent so first-visit
      // handling applies instead of looking like a changed receipt.
      expect(
        decidePreReadOrderRoute({
          intent: "save",
          trigger: "passive",
          held: false,
          cues: [],
          fingerprint: "v3:fp1",
          recordedFingerprint: "legacy-unprefixed-v2-hash",
          hasExistingPurchase: true,
          existingState: state,
          hasStagedEvidenceImage: true,
          vendorResolved: true,
          storeKind: "resolved",
        }),
      ).toEqual({ kind: "read_order" });
      expect(
        canFirstVisitEnrich({
          trigger: "passive",
          intent: "save",
          recordedFingerprint: "legacy-unprefixed-v2-hash",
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

    it("keeps bare rows for uncited lines alongside cited evidenceDoc lines", async () => {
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
            {
              title: "Synthetic gadget",
              quantity: 1,
              amount: 10,
            },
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

    it("saves a recipe before its photo, then asks for the photo alone", async () => {
      const page = {
        destination: "recipe" as const,
        pageUrl: "https://recipes.example.test/soup",
        title: "Synthetic Soup",
        coverUrls: ["https://recipes.example.test/soup.jpg"],
      };
      const text = { compactText: "Boil the water." };
      const known = (hasCover: boolean) =>
        vi.fn(async () => ({
          kind: "matched" as const,
          recipe: { shortcode: "RCP-EXST", title: page.title, hasCover },
        }));
      const queued = async (overrides: Partial<ClipPorts>) => {
        const p = ports({
          queueRecipeCover: vi.fn(async () => undefined),
          ...overrides,
        });
        const out = await run(input({ ...page, ...text }), p);
        expect(out.attachedMedia).toEqual([]);
        return { ...p, shortcode: out.entity!.shortcode };
      };

      const created = await queued({});
      expect(created.queueRecipeCover).toHaveBeenCalledExactlyOnceWith({
        recipeShortcode: created.shortcode,
        coverUrls: page.coverUrls,
      });
      // The page's own photo is not fetched while the member waits.
      expect(created.importRecipe).toHaveBeenCalledWith(
        expect.objectContaining({ hasStagedImages: true }),
      );
      const bare = await queued({ findRecipeByUrl: known(false) });
      expect(bare.queueRecipeCover).toHaveBeenCalledTimes(1);
      const covered = await queued({ findRecipeByUrl: known(true) });
      expect(covered.queueRecipeCover).not.toHaveBeenCalled();

      const ask = async (
        added: Awaited<ReturnType<NonNullable<ClipPorts["addRecipeCover"]>>>,
      ) => {
        const p = ports({ addRecipeCover: vi.fn(async () => added) });
        const targetRecipeId = parseShortcodeFor("recipe", "RCP-EXST");
        const out = run(input({ ...page, targetRecipeId }), p);
        await out.catch(() => undefined);
        expect(p.importRecipe).not.toHaveBeenCalled();
        return out;
      };
      expect(await ask({ outcome: "saved", imageId: STAGED })).toMatchObject({
        stage: "updated",
        attachedMedia: [STAGED],
      });
      for (const outcome of ["present", "unsuitable"] as const)
        expect(await ask({ outcome })).toMatchObject({
          attachedMedia: [],
          deduped: true,
        });
      await expect(ask({ outcome: "unfetched" })).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(ask({ outcome: "gone" })).rejects.toMatchObject({
        code: "not_found",
      });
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

    it("keeps server v3 receiptFingerprint stable across relative-time chrome updates", async () => {
      const make = (ago: string) =>
        input({
          orderId: "SYN-1001",
          compactText: "Order #SYN-1001 Total $21.25",
          evidenceDoc: {
            blocks: [
              {
                id: "b1",
                groupId: "g1",
                text: `Synthetic Mug $21.25 Delivered ${ago}`,
              },
            ],
            links: [],
            images: [],
          },
        });
      const first = await receiptFingerprint(make("2 hours ago"), "SYN-1001");
      const second = await receiptFingerprint(make("5 hours ago"), "SYN-1001");
      expect(first).toMatch(/^v3:[a-f0-9]{64}$/u);
      expect(second).toBe(first);
    });

    it("refuses failed enrich reads even when JSON-LD is present instead of silently succeeding", async () => {
      const p = ports({
        orderMemory: vi.fn(async () => ({
          locatedOrderId: "SYN-1001",
          purchase: booked({ missingCoverCount: 1 }),
          ambiguous: false,
          held: false,
          fingerprint: null,
        })),
        extractOrder: vi.fn(async () => null),
      });
      await expect(
        run(
          input({
            intent: "enrich",
            orderId: "SYN-1001",
            compactText: "Order #SYN-1001 Synthetic Widget $12.00 Total $12.00",
            jsonLd: [
              {
                "@type": "Order",
                orderNumber: "SYN-1001",
                priceCurrency: "USD",
                price: "12.00",
                orderedItem: [
                  {
                    "@type": "OrderItem",
                    orderQuantity: 1,
                    orderedItem: {
                      "@type": "Product",
                      name: "Synthetic Widget",
                    },
                    priceSpecification: {
                      "@type": "UnitPriceSpecification",
                      price: "12.00",
                      priceCurrency: "USD",
                    },
                  },
                ],
              },
            ],
            evidenceDoc: {
              blocks: [
                { id: "b1", groupId: "g1", text: "Synthetic Widget $12.00" },
              ],
              links: [],
              images: [
                {
                  id: "I1",
                  groupId: "g1",
                  url: "https://cdn.shop.example.test/w.jpg",
                  stagedMediaKey: parseShortcodeFor("image", "IMG-EV22"),
                },
              ],
            },
          }),
          p,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(p.enrichOrder).not.toHaveBeenCalled();
      expect(p.ingestOrder).not.toHaveBeenCalled();
    });

    it("does not trigger read_to_enrich on passive revisit when only an ungrouped logo image is staged", async () => {
      const clip = input({
        trigger: "passive",
        intent: "save",
        orderId: "SYN-1001",
        compactText: "Order #SYN-1001 Synthetic Widget $12.00 Total $12.00",
        evidenceDoc: {
          blocks: [
            { id: "b1", groupId: "g1", text: "Synthetic Widget $12.00" },
          ],
          links: [],
          images: [
            {
              id: "I1",
              url: "https://cdn.shop.example.test/logo.png",
              stagedMediaKey: parseShortcodeFor("image", "IMG-KG22"),
            },
          ],
        },
      });
      const fp = await receiptFingerprint(clip, "SYN-1001");
      const p = ports({
        orderMemory: vi.fn(async () => ({
          locatedOrderId: "SYN-1001",
          purchase: booked({ missingCoverCount: 1 }),
          ambiguous: false,
          held: false,
          fingerprint: fp,
        })),
      });
      const out = await run(clip, p);
      expect(out.deduped).toBe(true);
      expect(p.extractOrder).not.toHaveBeenCalled();
    });

    it("enforces token boundaries on SKU verification and keeps ungrouped block text ahead of ungrouped links", () => {
      const doc = {
        blocks: [
          {
            id: "b1",
            groupId: "g1",
            text: "Synthetic Kettle $21.25 SKU-42",
          },
        ],
        links: [],
        images: [],
      };
      const fakeDigit = resolveEvidenceBindings(
        {
          ...extracted,
          lines: [
            {
              title: "Synthetic Kettle",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 21.25,
              sku: "2",
              sourceBlockIds: ["b1"],
              productLinkId: null,
              imageId: null,
            },
          ],
        },
        doc,
        "shop.example.test",
      );
      expect(fakeDigit.boundLines[0]?.sku).toBeUndefined();
      const exactSku = resolveEvidenceBindings(
        {
          ...extracted,
          lines: [
            {
              title: "Synthetic Kettle",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 21.25,
              sku: "SKU-42",
              sourceBlockIds: ["b1"],
              productLinkId: null,
              imageId: null,
            },
          ],
        },
        doc,
        "shop.example.test",
      );
      expect(exactSku.boundLines[0]?.sku).toBe("SKU-42");

      // On an ungrouped page, main block text must not be crowded out by ungrouped link labels.
      const ungroupedDoc = {
        blocks: Array.from({ length: 40 }, (_, i) => ({
          id: `b${i + 1}`,
          text: `Receipt line ${i + 1}: ${"x".repeat(400)}`,
        })),
        links: Array.from({ length: 60 }, (_, i) => ({
          id: `L${i + 1}`,
          href: `https://shop.example.test/help/${i + 1}`,
          text: `Footer nav link ${i + 1} ${"y".repeat(250)}`,
        })),
        images: [],
      };
      const formatted = formatEvidenceDoc(ungroupedDoc);
      expect(formatted.length).toBeLessThanOrEqual(24_000);
      expect(formatted).toContain("[b40] Receipt line 40:");
    });
  });
});
