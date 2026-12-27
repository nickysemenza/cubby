import {
  browserClipInput,
  type BrowserClipInput,
  type BrowserEvidenceDocument,
} from "@cubby/schemas/browser-companion";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { bookedLineTitle } from "../policy/ai-receipt-extraction";
import { receiptFingerprint } from "../policy/receipt-fingerprint";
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

const run = (clip: BrowserClipInput, p: ClipPorts) =>
  handleClip({ ports: p }, clip);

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
    fingerprint: await receiptFingerprint(clip, "SYN-1001"),
  });

  it.each([
    ["passive", "passive"],
    ["manual", "member"],
    [undefined, "member"],
  ] as const)(
    "hands a new order from a %s visit to a Run as %s, asking no model",
    async (trigger, authority) => {
      const p = ports();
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
        fingerprint: (await receiptFingerprint(clip, "SYN-1001"))!.slice(3),
        purchaseShortcodes: [],
      });
      expect(p.extractProduct).not.toHaveBeenCalled();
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

    it("stays held by order memory alone, and unchanged visits say so", async () => {
      const clip = input({ trigger: "passive", orderId: "SYN-1001" });
      const p = ports(
        known({ held: true, purchase: null, ...(await visited(clip)) }),
      );
      expect(await run(clip, p)).toMatchObject({
        deduped: true,
        reviewReasons: ["existing_browser_hold"],
      });
      expect(await run({ ...clip, trigger: "manual" }, p)).toMatchObject({
        deduped: false,
        reviewReasons: ["existing_browser_hold"],
      });
      expect(p.startOrderRun).not.toHaveBeenCalled();
    });

    it.each([
      ["Refund issued $5.00", ["page_conflict_cue", "refund_present"]],
      ["Gift card applied", ["page_conflict_cue"]],
    ])("gains what the page prints: %s", async (line, reasons) => {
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

  it("keeps public CDN image links, drops off-store product links", () => {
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
    );
    expect(links.get(0)).toEqual({
      imageUrl: "https://cdn.other.test/widget.jpg",
    });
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
            baseLine("Synthetic network", "b3", null, "I3"),
            baseLine("Synthetic loopback", "b4", null, "I4"),
            baseLine("Synthetic local", "b5", null, "I5"),
            baseLine("Synthetic internal", "b6", null, "I6"),
            baseLine("Synthetic sublocalhost", "b7", null, "I7"),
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
        { title: "Synthetic network" },
        { title: "Synthetic loopback" },
        { title: "Synthetic local" },
        { title: "Synthetic internal" },
        { title: "Synthetic sublocalhost" },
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
