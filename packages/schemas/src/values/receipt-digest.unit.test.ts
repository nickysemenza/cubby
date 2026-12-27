import { describe, expect, it } from "vite-plus/test";

import { receiptDigest } from "./receipt-digest";

// Every merchant, order and amount here is synthetic.
type Evidence = Parameters<typeof receiptDigest>[0];

const page = (sections: string[][]) =>
  sections.map((lines) => lines.join("\n")).join("\n---\n");

type Row = { text: string; href?: string; photo?: string };

/** A receipt as the page reader sends it: its text, then the same rows cited. */
function receipt({
  rows = [
    {
      text: "Synthetic mug 12,50 €",
      href: "/p/mug?variant=1",
      photo: "/m.png",
    },
    { text: "Synthetic tea 12,50 €", href: "/p/tea", photo: "/t.png" },
  ],
  above = ["Free returns this week"],
  status = "Bestellung bestätigt",
  below = [],
  firstId = 1,
  loose = [],
  ...patch
}: {
  rows?: Row[];
  above?: string[];
  status?: string;
  below?: string[];
  firstId?: number;
  loose?: string[];
} & Partial<Evidence> = {}): Evidence {
  const total = "Gesamt 25,00 €";
  const heading = "Bestellung SYN-1001";
  const texts = [...above, heading, status];
  return {
    title: "Bestellung SYN-1001",
    compactText: page([
      above,
      [heading, status, ...rows.map(({ text }) => text), ...loose, total],
      below,
    ]),
    evidenceDoc: {
      blocks: [
        ...texts.map((text) => ({ text })),
        ...rows.map(({ text }, index) => ({
          text,
          groupId: `g${firstId + index}`,
          linkIds: [`L${firstId + index}`],
          imageIds: [`I${firstId + index}`],
        })),
        { text: total },
      ],
      links: rows.map(({ href = "/p/x" }, index) => ({
        id: `L${firstId + index}`,
        href: `https://shop.example.test${href}`,
        groupId: `g${firstId + index}`,
      })),
      images: rows.map(({ photo = "/x.png" }, index) => ({
        id: `I${firstId + index}`,
        url: `https://cdn.example.test${photo}`,
        groupId: `g${firstId + index}`,
      })),
    },
    ...patch,
  };
}

const digest = (evidence: Evidence) => receiptDigest(evidence, "SYN-1001", []);
const mug = {
  text: "Synthetic mug 12,50 €",
  href: "/p/mug?variant=1",
  photo: "/m.png",
};
const tea = { text: "Synthetic tea 12,50 €", href: "/p/tea", photo: "/t.png" };
const order = (patch: object) => ({
  jsonLd: [
    { "@graph": [{ "@type": "Order", orderNumber: "SYN-1001", ...patch }] },
  ],
});

describe("receiptDigest", () => {
  it.each<[string, Evidence]>([
    ["renumbered ids", receipt({ firstId: 40 })],
    ["another announcement above", receipt({ above: ["Holiday hours"] })],
    ["no announcement above", receipt({ above: [] })],
    [
      "recommendations below",
      receipt({ below: ["You may like", "Lamp 9,99 €"] }),
    ],
    [
      "signed and tracking parameters",
      receipt({
        rows: [
          {
            ...mug,
            href: "/p/mug?variant=1&sig=abc&utm_source=x",
            photo: "/m.png?t=1",
          },
          tea,
        ],
      }),
    ],
    [
      "markup about something else",
      receipt({ jsonLd: [{ "@type": "Product", name: "Lamp" }] }),
    ],
  ])("ignores %s", async (_, changed) => {
    expect(await digest(changed)).toBe(await digest(receipt()));
  });

  it.each<[string, Evidence]>([
    ["a cancellation in German", receipt({ status: "Bestellung storniert" })],
    ["a refund in Japanese", receipt({ status: "返金済み" })],
    ["loose text no block holds", receipt({ loose: ["Remboursé"] })],
    [
      "a same-price swap",
      receipt({ rows: [mug, { ...tea, text: "Synthetic jam 12,50 €" }] }),
    ],
    [
      "prices moved between items",
      receipt({
        rows: [
          { ...mug, text: "Synthetic mug 10,00 €" },
          { ...tea, text: "Synthetic tea 15,00 €" },
        ],
      }),
    ],
    [
      "another variant",
      receipt({ rows: [{ ...mug, href: "/p/mug?variant=2" }, tea] }),
    ],
    [
      "another destination",
      receipt({ rows: [mug, { ...tea, href: "/p/tea-2" }] }),
    ],
    [
      "links swapped",
      receipt({
        rows: [
          { ...mug, href: "/p/tea" },
          { ...tea, href: mug.href },
        ],
      }),
    ],
    ["another photo", receipt({ rows: [mug, { ...tea, photo: "/t2.png" }] })],
    [
      "a table cell",
      receipt({ tables: [{ rows: [["Erstattet", "5,00 €"]] }] }),
    ],
    ["an order's markup", receipt(order({ orderStatus: "OrderCancelled" }))],
  ])("changes with %s", async (_, changed) => {
    expect(await digest(changed)).not.toBe(await digest(receipt()));
  });

  it("changes with a markup price or a nested, untyped order", async () => {
    const seen = await Promise.all(
      [
        order({ price: "25.00" }),
        order({ price: "20.00" }),
        {
          jsonLd: [
            { "@type": "Invoice", referencesOrder: { orderStatus: "a" } },
          ],
        },
        {
          jsonLd: [
            { "@type": "Invoice", referencesOrder: { orderStatus: "b" } },
          ],
        },
      ].map((patch) => digest(receipt(patch))),
    );
    expect(new Set(seen).size).toBe(4);
  });

  it("ignores a ticking relative time but not what it dates", async () => {
    const at = (status: string) => digest(receipt({ status }));
    expect(await at("Shipped 2 hours ago")).toBe(
      await at("Shipped 5 hours ago"),
    );
    expect(await at("Refunded 5 hours ago")).not.toBe(
      await at("Shipped 5 hours ago"),
    );
  });

  it("ignores staged uploads", async () => {
    const staged = receipt();
    const doc = staged.evidenceDoc!;
    const images = doc.images.map((image) => ({
      ...image,
      stagedMediaKey: "IMG-AAAA",
    }));
    expect(await digest({ ...staged, evidenceDoc: { ...doc, images } })).toBe(
      await digest(receipt()),
    );
  });

  it("reads to the end of the page once the document was cut", async () => {
    const rows = Array.from({ length: 170 }, (_, i) => ({
      text: `Item ${i} 1,00 €`,
    }));
    const cut = (last: string) => {
      const all = receipt({ rows: [...rows, { text: last }] });
      const doc = all.evidenceDoc!;
      return digest({
        ...all,
        evidenceDoc: { ...doc, blocks: doc.blocks.slice(0, 160) },
      });
    };
    expect(await cut("Mug 2,00 €")).not.toBe(await cut("Tea 2,00 €"));
  });

  it("keeps items that stand above the order number", async () => {
    const at = (item: string) =>
      digest({ compactText: page([[item], ["Order SYN-1001"]]) });
    expect(await at("Mug $5.00")).not.toBe(await at("Tea $5.00"));
  });

  it("tells contexts and orders apart", async () => {
    const seen = await Promise.all([
      receiptDigest(receipt(), "SYN-1001", ["a.example.test"]),
      receiptDigest(receipt(), "SYN-1001", ["b.example.test"]),
      receiptDigest(receipt(), "SYN-1002", ["a.example.test"]),
    ]);
    expect(new Set(seen).size).toBe(3);
  });
});
