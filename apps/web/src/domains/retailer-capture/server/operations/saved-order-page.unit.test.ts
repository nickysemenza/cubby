import type {
  BrowserClipInput,
  BrowserEvidenceDocument,
} from "@cubby/schemas/browser-companion";
import { browserCommandObservation } from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { BROWSER_COMMAND_MAX_TEXT_CHARS } from "@cubby/schemas/values/browser-capture";
import { describe, expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { keptSavedPage } from "../policy/saved-page";
import { replayAliases, resolveEvidenceBindings } from "./clip-handler";
import { savedOrderEvidence, savedOrderPage } from "./saved-order-page";

// Every store, order, item and address here is synthetic.
const HOST = "shop.example.test";
const PAGE = `https://${HOST}/orders/view?id=5550001`;
const RED = parseShortcodeFor("image", "IMG-AAAA");
const BLUE = parseShortcodeFor("image", "IMG-BBBB");

/** Two rows with one title, as a page with two variants prints them. */
const evidenceDoc: BrowserEvidenceDocument = {
  blocks: [
    { id: "b1", text: "Order # SYN-1001" },
    {
      id: "b2",
      text: "Synthetic mug Red $10.00",
      groupId: "g1",
      linkIds: ["L1"],
      imageIds: ["I1"],
    },
    {
      id: "b3",
      text: "Synthetic mug Blue $10.00",
      groupId: "g2",
      linkIds: ["L2"],
      imageIds: ["I2"],
    },
    { id: "b4", text: "Hidden terms", collapsed: true },
  ],
  links: [
    { id: "L1", href: `https://${HOST}/p/mug?v=red`, groupId: "g1" },
    { id: "L2", href: `https://${HOST}/p/mug?v=blue`, groupId: "g2" },
    { id: "L3", href: "https://elsewhere.test/ad", text: "Ad" },
  ],
  images: [
    {
      id: "I1",
      url: "https://cdn.example.test/red.jpg",
      groupId: "g1",
      stagedMediaKey: RED,
    },
    {
      id: "I2",
      url: "https://cdn.example.test/blue.jpg",
      groupId: "g2",
      stagedMediaKey: BLUE,
    },
    { id: "I3", url: "https://192.168.1.20/pixel.jpg" },
  ],
};
const compactText = `Order # SYN-1001
Synthetic mug
Red
$10.00
Synthetic mug
Blue
$10.00
Total $20.00`;
const clip = (over: Partial<BrowserClipInput> = {}): BrowserClipInput => ({
  destination: "order",
  pageUrl: PAGE,
  title: "Order details",
  orderId: "SYN-1001",
  compactText,
  evidenceDoc,
  ...over,
});

const line = (cited: string[], link: string, image: string) => ({
  title: "Synthetic mug",
  quantity: 1,
  unit: null,
  unitPrice: null,
  amount: 10,
  sku: null,
  sourceBlockIds: cited,
  productLinkId: link,
  imageId: image,
});
const order: BrowserExtractedOrder = {
  orderId: "SYN-1001",
  orderedAt: null,
  merchantName: null,
  currency: "USD",
  total: 20,
  subtotal: null,
  lines: [],
  charges: [],
  payments: [],
  refunds: [],
  tenderNotes: [],
  tender: "not_printed",
  confidence: "high",
  warnings: [],
};

describe("an order clip as a stored page", () => {
  it("fits the page a Run stores and keeps each row's link, photo and place", async () => {
    const page = await savedOrderPage(clip());
    expect(browserCommandObservation.parse(page)).toEqual(page);
    expect(page).toMatchObject({
      kind: "order",
      finalUrl: PAGE,
      text: compactText,
      truncated: false,
      collapsedItems: ["Hidden terms"],
      links: [{ ref: "L1.g1" }, { ref: "L2.g2" }],
      images: [
        { ref: "I1.g1", stagedMediaKey: RED },
        { ref: "I2.g2", stagedMediaKey: BLUE },
      ],
    });
    expect(
      page.positions!.map(({ ref, offset }) => [
        ref,
        compactText.slice(offset).split("\n", 2).join(" "),
      ]),
    ).toEqual([
      ["L1.g1", "Synthetic mug Red"],
      ["I1.g1", "Synthetic mug Red"],
      ["L2.g2", "Synthetic mug Blue"],
      ["I2.g2", "Synthetic mug Blue"],
    ]);
  });

  it("keeps each closed row’s assets separate even for identical captions", async () => {
    const page = browserCommandObservation.parse(
      await savedOrderPage(
        clip({
          compactText: "Order # SYN-1001\nTotal $20.00",
          evidenceDoc: {
            ...evidenceDoc,
            blocks: evidenceDoc.blocks.slice(1, 3).map((block) => ({
              ...block,
              text: "Synthetic mug $10.00",
              collapsed: true,
            })),
          },
        }),
      ),
    );
    const kept = keptSavedPage(page, PAGE, {
      page: "order",
      authority: "passive",
    });
    expect(kept.page).toBeTruthy();
    expect(kept.page!.text).not.toContain("mug");
    expect(kept.page!.positions).toBeUndefined();
    const evidence = savedOrderEvidence(kept.page!)!;
    expect(evidence?.blocks).toMatchObject([
      { collapsed: true, linkIds: ["L1"], imageIds: ["I1"] },
      { collapsed: true, linkIds: ["L2"], imageIds: ["I2"] },
    ]);
    expect(evidence.images.map((image) => image.stagedMediaKey)).toEqual([
      RED,
      BLUE,
    ]);
  });

  it("binds only the assets and SKU of the cited investigation table row", async () => {
    const page = browserCommandObservation.parse({
      ...(await savedOrderPage(clip())),
      positions: undefined,
      collapsedRefs: undefined,
      links: [
        {
          ref: "l1",
          kind: "product",
          label: "Red",
          href: `https://${HOST}/red`,
        },
        {
          ref: "l2",
          kind: "product",
          label: "Blue",
          href: `https://${HOST}/blue`,
        },
      ],
      images: [
        {
          ref: "i1",
          width: 200,
          height: 200,
          alt: "Blue",
          src: "https://shop.example.test/blue.jpg",
        },
      ],
      tables: [
        {
          rows: [
            ["Item"],
            ["Synthetic mug", "RED-101", "$10"],
            ["Synthetic tray", "BLUE-202", "$10"],
          ],
          rowAssets: [
            { row: 1, linkRefs: ["l1"] },
            { row: 2, linkRefs: ["l2"], imageRef: "i1" },
          ],
        },
      ],
    });
    const doc = savedOrderEvidence(page);
    expect(doc?.blocks).toHaveLength(2);
    const bind = (link: string, sku: string) =>
      resolveEvidenceBindings(
        { ...order, lines: [{ ...line(["b1"], link, "i1"), sku }] },
        doc,
        HOST,
      ).lineLinks.get(0);
    expect(bind("l1", "RED-101")).toEqual({
      productUrl: `https://${HOST}/red`,
      sku: "RED-101",
    });
    expect(bind("l2", "BLUE-202")).toBeUndefined();
    expect(
      savedOrderEvidence({
        ...page,
        links: [...page.links, { ...page.links[0]!, href: PAGE }],
      }),
    ).toBeUndefined();
  });

  it("keeps a bundle's sole named link off the included item", async () => {
    const page = await savedOrderPage(clip());
    const href = `https://${HOST}/box`;
    const table = {
      rows: [["Mug set Synthetic mug", "BOX-101", "$10"]],
      rowAssets: [{ row: 0, linkRefs: ["l1"] }],
    };
    const doc = savedOrderEvidence(
      {
        ...page,
        tables: [table],
        links: [{ ref: "l1", label: "Mug set", href, kind: "other" }],
        images: [],
      },
      true,
    );
    const item = { ...line(["b1"], "l1", ""), sku: "BOX-101" };
    const { lineLinks } = resolveEvidenceBindings(
      { ...order, lines: [{ ...item, title: "Mug set" }, item] },
      doc,
      HOST,
    );
    expect(lineLinks.get(0)).toEqual({ productUrl: href, sku: "BOX-101" });
    expect(lineLinks.has(1)).toBe(false);
  });

  it("gives a reader rows whose citations bind to their own link and photo", async () => {
    const page = await savedOrderPage(clip());
    expect(page.text).toContain("Total $20.00");
    const evidence = savedOrderEvidence(page)!;
    expect(evidence.blocks.map(({ text }) => text)).toEqual([
      "Synthetic mug\nRed\n$10.00",
      "Synthetic mug\nBlue\n$10.00",
    ]);
    const { boundLines } = resolveEvidenceBindings(
      {
        ...order,
        lines: [
          line(["b1"], "L1", "I1"),
          line(["b2"], "L2", "I2"),
          // Another row's link and photo are no evidence for this one.
          line(["b1"], "L2", "I2"),
        ],
      },
      evidence,
      HOST,
    );
    expect(
      boundLines.map(({ productUrl, stagedMediaKey }) => [
        productUrl,
        stagedMediaKey,
      ]),
    ).toEqual([
      [`https://${HOST}/p/mug?v=red`, RED],
      [`https://${HOST}/p/mug?v=blue`, BLUE],
      [undefined, undefined],
    ]);
  });

  it("uses the visible rows as text when the browser sent no other", async () => {
    const page = await savedOrderPage(clip({ compactText: undefined }));
    expect(page.text).toBe(
      "Order # SYN-1001\n---\nSynthetic mug Red $10.00\n---\nSynthetic mug Blue $10.00",
    );
    expect(
      savedOrderEvidence(page)!.blocks.map(({ text, groupId }) => [
        groupId,
        text,
      ]),
    ).toEqual([
      ["g1", "Synthetic mug Red $10.00"],
      ["g2", "Synthetic mug Blue $10.00"],
    ]);
  });

  it("adds the rows a cut text no longer holds, each in its place", async () => {
    const page = await savedOrderPage(
      clip({ compactText: "Order # SYN-1001\nSynthetic mug\nBlue\n$10.00" }),
    );
    expect(page.text).toBe(
      "Order # SYN-1001\nSynthetic mug\nBlue\n$10.00\n---\nSynthetic mug Red $10.00",
    );
    expect(
      savedOrderEvidence(page)!.blocks.map(({ groupId, text }) => [
        groupId,
        text,
      ]),
    ).toEqual([
      ["g2", "Synthetic mug\nBlue\n$10.00"],
      ["g1", "Synthetic mug Red $10.00"],
    ]);
  });

  it("gives a row in the middle of a line no place", async () => {
    const page = await savedOrderPage(
      clip({
        compactText:
          "Order # SYN-1001\nNew: Synthetic mug Red $10.00, Synthetic mug Blue $10.00",
      }),
    );
    expect(page.positions).toBeUndefined();
    expect(page.links).toHaveLength(2);
    expect(savedOrderEvidence(page)).toBeUndefined();
  });

  it("keeps the page's other addresses as digests alone", async () => {
    const canonicalUrl = `https://${HOST}/orders/secret-canonical`;
    const orderLocatorUrl = `https://${HOST}/orders/secret-locator`;
    const page = await savedOrderPage(clip({ canonicalUrl, orderLocatorUrl }));
    expect(page.identifiers).toEqual({
      orderId: "SYN-1001",
      pageKey: expect.stringMatching(/^page:[a-f0-9]{40}$/u),
      aliases: (
        await replayAliases([PAGE, canonicalUrl, orderLocatorUrl], [])
      ).join(" "),
    });
    expect(JSON.stringify(page)).not.toContain("secret-");
  });

  it("marks the page's own link to the order", async () => {
    const page = await savedOrderPage(
      clip({ orderLocatorUrl: `https://${HOST}/p/mug?v=red` }),
    );
    expect(page.links.map(({ kind }) => kind)).toEqual(["order", "other"]);
  });

  it("keeps links of a www address, which is the same store", async () => {
    const page = await savedOrderPage(
      clip({ pageUrl: PAGE.replace("https://", "https://www.") }),
    );
    expect(page.links.map(({ ref }) => ref)).toEqual(["L1.g1", "L2.g2"]);
  });

  it("leaves a photo the clip attaches itself to the clip", async () => {
    const page = await savedOrderPage(clip({ stagedMediaKeys: [RED] }));
    expect(page.images.map(({ stagedMediaKey }) => stagedMediaKey)).toEqual([
      null,
      BLUE,
    ]);
  });

  it("keeps an order status the markup summary may drop", async () => {
    const page = await savedOrderPage(
      clip({
        jsonLd: [
          {
            "@type": "Order",
            orderNumber: "SYN-1001",
            orderStatus: ["OrderCancelled"],
          },
        ],
      }),
    );
    expect(page.identifiers.conflicts).toBe("order_status_ordercancelled");
  });

  it.each<[string, Partial<BrowserClipInput>]>([
    ["text", { compactText: `${"Synthetic line\n".repeat(2000)}Total $20.00` }],
    ["rows", { tables: [{ rows: Array.from({ length: 61 }, () => ["x"]) }] }],
    ["a cell", { tables: [{ rows: [["x".repeat(401)]] }] }],
    ["tables", { tables: Array.from({ length: 13 }, () => ({ rows: [] })) }],
  ])("says so when %s had to be cut", async (_, over) => {
    const page = await savedOrderPage(clip(over));
    expect(page.truncated).toBe(true);
    expect(page.text.length).toBeLessThanOrEqual(
      BROWSER_COMMAND_MAX_TEXT_CHARS,
    );
    expect(browserCommandObservation.safeParse(page).success).toBe(true);
  });
});
