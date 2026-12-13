import {
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  type BrowserClipInput,
} from "@cubby/schemas/browser-companion";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import type { AccountRow } from "../repo/grants";
import { ClipRefusal, handleClip, type ClipPorts } from "./clip-handler";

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
  memberName: "Synthetic member",
  browserPassiveCaptureOverride: null,
  browserQuietBackfillOverride: null,
  browserBackgroundFetchOverride: null,
};

const extracted: BrowserExtractedOrder = {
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
};

const PURCHASE = parseShortcodeFor("purchase", "PUR-AAAA");

function ports(overrides: Partial<ClipPorts> = {}) {
  return {
    extractOrder: vi.fn(async () => extracted),
    extractProduct: vi.fn(async () => null),
    resolveVendor: vi.fn(async () => ({ kind: "resolved" as const, account })),
    ledgerCorroborates: vi.fn(async () => true),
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
    ownsPurchase: vi.fn(async () => true),
    findProduct: vi.fn(async () => null),
    createProduct: vi.fn(async () => ({ shortcode: "PRD-AAAA", name: "x" })),
    importRecipe: vi.fn(async () => ({ shortcode: "REC-AAAA", title: "x" })),
    attachStaged: vi.fn(async ({ uploadId }) => uploadId),
    setCover: vi.fn(async () => undefined),
    approveDomain: vi.fn(async () => true),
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

const run = (
  clip: BrowserClipInput,
  p: ClipPorts,
  settings = DEFAULT_BROWSER_COMPANION_SETTINGS,
) =>
  handleClip(
    { settings, deniedDomains: ["bank.example.test"], ports: p },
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
    expect(p.resolveVendor).not.toHaveBeenCalled();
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
    expect(p.resolveVendor).not.toHaveBeenCalled();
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

  it("holds when the member turned auto-settle off", async () => {
    const p = ports();
    const out = await run(input(), p, {
      ...DEFAULT_BROWSER_COMPANION_SETTINGS,
      aiReceiptAutoSettle: false,
    });
    expect(out).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["auto_settle_disabled"],
    });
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
      resolveVendor: vi.fn(async () => ({ kind: "ambiguous" as const })),
    });
    const out = await run(input(), p);
    expect(out).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["vendor_ambiguous"],
    });
    expect(p.ingestOrder).not.toHaveBeenCalled();
  });

  it("uses the page's JSON-LD order without a model call", async () => {
    const p = ports();
    await run(
      input({
        destination: "auto",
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
    expect(p.extractOrder).not.toHaveBeenCalled();
    expect(p.ingestOrder).toHaveBeenCalledOnce();
  });

  it("refuses a denied domain before reading anything", async () => {
    const p = ports();
    await expect(
      run(input({ pageUrl: "https://www.bank.example.test/statement" }), p),
    ).rejects.toBeInstanceOf(ClipRefusal);
    expect(p.extractOrder).not.toHaveBeenCalled();
    expect(p.approveDomain).not.toHaveBeenCalled();
  });

  it("approves the page's domain only when asked", async () => {
    const p = ports();
    expect((await run(input(), p)).domainApproved).toBe(false);
    expect(p.approveDomain).not.toHaveBeenCalled();
    const out = await run(input({ approveDomain: true }), p);
    expect(out.domainApproved).toBe(true);
    expect(p.approveDomain).toHaveBeenCalledWith(
      "https://shop.example.test/orders/SYN-1001",
    );
  });
});

describe("document clips", () => {
  const STAGED = parseShortcodeFor("image", "IMG-AAAA");

  it("refuses to attach to a Purchase the member does not own", async () => {
    const p = ports({ ownsPurchase: vi.fn(async () => false) });
    await expect(
      run(
        input({
          destination: "document",
          targetPurchaseId: PURCHASE,
          stagedMediaKeys: [STAGED],
        }),
        p,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(p.ownsPurchase).toHaveBeenCalledWith(PURCHASE);
    expect(p.attachStaged).not.toHaveBeenCalled();
  });
});
