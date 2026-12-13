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
  confidence: "high",
  warnings: [],
};

const PURCHASE = parseShortcodeFor("purchase", "PUR-AAAA");

function ports(overrides: Partial<ClipPorts> = {}) {
  return {
    extractOrder: vi.fn(async () => extracted),
    extractProduct: vi.fn(async () => null),
    resolveVendor: vi.fn(async () => ({ kind: "resolved" as const, account })),
    ledgerCorroborates: vi.fn(async () => false),
    ingestOrder: vi.fn(async ({ reviewHold }) => ({
      kind: "ingested" as const,
      purchaseId: reviewHold ? null : "00000000-0000-4000-8000-0000000000cc",
      purchaseShortcode: reviewHold ? null : PURCHASE,
      stage: reviewHold ? ("needs_review" as const) : ("settled" as const),
    })),
    findProduct: vi.fn(async () => null),
    createProduct: vi.fn(async () => ({ shortcode: "PRD-AAAA", name: "x" })),
    importRecipe: vi.fn(async () => ({ shortcode: "REC-AAAA", title: "x" })),
    attachStaged: vi.fn(async ({ uploadId }) => uploadId),
    setCover: vi.fn(async () => undefined),
    saveSettings: vi.fn(async () => undefined),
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
  it("settles a conserved order with a clean printed id", async () => {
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
        reviewHold: null,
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
        reviewHold: expect.stringContaining("sum_mismatch"),
      }),
    );
    expect(p.ledgerCorroborates).not.toHaveBeenCalled();
  });

  it("holds when the member turned auto-settle off", async () => {
    const out = await run(input(), ports(), {
      ...DEFAULT_BROWSER_COMPANION_SETTINGS,
      aiReceiptAutoSettle: false,
    });
    expect(out).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["auto_settle_disabled"],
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
    expect(p.saveSettings).not.toHaveBeenCalled();
  });

  it("approves the page's domain only when asked", async () => {
    const p = ports();
    const out = await run(input({ approveDomain: true }), p);
    expect(out.domainApproved).toBe(true);
    expect(p.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        approvedDomains: expect.arrayContaining(["shop.example.test"]),
      }),
    );
  });
});
