import { scrub_json_ld } from "@cubby/recipebridge/capture";
import {
  browserClipInput,
  type BrowserClipInput,
  type BrowserEvidenceDocument,
} from "@cubby/schemas/browser-companion";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { pagePrice } from "@cubby/schemas/values/page-price";
import { describe, expect, it, vi } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { bookedLineTitle } from "../policy/ai-receipt-extraction";
import { receiptFingerprint } from "../policy/receipt-fingerprint";
import { GrantFenceError } from "../repo/grants";
import type { PurchaseState } from "../repo/purchase-state";
import {
  ClipRefusal,
  collectSubmittedStagedMediaKeys,
  formatEvidenceDoc,
  handleClip,
  replayAliases,
  resolveEvidenceBindings,
  safeImageUrl,
  titlesMatch,
  type ClipOrderMemory,
  type ClipPorts,
  type ClipPurchase,
  type ClipStoreVendor,
} from "./clip-handler";

// Every merchant, order, amount and shortcode here is synthetic.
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
const RUN = parseShortcodeFor("run", "RUN-AAAA");
const VENDOR = parseEntityId("vendor", "00000000-0000-4000-8000-000000000002");

const store: ClipStoreVendor = {
  vendorId: VENDOR,
  vendorShortcode: "VEN-AAAA",
  vendorName: "Synthetic shop",
  domains: ["shop.example.test"],
  vendorIds: [VENDOR],
};

const NO_MEMORY: ClipOrderMemory = {
  locatedOrderId: null,
  purchase: null,
  ambiguous: false,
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
  vendorId: VENDOR,
  state: state(patch),
});

function ports(overrides: Partial<ClipPorts> = {}) {
  return {
    extractProduct: vi.fn(async () => null),
    resolveStore: vi.fn(async () => ({
      kind: "resolved" as const,
      vendor: store,
    })),
    orderMemory: vi.fn(async (): Promise<ClipOrderMemory> => NO_MEMORY),
    findHold: vi.fn(async () => false),
    startOrderRun: vi.fn<ClipPorts["startOrderRun"]>(async () => RUN),
    readPurchase: vi.fn(async (): Promise<ClipPurchase | null> => null),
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

const run = (clip: BrowserClipInput, p: ClipPorts) => handleClip(p, clip);

describe("order clips", () => {
  const STAGED = parseShortcodeFor("image", "IMG-BBBB");
  const known = (patch: Partial<ClipOrderMemory> = {}) => ({
    orderMemory: vi.fn(async () => ({
      ...NO_MEMORY,
      purchase: booked(),
      ...patch,
    })),
  });
  const visited = async (clip: BrowserClipInput) => ({
    fingerprint: await receiptFingerprint(clip, "SYN-1001", ""),
  });

  it.each(["itemize", "enrich"] as const)(
    "honors auto order intent %s when the classifier sees a Product",
    async (intent) => {
      const p = ports({
        ...(intent === "enrich" ? known() : {}),
        classifyPage: vi.fn(async () => ({
          pageKind: "product" as const,
          confidence: 0.99,
        })),
      });
      const out = await run(
        input({ destination: "auto", intent, orderId: "SYN-1001" }),
        p,
      );
      expect(out.destination).toBe("order");
      expect(p.createProduct).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["passive", "passive"],
    ["manual", "member"],
    [undefined, "member"],
  ] as const)(
    "hands a new order from a %s visit to a Run as %s without inline product extraction",
    async (trigger, authority) => {
      const classifyPage = vi.fn(async () => ({
        pageKind: "order_receipt" as const,
        confidence: 0.95,
      }));
      const p = ports({ classifyPage });
      const clip = input({ trigger, orderId: "SYN-1001" });
      expect(await run(clip, p)).toMatchObject({
        destination: "order",
        stage: "captured",
        entity: null,
        reviewReasons: [],
        attachedMedia: [],
        runShortcode: RUN,
      });
      expect(p.startOrderRun).toHaveBeenCalledExactlyOnceWith({
        clip: expect.objectContaining({ pageUrl: clip.pageUrl }),
        authority,
        // The Run and order memory name one visit alike.
        fingerprint: (await receiptFingerprint(clip, "SYN-1001", "")).slice(3),
        purchaseShortcodes: [],
      });
      expect(p.extractProduct).not.toHaveBeenCalled();
      expect(classifyPage).toHaveBeenCalledTimes(1);
    },
  );

  it("names a known Purchase it found, but lets the Run change only a picked one", async () => {
    const found = ports(known());
    expect(await run(input({ orderId: "SYN-1001" }), found)).toMatchObject({
      stage: "captured",
      entity: { kind: "purchase", shortcode: PURCHASE },
    });
    expect(found.startOrderRun).toHaveBeenCalledWith(
      expect.objectContaining({ purchaseShortcodes: [] }),
    );

    const picked = ports({ readPurchase: vi.fn(async () => booked()) });
    const clip = input({
      targetPurchaseId: PURCHASE,
      stagedMediaKeys: [STAGED],
    });
    for (const [trigger, purchaseShortcodes, attachedMedia] of [
      ["manual", [PURCHASE], [STAGED]],
      ["passive", [], []],
    ] as const) {
      const out = await run({ ...clip, trigger }, picked);
      expect(out).toMatchObject({ runShortcode: RUN, attachedMedia });
      expect(picked.startOrderRun).toHaveBeenLastCalledWith(
        expect.objectContaining({ purchaseShortcodes }),
      );
    }
    expect(picked.attachStaged).toHaveBeenCalledOnce();
  });

  it("attaches nothing to a picked Purchase when no Run could start", async () => {
    const p = ports({
      readPurchase: vi.fn(async () => booked()),
      startOrderRun: vi.fn(async () => {
        throw new ClipRefusal("conflict", "Cubby can't use this page.");
      }),
    });
    await expect(
      run(input({ targetPurchaseId: PURCHASE, stagedMediaKeys: [STAGED] }), p),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(p.attachStaged).not.toHaveBeenCalled();
  });

  it("answers an unchanged passive visit without a Run, also when covers are missing", async () => {
    const clip = input({ trigger: "passive", orderId: "SYN-1001" });
    const p = ports(known(await visited(clip)));
    expect(await run(clip, p)).toMatchObject({
      deduped: true,
      stage: "settled",
      entity: { kind: "purchase", shortcode: PURCHASE },
    });
    expect(p.startOrderRun).not.toHaveBeenCalled();

    // The browser's own hash is never what decides.
    const hash = "a".repeat(64);
    expect(await run({ ...clip, receiptFingerprint: hash }, p)).toMatchObject({
      deduped: true,
    });

    // The member asked again, or the page says something new.
    await run({ ...clip, trigger: "manual" }, p);
    await run(
      { ...clip, compactText: `${clip.compactText} Refund issued $10.00` },
      p,
    );
    expect(p.startOrderRun).toHaveBeenCalledTimes(2);
  });

  it("reads again when only a legacy fingerprint was recorded", async () => {
    const p = ports(known({ fingerprint: "0".repeat(64) }));
    const out = await run(
      input({ trigger: "passive", orderId: "SYN-1001" }),
      p,
    );
    expect(out.deduped).toBe(false);
    expect(p.startOrderRun).toHaveBeenCalledOnce();
  });

  it("tells two numberless pages with the same facts apart by address", async () => {
    const p = ports();
    const visit = async (path: string) => {
      await run(
        input({
          pageUrl: `https://shop.example.test/view/${path}`,
          compactText: "Synthetic widget Total $12.50",
        }),
        p,
      );
      return vi.mocked(p.startOrderRun).mock.lastCall![0].fingerprint;
    };
    const first = await visit("a");
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(await visit("a")).toBe(first);
    expect(await visit("b")).not.toBe(first);
  });

  it.each(["passive", "manual"] as const)(
    "holds a %s visit to an unknown or ambiguous store without a Run",
    async (trigger) => {
      for (const kind of ["unknown", "ambiguous"] as const) {
        const p = ports({ resolveStore: vi.fn(async () => ({ kind })) });
        expect(await run(input({ trigger }), p)).toMatchObject({
          stage: "needs_review",
          entity: null,
          reviewReasons: [`vendor_${kind}`],
        });
        expect(p.orderMemory).not.toHaveBeenCalled();
        expect(p.startOrderRun).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["the browser's number", { orderId: "SYN-9999" }],
    ["a second Order node", {}],
    ["a node inside @graph", { graph: true }],
  ])(
    "holds a page naming two orders by %s",
    async (_, { orderId, graph }: { orderId?: string; graph?: boolean }) => {
      const nodes: NonNullable<BrowserClipInput["jsonLd"]> = [
        { "@type": "Order", orderNumber: "SYN-1001" },
        ...(orderId
          ? []
          : [{ "@type": "Order", confirmationNumber: "SYN-4004" }]),
      ];
      const p = ports();
      const out = await run(
        input({ orderId, jsonLd: graph ? [{ "@graph": nodes }] : nodes }),
        p,
      );
      expect(out.stage).toBe("needs_review");
      expect(out.reviewReasons).toEqual([
        "identity_mismatch",
        ...(orderId ? [] : ["order_identity_conflict"]),
      ]);
      expect(p.orderMemory).not.toHaveBeenCalled();
      expect(p.startOrderRun).not.toHaveBeenCalled();
    },
  );

  it("shows what the markup of a held order prints", async () => {
    const p = ports({ findHold: vi.fn(async () => true) });
    const out = await run(
      input({
        destination: "auto",
        jsonLd: [
          {
            "@type": "Order",
            orderNumber: "SYN-1001",
            orderDate: "2026-02-01T10:00:00Z",
            seller: { name: "Synthetic shop" },
            totalPaymentDue: { price: "12.50", priceCurrency: "USD" },
            acceptedOffer: [
              {
                price: "5.00",
                eligibleQuantity: 2,
                itemOffered: { name: "x" },
              },
              { itemOffered: { name: "Unpriced" } },
            ],
          },
        ],
      }),
      p,
    );
    expect(p.findHold).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: "SYN-1001", orderedAt: "2026-02-01" }),
    );
    expect(out).toMatchObject({
      destination: "order",
      reviewReasons: ["existing_browser_hold"],
      preview: {
        summary: expect.stringMatching(
          /^Synthetic shop #SYN-1001 · \$12\.50\. /u,
        ),
        lines: [
          { title: "x", quantity: 2, amount: 10 },
          { title: "Unpriced", quantity: 1, amount: null },
        ],
        total: 12.5,
      },
    });
  });

  it("holds a recorded address that now shows another order", async () => {
    const p = ports(known({ locatedOrderId: "SYN-2002" }));
    expect(await run(input({ orderId: "SYN-1001" }), p)).toMatchObject({
      reviewReasons: ["identity_mismatch"],
    });
    expect(p.startOrderRun).not.toHaveBeenCalled();
  });

  it("finds an order by its opaque address and accepts its own Purchase as target", async () => {
    const locator = "https://shop.example.test/account/orders/5550001234567";
    const p = ports({
      ...known({ purchase: null, locatedOrderId: "#501234" }),
      readPurchase: vi.fn(async () => ({ ...booked(), orderId: "501234" })),
    });
    const clip = input({
      pageUrl: locator,
      orderLocatorUrl: locator,
      targetPurchaseId: PURCHASE,
    });
    expect(await run(clip, p)).toMatchObject({ runShortcode: RUN });
    expect(p.orderMemory).toHaveBeenCalledWith(
      expect.objectContaining({ urls: expect.arrayContaining([locator]) }),
    );
  });

  it.each<[string, string, ClipPurchase | null]>([
    ["is not the member's", "not_found", null],
    [
      "belongs to another store",
      "conflict",
      { ...booked(), vendorId: "00000000-0000-4000-8000-0000000000ff" },
    ],
    ["is of another order", "conflict", { ...booked(), orderId: "SYN-2002" }],
  ])("refuses a target that %s before a Run", async (_, code, target) => {
    const p = ports({ readPurchase: vi.fn(async () => target) });
    await expect(
      run(input({ orderId: "SYN-1001", targetPurchaseId: PURCHASE }), p),
    ).rejects.toMatchObject({ code });
    expect(p.startOrderRun).not.toHaveBeenCalled();
  });

  describe("a held receipt", () => {
    it("answers every visit by its aliases, before a Run or an enrichment", async () => {
      const canonicalUrl = "https://shop.example.test/orders/canonical";
      const orderLocatorUrl = "https://shop.example.test/orders/5550001";
      const findHold = vi.fn(async () => true);
      const p = ports({ ...known(), findHold });
      for (const intent of ["save", "enrich"] as const)
        expect(
          await run(
            input({
              intent,
              orderId: "SYN-1001",
              canonicalUrl,
              orderLocatorUrl,
            }),
            p,
          ),
        ).toMatchObject({
          stage: "needs_review",
          entity: null,
          reviewReasons: ["existing_browser_hold"],
        });
      expect(findHold).toHaveBeenCalledWith({
        vendorIds: store.vendorIds,
        orderId: "SYN-1001",
        orderedAt: null,
        aliases: await replayAliases(
          [input().pageUrl, canonicalUrl, orderLocatorUrl],
          ["SYN-1001"],
        ),
        reasons: [],
      });
      expect(p.startOrderRun).not.toHaveBeenCalled();
    });

    it("dedupes an unchanged passive visit to a held receipt, and manual revisits stay held", async () => {
      const clip = input({ trigger: "passive", orderId: "SYN-1001" });
      const findHold = vi.fn(async () => true);
      const visit = await visited(clip);
      const p = ports({
        ...known({ purchase: null, ...visit }),
        findHold,
      });
      expect(await run(clip, p)).toMatchObject({
        stage: "needs_review",
        entity: null,
        deduped: true,
        reviewReasons: ["existing_browser_hold"],
      });
      expect(await run({ ...clip, trigger: "manual" }, p)).toMatchObject({
        stage: "needs_review",
        entity: null,
        deduped: false,
        reviewReasons: ["existing_browser_hold"],
      });
      const withPurchase = ports({ ...known(visit), findHold });
      expect(await run(clip, withPurchase)).toMatchObject({
        stage: "needs_review",
        entity: { kind: "purchase", shortcode: PURCHASE },
        deduped: true,
        reviewReasons: ["existing_browser_hold"],
      });
      expect(findHold).toHaveBeenCalledTimes(3);
      expect(p.startOrderRun).not.toHaveBeenCalled();
      expect(withPurchase.startOrderRun).not.toHaveBeenCalled();
    });

    it.each([
      ["Refund issued $5.00", ["refund_present"]],
      ["Refund policy: 30 days", []],
      ["Gift card applied", []],
    ])("gains only a refund the page prints: %s", async (line, reasons) => {
      const findHold = vi.fn(async () => true);
      await run(
        input({
          orderId: "SYN-1001",
          compactText: `${input().compactText} ${line}`,
        }),
        ports({ findHold }),
      );
      expect(findHold).toHaveBeenCalledWith(
        expect.objectContaining({ reasons }),
      );
    });
  });

  describe("enrichment", () => {
    it("starts a Run for an itemized order alone", async () => {
      const p = ports(known());
      const clip = input({ intent: "enrich", orderId: "SYN-1001" });
      expect(await run(clip, p)).toMatchObject({
        intent: "enrich",
        stage: "captured",
        entity: { shortcode: PURCHASE },
        runShortcode: RUN,
      });
      for (const over of [
        ports(),
        ports(known({ purchase: booked({ itemized: false }) })),
        ports({
          ...known(),
          resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        }),
      ]) {
        await expect(run(clip, over)).rejects.toMatchObject({
          code: "not_found",
        });
        expect(over.startOrderRun).not.toHaveBeenCalled();
      }
    });

    it("attaches a picked file to its picked Purchase at once, also at an unknown store", async () => {
      const p = ports({
        readPurchase: vi.fn(async () => booked()),
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
      });
      const out = await run(
        input({
          intent: "enrich",
          trigger: "manual",
          targetPurchaseId: PURCHASE,
          stagedMediaKeys: [STAGED],
        }),
        p,
      );
      expect(out).toMatchObject({
        stage: "attached",
        attachedMedia: [STAGED],
        entity: { shortcode: PURCHASE },
      });
      expect(p.startOrderRun).not.toHaveBeenCalled();
    });
  });
});

describe("safeImageUrl", () => {
  it.each([
    "http://images.example.test/a.jpg",
    "https://images.example.test:8443/a.jpg",
    "https://localhost/a.jpg",
    "https://static.localhost/a.jpg",
    "https://printer.local/a.jpg",
    "https://photos.internal/a.jpg",
    "https://nas.lan/a.jpg",
    "https://127.0.0.1/a.jpg",
    "https://10.0.0.8/a.jpg",
    "https://172.16.0.8/a.jpg",
    "https://192.168.1.20/a.jpg",
    "https://169.254.169.254/a.jpg",
    "https://2130706433/a.jpg",
    "https://8.8.8.8/a.jpg",
    "https://[::1]/a.jpg",
    "https://[fd00::1]/a.jpg",
  ])("refuses %s", (url) => {
    expect(safeImageUrl(url)).toBeNull();
  });

  it("keeps a picture on any public host", () => {
    const url = "https://cdn.other.test/a.jpg";
    expect(safeImageUrl(url)).toBe(url);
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
});

describe("round 2 containment", () => {
  const STAGED = parseShortcodeFor("image", "IMG-DDDD");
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
  });

  describe("enrichment image hosts", () => {
    it("keeps public CDN thumbnails and clean store links while dropping tracking-query, off-store, private, and denied hosts", () => {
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
          {
            id: "b8",
            text: "Synthetic tracked",
            groupId: "g8",
            linkIds: ["L8"],
            imageIds: ["I8"],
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
          {
            id: "L8",
            href: "https://shop.example.test/p/tracked?utm_source=mail",
            groupId: "g8",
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
            url: "https://192.168.1.20/thing.jpg",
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
          {
            id: "I8",
            url: "https://cdn.other.test/tracked.jpg",
            groupId: "g8",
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
            baseLine("Synthetic tracked", "b8", "L8", "I8"),
          ],
        },
        docWithHosts,
        "shop.example.test",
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
        {
          title: "Synthetic tracked",
          imageUrl: "https://cdn.other.test/tracked.jpg",
        },
      ]);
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
            title: "Synthetic widget",
            amount: 10,
            sourceBlockIds: ["b1"],
            productLinkId: "L2",
            imageId: "I2",
          },
          {
            ...extracted.lines[0]!,
            title: "Synthetic widget",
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

    describe("a row's own item", () => {
      const KETTLE = "Synthetic kettle";
      const LAMP = "Synthetic lamp";
      const row = (at: number, text: string, groupId = `g${at}`) => ({
        id: `b${at}`,
        text,
        groupId,
        linkIds: [`L${at}`],
        imageIds: [`I${at}`],
      });
      const page = (
        blocks: BrowserEvidenceDocument["blocks"],
      ): BrowserEvidenceDocument => ({
        blocks,
        links: [1, 2].map((at) => ({
          id: `L${at}`,
          href: `https://shop.example.test/products/${at}`,
        })),
        images: [IMG1, IMG2].map((stagedMediaKey, at) => ({
          id: `I${at + 1}`,
          url: `https://cdn.example.test/${at + 1}.jpg`,
          stagedMediaKey,
        })),
      });
      const item = (title: string, at: number, amount: number | null = 10) => ({
        ...extracted.lines[0]!,
        title,
        amount,
        sku: `SKU-${at}`,
        sourceBlockIds: [`b${at}`],
        productLinkId: `L${at}`,
        imageId: `I${at}`,
      });
      const bind = (
        blocks: BrowserEvidenceDocument["blocks"],
        lines: BrowserExtractedOrder["lines"],
      ) =>
        resolveEvidenceBindings(
          { ...extracted, lines },
          page(blocks),
          "shop.example.test",
        );
      /** Which row's link, photo, staged photo and SKU each line got. */
      const boundRows = (...args: Parameters<typeof bind>) =>
        bind(...args).boundLines.map(
          ({ productUrl, imageUrl, stagedMediaKey, sku }) => [
            productUrl?.at(-1),
            imageUrl?.at(-5),
            stagedMediaKey && String([IMG1, IMG2].indexOf(stagedMediaKey) + 1),
            sku?.at(-1),
          ],
        );
      const all = (at: string) => [at, at, at, at];
      const none = [undefined, undefined, undefined, undefined];
      const rows = [
        row(1, `${KETTLE} $10.00 SKU-1`),
        row(2, `${LAMP} $10.00 SKU-2`),
      ];

      it("binds everything of the row that prints the line", () => {
        expect(boundRows(rows, [item(KETTLE, 1), item(LAMP, 2)])).toEqual([
          all("1"),
          all("2"),
        ]);
      });

      it("binds nothing when a reader swaps two rows of one price", () => {
        const swapped = [item(KETTLE, 2), item(LAMP, 1)];
        expect(boundRows(rows, swapped)).toEqual([none, none]);
        expect(bind(rows, swapped).lineLinks.size).toBe(0);
      });

      it("binds no link of one item to another in the same group", () => {
        const grouped = rows.map((one) => ({ ...one, groupId: "g1" }));
        const swapped = [
          { ...item(KETTLE, 1), productLinkId: "L2", imageId: "I2" },
          item(LAMP, 2),
        ];
        expect(boundRows(grouped, swapped)).toEqual([
          [undefined, undefined, undefined, "1"],
          all("2"),
        ]);
      });

      it("tells an item from one whose title only starts the same", () => {
        const blocks = [
          row(1, "Pine mug $10.00 SKU-1"),
          row(2, "Pine mug rack Pine mug rack $10.00 SKU-2"),
        ];
        expect(
          boundRows(blocks, [item("Pine mug", 1), item("Pine mug rack", 2)]),
        ).toEqual([all("1"), all("2")]);
        expect(
          boundRows(blocks, [item("Pine mug", 2), item("Pine mug rack", 1)]),
        ).toEqual([none, none]);
      });

      it("binds nothing of a row that prints two items", () => {
        expect(
          boundRows(
            [row(1, `${KETTLE} $10.00\n${LAMP} $10.00`)],
            [item(KETTLE, 1), item(LAMP, 1)],
          ),
        ).toEqual([none, none]);
      });

      it.each([
        ["$10.00", "$1,012.00"],
        ["USD 10", "USD 1,012"],
        ["10 USD", "1,012 USD"],
      ])(
        "distinguishes namesakes priced %s and %s even when only one was bought",
        (cheap, dear) => {
          const blocks = [
            row(1, `Synthetic mug Red ${cheap} SKU-1`),
            row(2, `Synthetic mug Blue ${dear} SKU-2`),
          ];
          const mug = (at: number, amount: number) =>
            item("Synthetic mug", at, amount);
          expect(boundRows(blocks, [mug(1, 10), mug(2, 1012)])).toEqual([
            all("1"),
            all("2"),
          ]);
          expect(boundRows(blocks, [mug(2, 10), mug(1, 1012)])).toEqual([
            none,
            none,
          ]);
          expect(boundRows(blocks, [mug(2, 1012)])).toEqual([all("2")]);
          expect(bind(blocks, [mug(1, 1012)]).rowTexts.size).toBe(0);
          expect(boundRows(blocks, [mug(1, 1012)])).toEqual([none]);
        },
      );

      it.each([
        ["USD 1,299.", 1299],
        ["USD 1,234.5", 1234.5],
      ] as const)("keeps %s off the one-dollar namesake", (price, amount) => {
        const blocks = [row(1, `Crew tee Navy ${price} SKU-1`)];
        expect(
          boundRows(blocks, [
            item("Crew tee", 1, 1),
            item("Crew tee", 1, amount),
          ]),
        ).toEqual([none, all("1")]);
      });

      it("keeps a currency label separate from adjacent measurements", () => {
        const blocks = [
          row(1, "Trail mix Currency: USD\n1.5 lb SKU-1"),
          row(2, "Running shoe Size: 9.5\nUSD $20.00 SKU-2"),
        ];
        expect(
          boundRows(blocks, [
            item("Trail mix", 1, 1.5),
            item("Trail mix", 1, 4),
            item("Running shoe", 2, 20),
            item("Running shoe", 2, 40),
          ]),
        ).toEqual([none, none, all("2"), none]);
      });

      it("keeps the total beside a dollar-marked unit price when checking namesakes", () => {
        const lines = [
          { ...item("Crew tee", 1, 20), quantity: 2, unitPrice: 10 },
          item("Crew tee", 1, 10),
        ];
        for (const total of ["20 USD", "20.00 USD", "USD 20", "$20 USD"])
          for (const each of ["$10", "$10.00"])
            for (const gap of [" ", "\n"]) {
              const blocks = [
                row(
                  1,
                  `Crew tee Navy Line total ${total}${gap}${each} each SKU-1`,
                ),
              ];
              expect(boundRows(blocks, lines)).toEqual([none, none]);
            }
      });

      it("never chooses a namesake by its percentage off", () => {
        const blocks = [row(1, "Crew tee Navy Currency: USD\n20% off SKU-1")];
        expect(
          boundRows(blocks, [item("Crew tee", 1, 20), item("Crew tee", 1, 40)]),
        ).toEqual([none, none]);
      });

      it.each([
        ["Was $20.00 Now $10.00", 20],
        ["Size: 10.00 USD 20.00", 10],
        ["Size: 10.00 USD 20", 10],
        ["USD 10–20", 10],
        ["10 – 20 USD", 20],
        ["Was USD 20 Now USD 10", 20],
        ["Was $20.00 Now USD 10", 20],
      ] as const)("withholds the entire ambiguous row %s", (prices, amount) => {
        const blocks = [
          row(1, `Crew tee Navy ${prices} SKU-1`),
          row(2, `Crew tee Red $${amount}.00 SKU-2`),
        ];
        const lines = [item("Crew tee", 1, amount)];
        expect(bind(blocks, lines).rowTexts.size).toBe(0);
        expect(boundRows(blocks, lines)).toEqual([none]);
      });

      it("does not turn the size before a USD price into another price", () => {
        const blocks = [
          row(1, "Crew tee Navy Size: 10 USD 20.00 SKU-1"),
          row(2, "Crew tee Red USD 10.00 SKU-2"),
        ];
        const tee = (at: number, amount: number) =>
          item("Crew tee", at, amount);
        expect(boundRows(blocks, [tee(1, 10)])).toEqual([none]);
        expect(boundRows(blocks, [tee(1, 20), tee(2, 10)])).toEqual([
          all("1"),
          all("2"),
        ]);
      });

      it("never mistakes a count or SKU for a row price", () => {
        const tee = (at: number) => [item("Crew tee", at, 20)];
        expect(
          boundRows([row(1, "Crew tee Black Qty: 2 204518 SKU-1")], tee(1)),
        ).toEqual([all("1")]);
        const cheaper = [
          row(3, "Crew tee Size 20 USD 10 SKU-3"),
          row(1, "Crew tee Navy USD 10 Qty: 20 SKU 20 SKU-1"),
          row(2, "Crew tee Navy $10.00 USD 20 SKU-2"),
        ];
        expect(boundRows(cheaper, tee(1))).toEqual([none]);
        expect(boundRows(cheaper, tee(2))).toEqual([none]);
        expect(boundRows(cheaper, tee(3))).toEqual([none]);
        // No column or currency tells a count or a code from a price.
        for (const [left, right] of [
          ["Qty: 10", "SKU 20"],
          ["1 10", "1 20"],
        ])
          expect(
            boundRows(
              [
                row(1, "Synthetic mug Red " + left),
                row(2, "Synthetic mug Blue " + right),
              ],
              [item("Synthetic mug", 1, 10), item("Synthetic mug", 2, 20)],
            ),
          ).toEqual([none, none]);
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
      const { lineLinks, boundLines } = resolveEvidenceBindings(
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
      // The receipt keeps what was bound, and never the reader's own word.
      expect([...lineLinks]).toEqual([[0, { sku: "AB-123" }]]);
    });

    it.each([
      ["its count", "2", undefined],
      ["its price", "1012", undefined],
      ["its price as printed", "$1,012.00", undefined],
      ["a part of its price", "50", undefined],
      ["its own number", "204518", "204518"],
      ["a short code", "407", "407"],
    ])("binds a bare number that is %s as SKU %s: %s", (_, sku, bound) => {
      const { lineLinks, boundLines, rowTexts } = resolveEvidenceBindings(
        {
          ...extracted,
          lines: [
            {
              ...extracted.lines[0]!,
              title: "Synthetic mug",
              quantity: 2,
              unitPrice: 5.5,
              amount: 1012,
              sku,
              sourceBlockIds: ["b1"],
            },
          ],
        },
        {
          blocks: [
            {
              id: "b1",
              text: "Synthetic mug 204518 407 Qty: 2 $5.50 $1012.00 or $1,012.00",
              groupId: "g1",
            },
          ],
          links: [],
          images: [],
        },
        "shop.example.test",
      );
      expect(rowTexts.get(0)).toContain("Synthetic mug 204518 407");
      expect(boundLines[0]?.sku).toBe(bound);
      expect(lineLinks.get(0)?.sku).toBe(bound);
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
      expect(boundLines[0]).toMatchObject({
        title: bookedName,
        quantity: 1.2,
        measured: true,
      });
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
        vendorId: VENDOR,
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
          vendorId: VENDOR,
          sourceUrl: "https://www.amazon.com/dp/B0SYNTEST1",
        }),
      );
    });

    it("passes vendorId when the store resolves, and saves no price for a 0, invalid or foreign one", async () => {
      const pResolved = ports({
        extractProduct: vi.fn(async () => ({
          title: "Synthetic Free Sample",
          brand: "Acme",
          variant: null,
          price: 0,
          currency: "USD",
          identifiers: [],
          confidence: "high" as const,
        })),
      });
      await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/products/free-sample",
          title: "Synthetic Free Sample",
        }),
        pResolved,
      );
      expect(pResolved.createProduct).toHaveBeenCalledWith({
        name: "Synthetic Free Sample",
        price: null,
        vendorId: VENDOR,
        asin: null,
        sourceUrl: "https://shop.example.test/products/free-sample",
      });

      const pUnresolved = ports({
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        extractProduct: vi.fn(async () => ({
          title: "Synthetic Kettle",
          brand: null,
          variant: null,
          price: 29.99,
          currency: "USD",
          identifiers: [],
          confidence: "high" as const,
        })),
      });
      await run(
        input({
          destination: "product",
          pageUrl: "https://unknown.example.test/items/kettle",
          title: "Synthetic Kettle",
        }),
        pUnresolved,
      );
      expect(pUnresolved.createProduct).toHaveBeenCalledWith({
        name: "Synthetic Kettle",
        price: 29.99,
        vendorId: null,
        asin: null,
        sourceUrl: "https://unknown.example.test/items/kettle",
      });

      const pFailing = ports({
        recordProductPrice: vi.fn(async () => {
          throw new Error("synthetic write failure");
        }),
      });
      const kept = await run(
        input({
          destination: "product",
          pageUrl: "https://shop.example.test/products/shirt",
          title: "Synthetic Shirt",
          targetProductId: parseShortcodeFor("product", "PRD-SHRT"),
          intent: "enrich",
          stagedMediaKeys: [parseShortcodeFor("image", "IMG-SHRT")],
          jsonLd: [
            {
              "@type": "Product",
              name: "Synthetic Shirt",
              offers: ["19.00", "39.00"].map((price) => ({
                "@type": "Offer",
                price,
                priceCurrency: "USD",
              })),
            },
          ],
        }),
        pFailing,
      );
      expect(kept.stage).toBe("updated");
      expect(kept.preview?.summary).toContain("Price could not be saved");
      expect(pFailing.attachStaged).toHaveBeenCalledOnce();

      for (const [badPrice, currency] of [
        [-5, "USD"],
        [-0.001, "USD"],
        [0.004, "USD"],
        [Number.NaN, "USD"],
        [Number.POSITIVE_INFINITY, "USD"],
        [1500, "JPY"],
      ] as const) {
        const pBad = ports({
          extractProduct: vi.fn(async () => ({
            title: "Synthetic Mug",
            brand: null,
            variant: null,
            price: badPrice,
            currency,
            identifiers: [],
            confidence: "high" as const,
          })),
        });
        await run(
          input({
            destination: "product",
            pageUrl: "https://shop.example.test/products/mug",
            title: "Synthetic Mug",
          }),
          pBad,
        );
        expect(pBad.createProduct).toHaveBeenCalledWith({
          name: "Synthetic Mug",
          price: null,
          vendorId: VENDOR,
          asin: null,
          sourceUrl: "https://shop.example.test/products/mug",
        });
      }
    });

    describe("single-source product pricing rule", () => {
      const readerOf = (
        patch: Partial<
          NonNullable<Awaited<ReturnType<ClipPorts["extractProduct"]>>>
        >,
      ) =>
        vi.fn(async () => ({
          title: "Synthetic Shirt",
          brand: null,
          variant: null,
          price: 39,
          currency: "USD",
          identifiers: [],
          confidence: "high" as const,
          ...patch,
        }));

      const silentTotePage = {
        destination: "product" as const,
        pageUrl: "https://shop.example.test/products/tote",
        title: "Synthetic Canvas Tote",
        compactText: "Synthetic Canvas Tote $39",
        jsonLd: [
          {
            "@type": "Product",
            name: "Synthetic Canvas Tote",
            description: "Heavy cotton tote",
            brand: { "@type": "Brand", name: "Acme" },
            url: "https://shop.example.test/products/tote",
          },
        ],
      };

      const unclearMarkupCases: Array<
        [
          string,
          NonNullable<BrowserClipInput["jsonLd"]>,
          Parameters<typeof readerOf>[0],
        ]
      > = [
        [
          "case a: unpriced lamp + priced bulb",
          [
            { "@type": "Product", name: "Synthetic Lamp" },
            {
              "@type": "Product",
              name: "Synthetic Bulb",
              offers: { "@type": "Offer", price: "7.00", priceCurrency: "USD" },
            },
          ],
          { title: "Synthetic Lamp", price: 7 },
        ],
        [
          "case c: AggregateOffer JPY + currency-less child",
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
          { title: "Synthetic Kettle", price: 2500 },
        ],
        [
          "case d: direct price + foreign priceSpecification currency",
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
          { title: "Synthetic Mug", price: 19 },
        ],
        [
          "case e: untitled Product with foreign markup",
          [
            {
              "@type": "Product",
              offers: {
                "@type": "Offer",
                price: "2500",
                priceCurrency: "JPY",
              },
            },
          ],
          { title: "Synthetic Teapot", price: 25 },
        ],
      ];

      it.each(unclearMarkupCases)(
        "saves no price and ignores reader for %s",
        async (label, jsonLd, readerPatch) => {
          const p = ports({ extractProduct: readerOf(readerPatch) });
          await run(
            input({
              destination: "product",
              pageUrl: "https://shop.example.test/products/case",
              title: label,
              jsonLd,
            }),
            p,
          );
          expect(p.createProduct).toHaveBeenCalledWith(
            expect.objectContaining({ price: null }),
          );
        },
      );

      it("case b: automatic match never records a price or reads silent markup, for reader or stated markup", async () => {
        const record = vi.fn(async () => "added" as const);
        for (const [jsonLd, expectReader] of [
          [undefined, true],
          [
            [
              {
                "@type": "Product",
                name: "Synthetic Shirt",
                offers: {
                  "@type": "Offer",
                  price: "39.00",
                  priceCurrency: "USD",
                },
              },
            ],
            false,
          ],
          [
            [
              {
                "@type": "Product",
                name: "Synthetic Shirt",
              },
            ],
            false,
          ],
        ] as Array<[BrowserClipInput["jsonLd"], boolean]>) {
          record.mockClear();
          const extractProduct = readerOf({
            title: "Synthetic Shirt",
            variant: "Large",
            price: 39,
            identifiers: [{ kind: "sku", value: "SHIRT-L" }],
          });
          const p = ports({
            findProduct: vi.fn(async () => ({
              shortcode: "PRD-SMAL",
              name: "Synthetic Shirt — Small",
            })),
            extractProduct,
            recordProductPrice: record,
          });
          const out = await run(
            input({
              destination: "product",
              pageUrl: "https://shop.example.test/products/shirt",
              title: "Synthetic Shirt",
              compactText: "Synthetic Shirt Large $39",
              ...(jsonLd ? { jsonLd } : {}),
            }),
            p,
          );
          expect(out.stage).toBe("updated");
          expect(record).not.toHaveBeenCalled();
          expect(out.preview?.summary).not.toContain("Price");
          expect(extractProduct).toHaveBeenCalledTimes(expectReader ? 1 : 0);
        }
      });

      it("case f: drops extracted prices that round to $0", async () => {
        const p = ports({
          extractProduct: readerOf({
            title: "Synthetic Washer",
            price: 0.004,
          }),
        });
        await run(
          input({
            destination: "product",
            pageUrl: "https://shop.example.test/products/washer",
            title: "Synthetic Washer",
          }),
          p,
        );
        expect(p.createProduct).toHaveBeenCalledWith(
          expect.objectContaining({ price: null }),
        );
      });

      it("case h: rethrows GrantFenceError from recordMatchedPrice", async () => {
        const p = ports({
          recordProductPrice: vi.fn(async () => {
            throw new GrantFenceError("grant_revoked");
          }),
        });
        await expect(
          run(
            input({
              ...silentTotePage,
              targetProductId: parseShortcodeFor("product", "PRD-T2TE"),
              intent: "enrich",
            }),
            p,
          ),
        ).rejects.toBeInstanceOf(GrantFenceError);
      });

      it("saves $39 on silent single-Product markup for new and targeted Products when reader agrees, and refuses when it disagrees", async () => {
        const pNew = ports({
          extractProduct: readerOf({
            title: "Synthetic Canvas Tote",
            brand: "Acme",
            price: 39,
          }),
        });
        await run(input(silentTotePage), pNew);
        expect(pNew.createProduct).toHaveBeenCalledWith(
          expect.objectContaining({ name: "Synthetic Canvas Tote", price: 39 }),
        );

        const targetProductId = parseShortcodeFor("product", "PRD-T2TE");
        const record = vi.fn(async ({ price }: { price: number | null }) =>
          price === null ? ("missing" as const) : ("added" as const),
        );
        const pTargeted = ports({
          extractProduct: readerOf({
            title: "Synthetic Canvas Tote",
            brand: "Acme",
            price: 39,
          }),
          recordProductPrice: record,
        });
        const out = await run(
          input({ ...silentTotePage, targetProductId, intent: "enrich" }),
          pTargeted,
        );
        expect(record.mock.calls.map(([call]) => call.price)).toEqual([39]);
        expect(out.preview?.summary).toContain("Price added");

        record.mockClear();
        const pOther = ports({
          extractProduct: readerOf({
            title: "Synthetic Replacement Strap",
            price: 12,
          }),
          recordProductPrice: record,
        });
        await run(
          input({ ...silentTotePage, targetProductId, intent: "enrich" }),
          pOther,
        );
        expect(record.mock.calls.map(([call]) => call.price)).toEqual([null]);

        // Differing offers never call the reader even on an explicit targetProductId.
        record.mockClear();
        const pDiffTarget = ports({
          extractProduct: readerOf({ title: "Synthetic Shirt", price: 39 }),
          recordProductPrice: record,
        });
        await run(
          input({
            destination: "product",
            pageUrl: "https://shop.example.test/products/shirt",
            title: "Synthetic Shirt",
            targetProductId: parseShortcodeFor("product", "PRD-SHRT"),
            intent: "enrich",
            jsonLd: [
              {
                "@type": "Product",
                name: "Synthetic Shirt",
                offers: ["19.00", "39.00"].map((price) => ({
                  "@type": "Offer",
                  price,
                  priceCurrency: "USD",
                })),
              },
            ],
          }),
          pDiffTarget,
        );
        expect(record.mock.calls.map(([call]) => call.price)).toEqual([null]);
        expect(pDiffTarget.extractProduct).not.toHaveBeenCalled();

        // Right-clicking a photo picks the matched Product, not its price.
        record.mockClear();
        await run(input({ ...silentTotePage, targetProductId }), pTargeted);
        expect(record).not.toHaveBeenCalled();
      });

      describe("from the raw page to the saved price", () => {
        const PAGE = "https://shop.example.test/products/shirt";
        const offer = (price: string, patch: object = {}) => ({
          "@type": "Offer",
          price,
          priceCurrency: "USD",
          ...patch,
        });
        const shirt = (offers: unknown, patch: object = {}) => ({
          "@type": "Product",
          name: "Synthetic Shirt",
          offers,
          ...patch,
        });
        /** Judges and scrubs the page's scripts as Capture does, then clips. */
        const savedPrice = async (
          scripts: readonly string[],
          {
            pageUrl = PAGE,
            reader = {},
          }: { pageUrl?: string; reader?: Parameters<typeof readerOf>[0] } = {},
        ) => {
          const documents = scripts.flatMap((script): unknown[] => {
            try {
              return [JSON.parse(script)];
            } catch {
              return [];
            }
          });
          const p = ports({ extractProduct: readerOf(reader) });
          const jsonLd = scrub_json_ld(documents.slice(0, 10), pageUrl);
          await run(
            browserClipInput.parse({
              destination: "product",
              pageUrl,
              title: "Synthetic Shirt",
              compactText: "Synthetic Shirt $39",
              jsonLd,
              pagePrice: pagePrice(pageUrl, scripts, jsonLd),
            }),
            p,
          );
          expect(p.createProduct).toHaveBeenCalledOnce();
          return vi.mocked<ClipPorts["createProduct"]>(p.createProduct).mock
            .calls[0]![0].price;
        };
        const raw = (...documents: unknown[]) =>
          documents.map((document) => JSON.stringify(document));
        const plain = shirt(offer("19.00"));

        it.each<[string, string[], number | null, string?]>([
          [
            "an address that selects a variant the store has not rendered",
            raw(
              shirt(
                [
                  offer("19.00", { sku: "S", url: `${PAGE}?variant=111` }),
                  offer("39.00", { sku: "L", url: `${PAGE}?variant=222` }),
                ],
                { sku: "S" },
              ),
            ),
            null,
            `${PAGE}?variant=222`,
          ],
          [
            "the Product's SKU at an address that selects nothing",
            raw(
              shirt(
                [
                  offer("39.00", { sku: "S", url: `${PAGE}?variant=111` }),
                  offer("42.00", { sku: "L", url: `${PAGE}?variant=222` }),
                ],
                { sku: "S" },
              ),
            ),
            39,
          ],
          [
            "an offer for another ASIN",
            raw(shirt(offer("39.00", { url: "/dp/B000000002" }))),
            null,
            "https://shop.example.test/dp/B000000001",
          ],
          [
            "the product listed again at another price",
            raw(shirt(offer("19.00"), { sku: "A" }), {
              "@type": "ItemList",
              itemListElement: [
                {
                  "@type": "ListItem",
                  item: shirt(offer("39.00"), { sku: "A" }),
                },
              ],
            }),
            null,
          ],
          [
            "an untyped node repeating the offer's @id",
            raw({
              "@graph": [
                shirt(offer("19.00", { "@id": "#offer", url: PAGE })),
                { "@id": "#offer", price: "39.00", priceCurrency: "USD" },
              ],
            }),
            null,
          ],
          [
            "two kinds of specification",
            raw(
              shirt({
                "@type": "Offer",
                priceSpecification: [
                  offer("19.00", { "@type": "PriceSpecification" }),
                  offer("39.00", { "@type": "CompoundPriceSpecification" }),
                ],
              }),
            ),
            null,
          ],
          [
            "no currency",
            raw(shirt(offer("19.00", { priceCurrency: undefined }))),
            null,
          ],
          ["CAD", raw(shirt(offer("19.00", { priceCurrency: "CAD" }))), null],
          ["fractional cents", raw(shirt(offer("19.995"))), null],
          [
            "an expired price",
            raw(shirt(offer("19.00", { priceValidUntil: "2020-01-01" }))),
            null,
          ],
          ["a broken script beside a good one", [...raw(plain), "{"], null],
          ["too many offers", raw(shirt(Array(201).fill(offer("19")))), null],
          ["too many scripts", raw(...Array(11).fill(plain)), null],
          ["one plain offer", raw(plain), 19],
          [
            "several offers at one price",
            raw(shirt([offer("19.00"), offer("19")])),
            19,
          ],
          [
            "a range of one price",
            raw(
              shirt({
                "@type": "AggregateOffer",
                lowPrice: "19.00",
                highPrice: "19.00",
                priceCurrency: "USD",
              }),
            ),
            19,
          ],
        ])("settles %s", async (_label, scripts, expected, pageUrl) => {
          expect(await savedPrice(scripts, pageUrl ? { pageUrl } : {})).toBe(
            expected,
          );
        });

        // Pages that once saved a price of something other than the Product.
        const at = (query: string, patch: object = {}) => ({
          url: PAGE + query,
          ...patch,
        });
        const listed = (item: unknown) => ({
          "@type": "ItemList",
          itemListElement: [{ "@type": "ListItem", item }],
        });
        const hat = { name: "Synthetic Hat" };
        const small = { sku: "S", size: "Small" };
        const pair = [
          offer("19", { sku: "S", ...at("?variant=111") }),
          offer("39", { sku: "L", ...at("?variant=222") }),
        ];
        const group = (a: object, b: object) => ({
          "@type": "ProductGroup",
          name: "Synthetic Shirt",
          hasVariant: [
            shirt(offer("19", at("?variant=111")), { ...a, size: "Small" }),
            shirt(offer("39", at("?variant=222")), { ...b, size: "Large" }),
          ],
        });
        const spec = (price: string, patch: object = {}) =>
          offer(price, {
            "@type": "UnitPriceSpecification",
            "@id": "#spec",
            ...patch,
          });
        it.each<[string, unknown[], string, number | null]>([
          // Whose price it is.
          ["selected", [shirt(pair, small)], "?variant=222", null],
          [
            "selected, rendered",
            [shirt(pair, { sku: "L" })],
            "?variant=222",
            39,
          ],
          [
            "SPA lone",
            [shirt(offer("19", { sku: "111", ...at("") }), { sku: "111" })],
            "?variant=222",
            null,
          ],
          [
            "explicit sku",
            [shirt(offer("19", { sku: "RED", ...at("") }), { sku: "RED" })],
            "?sku=BLUE",
            null,
          ],
          ["itemlist only", [listed(shirt(offer("7"), hat))], "", null],
          [
            "related child",
            [shirt(undefined, { isRelatedTo: shirt(offer("7"), hat) })],
            "",
            null,
          ],
          [
            "group variants",
            [group(small, { sku: "L" })],
            "?variant=222",
            null,
          ],
          ["group variants, bare", [group(small, { sku: "L" })], "", 19],
          ["group repeated name", [group({}, {})], "?variant=222", null],
          [
            "bundle",
            [
              shirt(undefined, {
                hasVariant: [shirt(offer("12"), { name: "Sample" })],
              }),
            ],
            "",
            null,
          ],
          ["service", [{ "@type": "Service", offers: offer("4") }], "", null],
          [
            "multi item",
            [
              shirt(
                offer("19", {
                  itemOffered: { "@type": "Product", ...hat, sku: "HAT" },
                }),
                { sku: "S" },
              ),
            ],
            "",
            null,
          ],
          [
            "itemlist split",
            [
              listed(shirt(offer("7", at("")), hat)),
              shirt(offer("39", { url: "/products/hat" })),
            ],
            "",
            null,
          ],
          [
            "itemlist duplicate",
            [
              shirt(offer("19", { sku: "S" }), small),
              listed(shirt(offer("39", { sku: "L", url: "/other" }), small)),
            ],
            "",
            null,
          ],
          // References.
          [
            "graph",
            [
              {
                "@graph": [
                  shirt({ "@id": "#shirt" }),
                  offer("7", {
                    "@id": "#hat",
                    itemOffered: { "@type": "Product", ...hat },
                  }),
                ],
              },
            ],
            "",
            null,
          ],
          [
            "graph split",
            [
              {
                "@graph": [
                  shirt({ "@id": "#offer" }, { "@id": "#product" }),
                  offer("19", { "@id": `${PAGE}#offer`, ...at("") }),
                ],
              },
            ],
            "",
            19,
          ],
          ...[
            { "@id": "#offer", validForMemberTier: { name: "Plus" } },
            { "@id": "#offer", eligibleQuantity: { minValue: 5 } },
            { "@id": "#offer", price: 39, priceCurrency: "USD" },
            offer("39", { "@id": `${PAGE}#offer`, url: "/sale" }),
          ].map((twin): [string, unknown[], string, null] => [
            `duplicate @id: ${Object.keys(twin)[1]}`,
            [{ "@graph": [shirt(offer("19", { "@id": "#offer" })), twin] }],
            "",
            null,
          ]),
          [
            "ref member",
            [
              shirt(offer("19", { priceSpecification: { "@id": "#spec" } })),
              { "@id": "#spec", validForMemberTier: { "@id": "#plus" } },
            ],
            "",
            null,
          ],
          // Specifications stay inside their offer.
          [
            "bare nested",
            [
              shirt(
                [
                  offer("19", { sku: "S", priceSpecification: spec("29") }),
                  offer("39", { sku: "L" }),
                ],
                small,
              ),
            ],
            "",
            null,
          ],
          [
            "bare specification",
            [shirt(offer("19", { priceSpecification: spec("39") }), small)],
            "",
            null,
          ],
          // Choosing among several.
          ...[
            { "@id": "#large" },
            {},
            { "@id": "#retail", ...at("") },
            { sku: "S" },
            { gtin: "0012345678905" },
          ].map((other): [string, unknown[], string, null] => [
            `another offer known only by ${JSON.stringify(other)}`,
            [shirt([offer("19", { sku: "S" }), offer("39", other)], small)],
            "",
            null,
          ]),
          [
            "the Product's own offer, though out of stock",
            [
              shirt(
                [
                  offer("19", { sku: "S", availability: "OutOfStock" }),
                  offer("39", { sku: "L", availability: "InStock" }),
                ],
                small,
              ),
            ],
            "",
            19,
          ],
          [
            "a path that spells another offer's SKU",
            [
              shirt(
                [offer("19", { sku: "ABC" }), offer("39", { sku: "SHIRT" })],
                {
                  sku: "ABC",
                },
              ),
            ],
            "",
            19,
          ],
          ["an unknown parameter", [shirt(pair, small)], "?ref=L", 19],
          // The address against the markup.
          [
            "repeated params",
            [shirt(pair, small)],
            "?variant=111&variant=222",
            null,
          ],
          ["a plan", [shirt(pair, small)], "?variant=111&selling_plan=9", null],
          ["stale size", [shirt(offer("19"), small)], "?size=Large", null],
          ["page hash", [shirt(offer("19", at("#red")))], "#blue", null],
          ["variant path", [shirt(offer("19", at("")))], "/blue/large", null],
          ["path", [shirt(offer("9", at("/sample")))], "", null],
          [
            "another host",
            [shirt(offer("9", { url: PAGE.replace("shop", "other") }))],
            "",
            null,
          ],
          [
            "another page's Product",
            [shirt(offer("19", at("")), { ...hat, url: "/products/hat" })],
            "",
            null,
          ],
          [
            "address conflict",
            [
              shirt(
                offer("19", {
                  "@id": "/products/shirt?variant=111#offer",
                  ...at(""),
                }),
              ),
            ],
            "?variant=222",
            null,
          ],
          [
            "subscription",
            [shirt(offer("15", { name: "Monthly", ...at("?selling_plan=1") }))],
            "",
            null,
          ],
          [
            "a unit's name",
            [shirt(offer("2", { name: "Per pound" }))],
            "",
            null,
          ],
          [
            "an untyped offer",
            [shirt({ price: 19, priceCurrency: "USD", description: "Cotton" })],
            "",
            19,
          ],
          [
            "a fragment @id at another variant's address",
            [shirt(offer("19", { sku: "S" }), { ...small, "@id": "#product" })],
            "?sku=L",
            null,
          ],
          ["numbered options", [shirt(offer("19"))], "#93=49&144=168", null],
          [
            "an offer that repeats a title",
            [
              shirt(offer("19", { name: "Monthly Planner" }), {
                name: "Monthly Planner",
              }),
            ],
            "",
            19,
          ],
          // Silent markup for one variant, at the address of another.
          ["none SKU reader", [shirt(undefined, small)], "?sku=L", null],
        ])(
          "saves only the Product's own price: %s",
          async (_label, documents, query, expected) => {
            expect(
              await savedPrice(raw(...documents), { pageUrl: PAGE + query }),
            ).toBe(expected);
          },
        );

        it("refuses a lone price for another ASIN", async () => {
          const pageUrl = "https://market.example.test/dp/B000000002";
          const priced = raw(
            shirt(offer("19", { sku: "S" }), { asin: "B000000001" }),
          );
          expect(await savedPrice(priced, { pageUrl })).toBeNull();
        });

        it("trusts no reader over a price left in silent-judged markup", async () => {
          const p = ports({ extractProduct: readerOf({}) });
          await run(
            browserClipInput.parse({
              destination: "product",
              pageUrl: PAGE,
              title: "Synthetic Shirt",
              jsonLd: [plain],
              pagePrice: { kind: "none" },
            }),
            p,
          );
          expect(p.createProduct).toHaveBeenCalledWith(
            expect.objectContaining({ price: null }),
          );
        });

        it.each<[string, Parameters<typeof readerOf>[0], number | null]>([
          ["the same product", { variant: "Small" }, 39],
          [
            "the title without its brand",
            { title: "Acme Synthetic Shirt" },
            39,
          ],
          ["another variant", { variant: "Large" }, null],
          ["another brand", { brand: "Globex" }, null],
          ["another product", { title: "Synthetic Hat" }, null],
          [
            "another SKU",
            { identifiers: [{ kind: "sku", value: "SHIRT-L" }] },
            null,
          ],
          ["no currency", { currency: null }, null],
          ["fractional cents", { price: 38.995 }, null],
        ])(
          "takes the reader's price only for the product in silent markup: %s",
          async (_label, reader, expected) => {
            const silent = shirt(undefined, {
              brand: "Acme",
              size: "Small",
              sku: "SHIRT-S",
            });
            expect(
              await savedPrice(raw(silent), {
                reader: { brand: "Acme", ...reader },
              }),
            ).toBe(expected);
          },
        );

        it("takes no reader price when silent markup names several products", async () => {
          expect(
            await savedPrice(
              raw(
                shirt(undefined),
                shirt(undefined, { name: "Synthetic Hat" }),
              ),
            ),
          ).toBeNull();
        });

        it("leaves an older extension's priced page blank and refuses a loose verdict", async () => {
          const page = {
            destination: "product",
            pageUrl: PAGE,
            title: "Synthetic Shirt",
            jsonLd: [plain],
          };
          const p = ports({ extractProduct: readerOf({}) });
          await run(browserClipInput.parse(page), p);
          expect(p.createProduct).toHaveBeenCalledWith(
            expect.objectContaining({ price: null }),
          );
          for (const loose of [
            { kind: "one" },
            { kind: "one", usd: 0 },
            { kind: "one", usd: 19.995 },
            { kind: "one", usd: "19" },
            { kind: "unclear", reason: "variant=222" },
          ])
            expect(
              browserClipInput.safeParse({ ...page, pagePrice: loose }).success,
            ).toBe(false);
        });
      });
    });

    it("refuses 404 and error pages on both new clips and targeted refreshes while allowing legitimate numeric titles", async () => {
      const pError = ports();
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
        const pReal = ports();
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

    it("refuses destination auto on generic homepages without product evidence while allowing priced auto or explicit product clips", async () => {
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

      // Priced auto clip on a homepage passes the product evidence check.
      const pPricedAuto = ports({
        extractProduct: vi.fn(async () => ({
          title: "Synthetic Linen Throw",
          brand: null,
          variant: null,
          price: 89,
          currency: "USD",
          identifiers: [],
          confidence: "medium" as const,
        })),
      });
      const outPricedAuto = await run(
        input({
          destination: "auto",
          pageUrl: "https://shop.example.test/",
          title: "Synthetic Linen Throw",
          compactText: "Synthetic Linen Throw $89.00",
        }),
        pPricedAuto,
      );
      expect(outPricedAuto.stage).toBe("created");

      // Explicit destination: "product" still saves when the member chose it.
      const pExplicit = ports();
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

  describe("cheap-AI clip pipeline (text decision ladder + Clef-2)", () => {
    it.each([
      ["error_or_404", /error or 404 page/i],
      ["login_or_challenge", /sign-in or challenge screen/i],
    ] as const)(
      "rejects Jev-classified %s pages without side effects",
      async (pageKind, expectedMessage) => {
        const p = ports({
          classifyPage: vi.fn(async () => ({
            pageKind,
            confidence: 0.96,
          })),
        });
        await expect(
          run(
            input({
              destination: "auto",
              pageUrl: "https://shop.example.test/products/item",
              title: "Synthetic Store",
              compactText: "Continue to view this page.",
            }),
            p,
          ),
        ).rejects.toMatchObject({
          code: "invalid_payload",
          message: expect.stringMatching(expectedMessage),
        });
        expect(p.createProduct).not.toHaveBeenCalled();
        expect(p.attachStaged).not.toHaveBeenCalled();
      },
    );

    it("requires an explicit create when several Products match", async () => {
      const p = ports({
        findProduct: vi.fn(async () => ({ kind: "ambiguous" as const })),
      });
      const clip = input({ destination: "product", title: "Synthetic mug" });
      await expect(run(clip, p)).rejects.toMatchObject({ code: "conflict" });
      expect(p.createProduct).not.toHaveBeenCalled();
      await expect(
        run({ ...clip, forceCreate: true }, p),
      ).resolves.toMatchObject({
        stage: "created",
      });
      expect(p.createProduct).toHaveBeenCalledTimes(1);
    });

    it("returns the saved Product if the selected photo fails after creation", async () => {
      const winner = parseShortcodeFor("image", "IMG-BBBB");
      const attachStaged = vi
        .fn<ClipPorts["attachStaged"]>()
        .mockRejectedValue(new Error("Synthetic object read failure"));
      const p = ports({
        pickHeroMedia: vi.fn(async () => winner),
        attachStaged,
      });
      const out = await run(
        input({
          destination: "product",
          title: "Synthetic mug",
          forceCreate: true,
          stagedMediaKeys: [winner],
        }),
        p,
      );
      expect(out).toMatchObject({
        stage: "created",
        entity: { shortcode: "PRD-AAAA" },
        attachedMedia: [],
        reviewReasons: ["product_cover_failed"],
      });
      expect(p.createProduct).toHaveBeenCalledTimes(1);
      expect(attachStaged).toHaveBeenCalledTimes(1);
    });

    it("rethrows GrantFenceError when attaching a Product cover on a revoked grant", async () => {
      const winner = parseShortcodeFor("image", "IMG-BBBB");
      const attachStaged = vi
        .fn<ClipPorts["attachStaged"]>()
        .mockRejectedValue(new GrantFenceError("grant_revoked"));
      const p = ports({
        pickHeroMedia: vi.fn(async () => winner),
        attachStaged,
      });
      await expect(
        run(
          input({
            destination: "product",
            title: "Synthetic mug",
            forceCreate: true,
            stagedMediaKeys: [winner],
          }),
          p,
        ),
      ).rejects.toBeInstanceOf(GrantFenceError);
      expect(attachStaged).toHaveBeenCalledTimes(1);
    });

    it("attaches only the Clef-2 chosen hero image when multiple staged candidates are sent", async () => {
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

    it("enriches a targeted Recipe on a different URL and selects one cover only when missing", async () => {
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

  describe("store creation from product clips", () => {
    const ACME_ID = parseEntityId(
      "vendor",
      "00000000-0000-4000-8000-0000000000a1",
    );
    const acmeStore: ClipStoreVendor = {
      vendorId: ACME_ID,
      vendorShortcode: "VEN-ACME",
      vendorName: "Acme Works",
      domains: ["acme-works.test"],
      vendorIds: [ACME_ID],
    };
    const acmeJsonLd: NonNullable<BrowserClipInput["jsonLd"]> = [
      {
        "@context": "https://schema.org",
        "@type": "Product",
        name: "Synthetic Cast Kettle",
        brand: { "@type": "Brand", name: "Acme Works" },
        offers: {
          "@type": "Offer",
          price: "49.00",
          priceCurrency: "USD",
          seller: { "@type": "Organization", name: "Acme Works" },
        },
      },
    ];
    const acmeClip = (
      patch: Partial<BrowserClipInput> = {},
    ): BrowserClipInput =>
      input({
        destination: "product",
        pageUrl: "https://acme-works.test/products/kettle",
        title: "Synthetic Cast Kettle",
        compactText: "Synthetic Cast Kettle $49.00",
        jsonLd: acmeJsonLd,
        pagePrice: { kind: "one", usd: 49 },
        ...patch,
      });

    it("creates an unknown store from matching markup, passes vendorId and brandId to createProduct and recordProductPrice, and notes creation only when new", async () => {
      const createStore = vi.fn(async () => ({ ...acmeStore, created: true }));
      const pCreate = ports({
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        createStore,
      });
      const createdOut = await run(acmeClip(), pCreate);
      expect(createStore).toHaveBeenCalledExactlyOnceWith({
        name: "Acme Works",
        domain: "acme-works.test",
      });
      expect(pCreate.createProduct).toHaveBeenCalledWith({
        name: "Synthetic Cast Kettle",
        price: 49,
        vendorId: ACME_ID,
        brandId: "VEN-ACME",
        asin: null,
        sourceUrl: "https://acme-works.test/products/kettle",
      });
      expect(pCreate.recordProductEvidence).toHaveBeenCalledWith({
        vendorId: ACME_ID,
        productShortcode: "PRD-AAAA",
        url: "https://acme-works.test/products/kettle",
        sku: null,
      });
      expect(createdOut.preview?.summary).toContain(
        "Added Acme Works as a store",
      );

      const recordProductPrice = vi.fn(async () => "unchanged" as const);
      const setProductBrand = vi.fn(async () => true);
      const createStoreReused = vi.fn(async () => ({
        ...acmeStore,
        created: false,
      }));
      const targetProductId = parseShortcodeFor("product", "PRD-KTT2");
      const pTarget = ports({
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        createStore: createStoreReused,
        recordProductPrice,
        setProductBrand,
      });
      const reusedOut = await run(
        acmeClip({ intent: "enrich", targetProductId }),
        pTarget,
      );
      expect(recordProductPrice).toHaveBeenCalledWith({
        productShortcode: targetProductId,
        price: 49,
        vendorId: ACME_ID,
        sourceUrl: "https://acme-works.test/products/kettle",
      });
      expect(setProductBrand).toHaveBeenCalledWith({
        productShortcode: targetProductId,
        brandId: "VEN-ACME",
      });
      expect(pTarget.recordProductEvidence).toHaveBeenCalledWith({
        vendorId: ACME_ID,
        productShortcode: targetProductId,
        url: "https://acme-works.test/products/kettle",
        sku: null,
      });
      expect(reusedOut.preview?.summary).not.toContain(
        "Added Acme Works as a store",
      );

      // Already-known store still sets matching Brand without calling createStore.
      const setKnownBrand = vi.fn(async () => true);
      const pKnown = ports({
        resolveStore: vi.fn(async () => ({
          kind: "resolved" as const,
          vendor: acmeStore,
        })),
        createStore: vi.fn(async () => ({ ...acmeStore, created: true })),
        setProductBrand: setKnownBrand,
      });
      await run(acmeClip({ intent: "enrich", targetProductId }), pKnown);
      expect(pKnown.createStore).not.toHaveBeenCalled();
      expect(setKnownBrand).toHaveBeenCalledWith({
        productShortcode: targetProductId,
        brandId: "VEN-ACME",
      });
    });

    it("never calls createStore for an ambiguous store or any refused clip", async () => {
      const createStoreAmbiguous = vi.fn(async () => ({
        ...acmeStore,
        created: true,
      }));
      const pAmbiguous = ports({
        resolveStore: vi.fn(async () => ({ kind: "ambiguous" as const })),
        createStore: createStoreAmbiguous,
      });
      await run(acmeClip(), pAmbiguous);
      expect(createStoreAmbiguous).not.toHaveBeenCalled();
      expect(pAmbiguous.createProduct).toHaveBeenCalledWith(
        expect.objectContaining({ vendorId: null }),
      );

      // Ambiguous Products refusal.
      const createStoreConflict = vi.fn(async () => ({
        ...acmeStore,
        created: true,
      }));
      await expect(
        run(
          acmeClip(),
          ports({
            resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
            findProduct: vi.fn(async () => ({ kind: "ambiguous" as const })),
            createStore: createStoreConflict,
          }),
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(createStoreConflict).not.toHaveBeenCalled();

      // Error/404 page refusal.
      const createStoreErrorPage = vi.fn(async () => ({
        ...acmeStore,
        created: true,
      }));
      await expect(
        run(
          input({
            destination: "product",
            pageUrl: "https://acme-works.test/missing",
            title: "404 - Page Not Found",
            compactText: "Page Not Found",
            jsonLd: [{ "@type": "Organization", name: "Acme Works" }],
          }),
          ports({
            resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
            createStore: createStoreErrorPage,
          }),
        ),
      ).rejects.toMatchObject({ code: "invalid_payload" });
      expect(createStoreErrorPage).not.toHaveBeenCalled();

      // Auto clip with no product evidence refusal.
      const createStoreNoEvidence = vi.fn(async () => ({
        ...acmeStore,
        created: true,
      }));
      await expect(
        run(
          input({
            destination: "auto",
            pageUrl: "https://acme-works.test/",
            title: "Acme Works Home",
            compactText: "Welcome to Acme Works",
            jsonLd: [{ "@type": "Organization", name: "Acme Works" }],
          }),
          ports({
            resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
            createStore: createStoreNoEvidence,
          }),
        ),
      ).rejects.toMatchObject({ code: "invalid_payload" });
      expect(createStoreNoEvidence).not.toHaveBeenCalled();
    });

    it("saves without a seller if createStore fails, and rethrows GrantFenceError", async () => {
      const pFail = ports({
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        createStore: vi.fn(async () => {
          throw new Error("Synthetic store write failure");
        }),
      });
      const out = await run(acmeClip(), pFail);
      expect(out.stage).toBe("created");
      expect(pFail.createProduct).toHaveBeenCalledWith(
        expect.objectContaining({ vendorId: null }),
      );
      expect(out.preview?.summary).not.toContain("Added");

      const pRevoked = ports({
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        createStore: vi.fn(async () => {
          throw new GrantFenceError("grant_revoked");
        }),
      });
      await expect(run(acmeClip(), pRevoked)).rejects.toBeInstanceOf(
        GrantFenceError,
      );
      expect(pRevoked.createProduct).not.toHaveBeenCalled();
    });

    it("tells the member when an enrich clip cannot name the store, and uses canonical URL for prices only on the page's own host", async () => {
      const targetProductId = parseShortcodeFor("product", "PRD-KTT2");
      const recordProductPrice = vi.fn(async () => "unchanged" as const);
      const pUnknown = ports({
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        createStore: vi.fn(async () => null),
        recordProductPrice,
      });
      const out = await run(
        input({
          destination: "product",
          intent: "enrich",
          pageUrl: "https://mystery-shop.test/products/kettle",
          title: "Synthetic Cast Kettle",
          compactText: "Synthetic Cast Kettle $49.00",
          targetProductId,
          jsonLd: [
            {
              "@type": "Product",
              name: "Synthetic Cast Kettle",
              brand: "Unrelated Maker",
              offers: {
                "@type": "Offer",
                price: "49.00",
                priceCurrency: "USD",
              },
            },
          ],
        }),
        pUnknown,
      );
      expect(out.preview?.summary).toContain(
        "No store added: Cubby couldn’t tell which store this is",
      );
      expect(pUnknown.createStore).not.toHaveBeenCalled();
      expect(pUnknown.createProduct).not.toHaveBeenCalled();

      // A canonical on another host of the same domain still informs evidence,
      // but the Price and seller fill stay on the page's own host.
      const createStore = vi.fn(async () => ({ ...acmeStore, created: true }));
      const fillSellers = vi.fn(async () => undefined);
      const recordCanonicalPrice = vi.fn(async () => "unchanged" as const);
      const pCanonical = ports({
        resolveStore: vi.fn(async () => ({ kind: "unknown" as const })),
        createStore,
        fillSellers,
        recordProductPrice: recordCanonicalPrice,
      });
      await run(
        acmeClip({
          intent: "enrich",
          targetProductId,
          pageUrl: "https://shop.acme-works.test/products/kettle",
          canonicalUrl: "https://acme-works.test/products/kettle",
        }),
        pCanonical,
      );
      expect(createStore).toHaveBeenCalledWith({
        name: "Acme Works",
        domain: "acme-works.test",
      });
      expect(fillSellers).toHaveBeenCalledWith({
        productShortcode: targetProductId,
        vendorId: ACME_ID,
        sourceUrl: "https://shop.acme-works.test/products/kettle",
      });
      expect(recordCanonicalPrice).toHaveBeenCalledWith({
        productShortcode: targetProductId,
        price: 49,
        vendorId: ACME_ID,
        sourceUrl: "https://shop.acme-works.test/products/kettle",
      });
      expect(pCanonical.recordProductEvidence).toHaveBeenCalledWith({
        vendorId: ACME_ID,
        productShortcode: targetProductId,
        url: "https://acme-works.test/products/kettle",
        sku: null,
      });

      // Same normalized host (www vs non-www) uses the canonical URL for the Price
      // and keeps pageUrl on recordProductPrice for exact-URL comparison.
      const fillWwwSellers = vi.fn(async () => undefined);
      const recordWwwPrice = vi.fn(async () => "unchanged" as const);
      const pWww = ports({
        resolveStore: vi.fn(async () => ({
          kind: "resolved" as const,
          vendor: acmeStore,
        })),
        fillSellers: fillWwwSellers,
        recordProductPrice: recordWwwPrice,
      });
      await run(
        acmeClip({
          intent: "enrich",
          targetProductId,
          pageUrl: "https://www.acme-works.test/products/kettle?ref=1",
          canonicalUrl: "https://acme-works.test/products/kettle",
        }),
        pWww,
      );
      expect(fillWwwSellers).toHaveBeenCalledWith({
        productShortcode: targetProductId,
        vendorId: ACME_ID,
        sourceUrl: "https://acme-works.test/products/kettle",
      });
      expect(recordWwwPrice).toHaveBeenCalledWith({
        productShortcode: targetProductId,
        price: 49,
        vendorId: ACME_ID,
        sourceUrl: "https://acme-works.test/products/kettle",
        pageUrl: "https://www.acme-works.test/products/kettle?ref=1",
      });
    });
  });
});
