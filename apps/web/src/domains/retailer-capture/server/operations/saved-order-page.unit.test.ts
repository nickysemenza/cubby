import type {
  BrowserClipInput,
  BrowserEvidenceDocument,
} from "@cubby/schemas/browser-companion";
import {
  browserCommandObservation,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { BROWSER_COMMAND_MAX_TEXT_CHARS } from "@cubby/schemas/values/browser-capture";
import { describe, expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { keptSavedPage } from "../policy/saved-page";
import { resolveEvidenceBindings } from "./clip-handler";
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

it("keeps listings on the store's other hosts, not another tenant's", async () => {
  const linksOn = async (pageUrl: string, hrefs: string[]) =>
    (
      await savedOrderPage(
        clip({
          pageUrl,
          evidenceDoc: {
            blocks: evidenceDoc.blocks.map(({ id, text }) => ({ id, text })),
            links: hrefs.map((href, at) => ({ id: `L${at}`, href })),
            images: [],
          },
        }),
      )
    ).links.map((link) => link.href);
  const listing = "https://shop.example.com/products/mug";
  expect(
    await linksOn("https://account.example.com/orders/1", [
      listing,
      "https://example.org/products/mug",
    ]),
  ).toEqual([listing]);
  for (const platform of ["square.site", "substack.com"])
    expect(
      await linksOn(`https://alpha.${platform}/orders/1`, [
        `https://beta.${platform}/products/mug`,
      ]),
    ).toEqual([]);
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
  it("retains two visible occurrences even when compact text contains only one", async () => {
    const row = "Synthetic mug $10.00";
    const observation = await savedOrderPage(
      clip({
        compactText: row,
        evidenceDoc: {
          ...evidenceDoc,
          blocks: evidenceDoc.blocks
            .slice(1, 3)
            .map((block) => ({ ...block, text: row })),
        },
      }),
    );
    expect(observation.text.match(/Synthetic mug/g)).toHaveLength(2);
    expect(observation.positions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: "L1.g1", offset: 0 }),
        expect.objectContaining({
          ref: "L2.g2",
          offset: observation.text.lastIndexOf(row),
        }),
      ]),
    );
  });

  it("marks a clipped caption and keeps a boundary newline within the schema", async () => {
    const observation = await savedOrderPage(
      clip({
        evidenceDoc: undefined,
        compactText: `${"a".repeat(BROWSER_COMMAND_MAX_TEXT_CHARS)}\na`,
        tables: [{ caption: "a".repeat(201), rows: [["Synthetic"]] }],
      }),
    );
    expect(observation.truncated).toBe(true);
    expect(observation.text).toHaveLength(BROWSER_COMMAND_MAX_TEXT_CHARS);
    expect(browserCommandObservation.safeParse(observation).success).toBe(true);
    const captionOnly = await savedOrderPage(
      clip({
        tables: [{ caption: "a".repeat(201), rows: [["Synthetic"]] }],
      }),
    );
    expect(captionOnly.truncated).toBe(true);
  });

  it("keeps the item totals of neighboring legacy rows", async () => {
    const first = "Crew tee Navy SKU-1\nTotal $10.00";
    const second = "Crew tee Red SKU-2\nTotal $20.00";
    const doc = savedOrderEvidence({
      ...(await savedOrderPage(clip())),
      text: [first, second].join("\n"),
      positions: [
        { ref: "L1.g1", offset: 0 },
        { ref: "L2.g2", offset: first.length + 1 },
      ],
    });
    expect(doc?.blocks.slice(0, 2).map((b) => b.text)).toEqual([first, second]);
  });

  it.each([
    ["Total $10.00", "Synthetic mug $10.00\nTotal $10.00"],
    ["Total\n$10.00", "Synthetic mug $10.00\nTotal\n$10.00"],
    ["Grand total $10.00", "Synthetic mug $10.00"],
  ])(
    "never reads the card after %s as a legacy SKU",
    async (total, expectedText) => {
      const doc = savedOrderEvidence({
        ...(await savedOrderPage(clip())),
        text: ["Synthetic mug $10.00", total, "Card 4242 Navy"].join("\n"),
        positions: [{ ref: "L1.g1", offset: 0 }],
      });
      const { boundLines, rowTexts } = resolveEvidenceBindings(
        { ...order, lines: [{ ...line(["b1"], "L1", "I1"), sku: "4242" }] },
        doc,
        HOST,
      );
      expect(doc?.blocks[0]?.text).toBe(expectedText);
      expect(boundLines[0]?.sku).toBeUndefined();
      expect(rowTexts.get(0)).toContain("Synthetic mug");
      expect(rowTexts.get(0)).not.toContain("Navy");
    },
  );

  it.each([
    "Payment method\nVisa ending in 4242",
    "Visa ending in 4242",
    "•••• 4242",
  ])("ends the legacy item before %s above the total", async (payment) => {
    const text = [
      "Pine mug $10.00",
      "Crew tee $10.00",
      payment,
      "Grand total $20.00",
      "Help",
    ].join("\n");
    const doc = savedOrderEvidence({
      ...(await savedOrderPage(clip())),
      text,
      positions: [
        { ref: "L1.g1", offset: 0 },
        { ref: "L2.g2", offset: text.indexOf("Crew tee") },
        { ref: "L3.g3", offset: text.indexOf("Help") },
      ],
    });
    expect(doc?.blocks[1]?.text).toBe("Crew tee $10.00");
  });

  it("stops before payment even with a later Help link", async () => {
    const text = "Synthetic mug $10.00\nGrand total $10.00\nVisa 4242\nHelp";
    const doc = savedOrderEvidence({
      ...(await savedOrderPage(clip())),
      text,
      positions: [
        { ref: "L1.g1", offset: 0 },
        { ref: "L2.g2", offset: text.indexOf("Help") },
      ],
    });
    expect(doc?.blocks[0]?.text).toBe("Synthetic mug $10.00");
  });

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

  it.each([false, true])(
    "checks every price with a photo present: %s",
    async (photo) => {
      const href = `https://${HOST}/mug`;
      const bind = async (totals: string) => {
        const tables = [
          {
            rows: [
              ["Synthetic mug (-$4.00)", "MUG-101", "$6.00 $4.00", "2", totals],
            ],
            rowAssets: [
              { row: 0, linkRefs: ["l1"], ...(photo && { imageRef: "i1" }) },
            ],
          },
        ];
        const doc = savedOrderEvidence(
          {
            ...(await savedOrderPage(clip())),
            tables,
            links: [
              { ref: "l1", label: "Synthetic mug", href, kind: "product" },
            ],
            images: photo
              ? [
                  {
                    ref: "i1",
                    src: `https://${HOST}/mug.jpg`,
                    alt: "Mug",
                    width: 200,
                    height: 200,
                  },
                ]
              : [],
          },
          true,
        );
        const item = {
          ...line(["b1"], "l1", photo ? "i1" : ""),
          quantity: 2,
          amount: 8,
          sku: "MUG-101",
        };
        return resolveEvidenceBindings(
          { ...order, lines: [item] },
          doc,
          HOST,
          tables,
        ).lineLinks.get(0);
      };
      expect(await bind("$12.00 $8.00")).toMatchObject({
        productUrl: href,
        sku: "MUG-101",
      });
      expect(await bind("$12.00 $8.00 Final: USD 99")).toBeUndefined();
      expect(await bind("$12.00 $8.00 Final: 99 USD")).toBeUndefined();
    },
  );

  it.each([
    [1, "$10.00", "$2.00", "$8.00", 8, true],
    [2, "$20.00", "$20.00", "$0.00", 0, true],
    [1, "$10.00", "$2.00", "$8.00", 10, false],
    [1, "$10.00", "$1.00", "$8.00", 8, false],
  ] as const)(
    "checks a signed table discount against the line amount %s %s %s %s %s",
    async (quantity, before, reduction, after, amount, keep) => {
      const href = `https://${HOST}/mug`;
      const tables = [
        {
          rows: [
            [
              `Synthetic mug (-${reduction})`,
              "MUG-101",
              quantity === 2 ? "$10.00 $0.00" : `${before} ${after}`,
              String(quantity),
              `${before} ${after}`,
            ],
          ],
          rowAssets: [{ row: 0, linkRefs: ["l1"] }],
        },
      ];
      const doc = savedOrderEvidence(
        {
          ...(await savedOrderPage(clip())),
          tables,
          links: [{ ref: "l1", label: "Synthetic mug", href, kind: "product" }],
          images: [],
        },
        true,
      );
      const item = {
        ...line(["b1"], "l1", ""),
        quantity,
        amount,
        sku: "MUG-101",
      };
      const { lineLinks } = resolveEvidenceBindings(
        { ...order, lines: [item] },
        doc,
        HOST,
        tables,
      );
      expect(lineLinks.get(0)).toEqual(
        keep ? { productUrl: href, sku: "MUG-101" } : undefined,
      );
    },
  );

  it.each([
    {
      label: "Replacement lid",
      suffix: " Replacement lid",
      reduction: "$8.00",
      totals: "$16.00 $8.00",
      units: "$8.00 $4.00",
    },
    { units: "$4.00 $5.00" },
    { count: "1", units: "$10.00 $8.00" },
    { suffix: " (-$2.00)" },
    { totals: "$10.00 $8.00 $8.00" },
    { units: "$5.00 $4.00 $4.00" },
  ])("rejects a conflicting discount citation %j", async (patch) => {
    const { label, suffix, units, count, totals, reduction } = {
      reduction: "$2.00",
      label: "Synthetic mug",
      suffix: "",
      units: "$5.00 $4.00",
      count: "2",
      totals: "$10.00 $8.00",
      ...patch,
    };
    const tables = [
      {
        rows: [
          [
            `Synthetic mug (-${reduction})${suffix}`,
            "MUG-101",
            units,
            count,
            totals,
          ],
        ],
        rowAssets: [{ row: 0, linkRefs: ["l1"] }],
      },
    ];
    const doc = savedOrderEvidence(
      {
        ...(await savedOrderPage(clip())),
        tables,
        links: [
          { ref: "l1", label, href: `https://${HOST}/item`, kind: "product" },
        ],
        images: [],
      },
      true,
    );
    const item = {
      ...line(["b1"], "l1", ""),
      quantity: 2,
      amount: 8,
      sku: "MUG-101",
    };
    const { lineLinks } = resolveEvidenceBindings(
      { ...order, lines: [item] },
      doc,
      HOST,
      tables,
    );
    expect(lineLinks.size).toBe(0);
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

  describe("photos with an exact item end on an explicit repair", () => {
    const text = "Order\nRed mug\n$10.00\nBlue mug\n$10.00\n---\nTotal $20.00";
    const blue = text.indexOf("Blue mug");
    const end = text.indexOf("\n---");
    const RED_ROW = { ref: "i1", offset: 6, end: blue - 1 };
    const BLUE_ROW = { ref: "i2", offset: blue, end };
    const photo = (ref: string) => ({
      ref,
      src: `https://cdn.example.test/${ref}.jpg`,
      alt: "Red mug",
      width: 200,
      height: 200,
    });
    const pageOf = async (over: Partial<BrowserCommandObservation> = {}) =>
      browserCommandObservation.parse({
        ...(await savedOrderPage(clip())),
        text,
        tables: [],
        links: [
          { ref: "l1", label: "Red mug", href: `${PAGE}&red`, kind: "product" },
        ],
        images: [photo("i1"), photo("i2")],
        collapsedItems: undefined,
        collapsedRefs: undefined,
        positions: [{ ref: "l1", offset: 6 }, RED_ROW, BLUE_ROW],
        ...over,
      });

    it("binds a photo to its own item alone, and no link beside it", async () => {
      const doc = savedOrderEvidence(await pageOf(), true)!;
      expect(doc.blocks).toEqual([
        { id: "b1", text: "Red mug\n$10.00", linkIds: [], imageIds: ["i1"] },
        { id: "b2", text: "Blue mug\n$10.00", linkIds: [], imageIds: ["i2"] },
      ]);
      const bind = (title: string, block: string, image: string) =>
        resolveEvidenceBindings(
          {
            ...order,
            // Every line of the order is read, so a row can name another's.
            lines: [title, title === "Red mug" ? "Blue mug" : "Red mug"].map(
              (name, index) => ({
                ...line(index ? [] : [block], "l1", image),
                title: name,
              }),
            ),
          },
          doc,
          HOST,
        ).lineLinks.get(0);
      expect(bind("Red mug", "b1", "i1")).toEqual({
        imageUrl: "https://cdn.example.test/i1.jpg",
      });
      // Another item's photo, and another item's row with its photo.
      expect(bind("Red mug", "b1", "i2")).toBeUndefined();
      expect(bind("Red mug", "b2", "i2")).toBeUndefined();
    });

    it("binds no address that two photos share, but keeps their items", async () => {
      const { src } = photo("i1");
      const doc = savedOrderEvidence(
        await pageOf({ images: [photo("i1"), { ...photo("i2"), src }] }),
        true,
      );
      expect(doc?.blocks).toMatchObject([
        { text: "Red mug\n$10.00", imageIds: [] },
        { text: "Blue mug\n$10.00", imageIds: [] },
      ]);
    });

    it.each([
      [
        "another item",
        { ...BLUE_ROW, ref: "i1" },
        ["Red mug\n$10.00", "Blue mug\n$10.00"],
      ],
      ["a place with no end", { ref: "i1", offset: blue }, ["Red mug\n$10.00"]],
    ])(
      "binds no photo shown again at %s, but keeps each exact item",
      async (_, again, items) => {
        const doc = savedOrderEvidence(
          await pageOf({ images: [photo("i1")], positions: [RED_ROW, again] }),
          true,
        )!;
        expect(
          doc.blocks.map(({ text, imageIds }) => [text, imageIds]),
        ).toEqual(items.map((item) => [item, []]));
        const { lineLinks, rowTexts } = resolveEvidenceBindings(
          {
            ...order,
            lines: [{ ...line(["b1"], "l1", "i1"), title: "Red mug" }],
          },
          doc,
          HOST,
        );
        expect(rowTexts.get(0)).toBe("Red mug\n$10.00");
        expect(lineLinks.get(0)).toBeUndefined();
      },
    );

    it("keeps only the bought tee's color evidence when a cheaper tee repeats its photo", async () => {
      const black = "Crew tee\nBlack\n$20.00";
      const navy = "Crew tee\nNavy\n$10.00";
      const text = [black, navy].join("\n");
      const doc = savedOrderEvidence(
        await pageOf({
          text,
          images: [photo("i1")],
          positions: [
            { ref: "i1", offset: 0, end: black.length },
            { ref: "i1", offset: black.length + 1, end: text.length },
          ],
        }),
        true,
      );
      const row = (block: string) =>
        resolveEvidenceBindings(
          {
            ...order,
            lines: [
              { ...line([block], "", "i1"), title: "Crew tee", amount: 20 },
            ],
          },
          doc,
          HOST,
        ).rowTexts.get(0);
      expect(row("b1")).toBe(black);
      expect(row("b2")).toBeUndefined();
    });

    it("takes a start on the line break before the item", async () => {
      const page = await pageOf({
        positions: [RED_ROW, { ...BLUE_ROW, offset: blue - 1 }],
      });
      expect(
        savedOrderEvidence(page, true)?.blocks.map((block) => block.text),
      ).toEqual(["Red mug\n$10.00", "Blue mug\n$10.00"]);
    });

    const long = "x".repeat(601);
    it.each<[string, Partial<BrowserCommandObservation>]>([
      ["has no end", { positions: [{ ref: "i1", offset: 6 }] }],
      ["ends before it starts", { positions: [{ ...RED_ROW, end: 5 }] }],
      ["ends past the text", { positions: [{ ...RED_ROW, end: 900 }] }],
      ["starts inside a line", { positions: [{ ...RED_ROW, offset: 8 }] }],
      ["ends inside a line", { positions: [{ ...RED_ROW, end: blue - 3 }] }],
      [
        "holds no words",
        {
          text: "Order\n\nTotal",
          positions: [{ ref: "i1", offset: 5, end: 6 }],
        },
      ],
      ["crosses a section", { positions: [{ ...BLUE_ROW, end: text.length }] }],
      [
        "is too long",
        { text: long, positions: [{ ref: "i1", offset: 0, end: 601 }] },
      ],
      ["overlaps another", { positions: [{ ...RED_ROW, end }, BLUE_ROW] }],
      [
        "holds a second photo with no end",
        { positions: [RED_ROW, { ref: "i2", offset: 14 }] },
      ],
      ["is not on the page", { positions: [{ ...RED_ROW, ref: "i9" }] }],
      ["shares its reference", { images: [photo("i1"), photo("i1")] }],
      ["is on an order list", { kind: "order_list" }],
      [
        "is on an incomplete page",
        {
          incomplete: {
            reason: "Loading",
            textChars: 0,
            linkCount: 0,
            retryable: true,
          },
        },
      ],
      ["is on a cut page", { truncated: true }],
      ["is on a sign-in page", { challenge: { detected: true } }],
    ])("binds nothing where a photo %s", async (_, over) => {
      expect(savedOrderEvidence(await pageOf(over), true)).toBeUndefined();
    });

    it("rejects a fractional end", async () => {
      const page = await pageOf();
      expect(
        savedOrderEvidence(
          { ...page, positions: [{ ...RED_ROW, end: blue - 0.5 }] },
          true,
        ),
      ).toBeUndefined();
    });

    it.each<[string, string[], string | undefined]>([
      ["its photo", ["Red mug", "1", "$10.00"], "i1"],
      ["its text", ["Red mug", "$10.00"], undefined],
    ])("leaves an item to the table that has %s", async (_, row, imageRef) => {
      const page = await pageOf({
        positions: [RED_ROW],
        tables: [
          { rows: [row], rowAssets: [{ row: 0, linkRefs: ["l1"], imageRef }] },
        ],
      });
      expect(savedOrderEvidence(page, true)?.blocks).toMatchObject([
        { linkIds: ["l1"], imageIds: imageRef ? [imageRef] : [] },
      ]);
    });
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
    const aliases = (page.identifiers.aliases ?? "").split(" ").filter(Boolean);
    expect(page.identifiers).toMatchObject({
      orderId: "SYN-1001",
      pageKey: expect.stringMatching(/^page:[a-f0-9]{40}$/u),
    });
    expect(aliases).toHaveLength(3);
    expect(new Set(aliases).size).toBe(3);
    for (const alias of aliases) {
      expect(alias).toMatch(/^url:[a-f0-9]{40}$/u);
    }
    const pageOnly = await savedOrderPage(clip());
    const pageOnlyAliases = (pageOnly.identifiers.aliases ?? "")
      .split(" ")
      .filter(Boolean);
    expect(pageOnlyAliases).toHaveLength(1);
    expect(aliases).toContain(pageOnlyAliases[0]);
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
