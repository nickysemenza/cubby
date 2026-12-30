import {
  browserCommandObservation,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  PAGE_PREVIEW_BYTES,
  summarizeObservationForModel,
} from "./browser-preview";

const encoder = new TextEncoder();
const jsonBytes = (value: unknown) =>
  encoder.encode(JSON.stringify(value)).byteLength;

function makeOrderObservation(
  overrides: Partial<BrowserCommandObservation> = {},
): BrowserCommandObservation {
  const url = "https://shop.example/orders/syn-5001";
  return browserCommandObservation.parse({
    url,
    finalUrl: url,
    origin: "https://shop.example",
    title: "Order SYN-5001",
    kind: "order",
    headings: ["Order summary"],
    text: "Order SYN-5001\nStatus: Delivered\nSubtotal $48.00\nTotal $52.00",
    tables: [],
    identifiers: { orderNumber: "SYN-5001" },
    links: [
      {
        ref: "l1",
        kind: "receipt",
        label: "Print receipt",
        href: "https://shop.example/orders/syn-5001/receipt",
      },
    ],
    images: [
      {
        ref: "i1",
        src: "https://shop.example/images/syn-kettle.jpg",
        alt: "Synthetic kettle",
        width: 400,
        height: 400,
        stagedMediaKey: "IMG-AAAAA",
      },
    ],
    challenge: { detected: false },
    truncated: false,
    observedAt: "2026-01-15T12:00:00.000Z",
    ...overrides,
  });
}

type Preview = {
  text: string;
  truncated: boolean;
  capturedImageCount?: number;
  omittedTextChars?: number;
  identifiers?: Record<string, string>;
  omittedIdentifiers?: number;
  otherLinks?: string;
  images?: { ref: string; alt?: string; stagedMediaKey?: string }[];
  tables?: unknown;
  collapsedItems?: string[];
  omittedCollapsedItems?: number;
  visibleOrders?: { orderId: string; linkRef: string }[];
};
const previewOf = (
  overrides: Partial<BrowserCommandObservation>,
  compact = false,
) =>
  summarizeObservationForModel(
    "p1",
    makeOrderObservation(overrides),
    compact,
  ) as unknown as Preview;
const link = (ref: string, label: string) => ({
  ref,
  kind: "other" as const,
  label,
  href: `https://shop.example/${ref}`,
});
const photo = (ref: string, alt: string) => ({
  ref,
  src: `https://shop.example/${ref}.jpg`,
  alt,
  width: 120,
  height: 120,
});
const spare = "Policy filler text. ".repeat(1_000);

describe("summarizeObservationForModel", () => {
  it("places each link and photo where the page shows it", () => {
    const text = "Order SYN-5001\nGlass Kettle\n$32.00\nFilter Pack\n$9.00";
    const kettle = text.indexOf("Glass Kettle") - 1;
    const filter = text.indexOf("Filter Pack");
    const preview = previewOf({
      text,
      links: [
        link("l1", "Glass Kettle"),
        link("l2", "View product"),
        link("l3", "Orders"),
      ],
      images: [
        photo("i1", "Glass Kettle"),
        photo("i2", "Blue filter"),
        {
          ...photo("i3", "Store card"),
          stagedMediaKey: parseShortcodeFor("image", "IMG-CCCCC"),
        },
      ],
      positions: [
        { offset: kettle, ref: "i1" },
        { offset: kettle, ref: "l1" },
        { offset: filter, ref: "i2" },
        { offset: filter, ref: "l2" },
        { offset: filter, ref: "l2" },
      ],
    });
    expect(preview.text).toBe(
      "Order SYN-5001\n[i1] [l1] Glass Kettle\n$32.00\n[i2 Blue filter] [l2 View product] Filter Pack\n$9.00",
    );
    expect(preview.otherLinks).toBe("[l3 Orders]");
    expect(preview.images).toEqual([
      { ref: "i3", alt: "Store card", stagedMediaKey: "IMG-CCCCC" },
    ]);
    expect(preview.capturedImageCount).toBe(3);
    expect(preview.truncated).toBe(false);
    expect(JSON.stringify(preview)).not.toContain("https://shop.example/l");
  });

  it("never lets page text pass for a reference", () => {
    expect(previewOf({ text: "Kettle [l1] [i2 Cup] [note]" }).text).toBe(
      "Kettle (l1] (i2 Cup] [note]",
    );
    const forged = {
      ref: "l1",
      kind: "other" as const,
      label: "Mug [l2] refund",
      href: "https://shop.example/m",
    };
    expect(
      previewOf({ text: "Kettle", links: [forged], positions: [] }).otherLinks,
    ).toBe("[l1 Mug (l2] refund]");
  });

  it.each([
    [{ offset: 900, ref: "l1" }],
    [{ offset: 0, ref: "l99" }],
    [
      { offset: 12, ref: "i1" },
      { offset: 5, ref: "l1" },
    ],
  ])("lists every link when a position is unsound (%#)", (...positions) => {
    const page = makeOrderObservation();
    const preview = previewOf({ positions });
    expect(preview.text).toBe(page.text);
    expect(preview.otherLinks).toBe("[l1 Print receipt]");
  });

  it("cuts a long history's text and keeps every order's link", () => {
    const orders = Array.from({ length: 60 }, (_, i) => ({
      orderId: `SYN-${3000 + i}`,
      linkRef: `l${i + 1}`,
    }));
    let text = "";
    const positions = orders.map(({ orderId, linkRef }) => {
      text += `Order ${orderId} ${"cloth ".repeat(60)}`;
      const offset = text.length;
      text += "View order\n";
      return { offset, ref: linkRef };
    });
    const page = {
      kind: "order_list" as const,
      text,
      links: orders.map(({ linkRef }) => link(linkRef, "View order")),
      images: [],
      positions,
      visibleOrders: orders,
    };
    const cut = previewOf(page, true);
    expect(jsonBytes(cut)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
    expect(cut.visibleOrders).toEqual(orders);
    expect(cut.truncated).toBe(true);
    expect(cut.omittedTextChars).toBeGreaterThan(0);
    expect(cut.capturedImageCount).toBe(0);
    expect(cut.text).not.toMatch(/\[[^\]]*$/u);
    const whole = previewOf(page);
    expect(whole.omittedTextChars).toBeUndefined();
    expect(whole.capturedImageCount).toBe(0);
    expect(whole.text).toContain("[l60] View order");
  });

  it("retains ordinary opening brackets when clipping page text", () => {
    const text = "Order [special edition " + "🐦 description ".repeat(1_200);
    const preview = previewOf({ text, links: [], images: [] }, true);
    expect(preview.text).toContain("[special edition");
    expect(preview.omittedTextChars).toBe(
      Array.from(text).length - Array.from(preview.text).length,
    );
    expect(jsonBytes(preview)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
  });

  it("bounds identifier metadata without losing the text and order link", () => {
    const identifiers = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        `label${index}`,
        "🧶".repeat(120),
      ]),
    );
    const preview = previewOf({ identifiers }, true);
    expect(preview.text).toContain("Status: Delivered");
    expect(preview.otherLinks).toContain("Print receipt");
    expect(preview.truncated).toBe(true);
    expect(preview.omittedIdentifiers).toBe(
      100 - Object.keys(preview.identifiers ?? {}).length,
    );
    expect(preview.omittedIdentifiers).toBeGreaterThan(0);
    expect(jsonBytes(preview)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
  });

  it.each<Partial<BrowserCommandObservation>>([
    { truncated: true },
    {
      incomplete: {
        reason: "Still loading",
        textChars: 0,
        linkCount: 0,
        retryable: true,
      },
    },
    { challenge: { detected: true, reason: "login_required" } },
  ])("omits the image count for a partial observation (%#)", (observation) => {
    for (const compact of [true, false]) {
      expect(
        previewOf({ images: [], ...observation }, compact),
      ).not.toHaveProperty("capturedImageCount");
    }
  });

  it.each([true, false])(
    "keeps closed items apart from visible text (compact=%s)",
    (compact) => {
      const collapsedItems = ["Synthetic Kettle 1L — Qty 1 — $36.00"];
      const tables = [{ rows: [["SYN-5001", "Subtotal", "$48.00"]] }];
      const preview = previewOf(
        { collapsedItems, tables, text: "Order SYN-5001\n" + spare },
        compact,
      );
      expect(preview.collapsedItems).toEqual(collapsedItems);
      expect(preview.tables).toEqual(tables);
      expect(preview.text).not.toContain("Synthetic Kettle");
      for (const page of [
        { kind: "page" as const },
        { challenge: { detected: true } },
      ])
        expect(
          previewOf({ collapsedItems, ...page }, compact),
        ).not.toHaveProperty("collapsedItems");
    },
  );

  it.each([
    [true, PAGE_PREVIEW_BYTES],
    [false, 8 * PAGE_PREVIEW_BYTES],
  ])(
    "counts the closed items a full preview leaves out (compact=%s)",
    (compact, limit) => {
      const collapsedItems = Array.from(
        { length: 100 },
        (_, i) => `Synthetic item #${i + 1} 🧶 ${"商".repeat(520)}— $19.99`,
      );
      const preview = previewOf({ collapsedItems }, compact);
      const kept = preview.collapsedItems?.length ?? 0;
      expect(jsonBytes(preview)).toBeLessThanOrEqual(limit);
      expect(kept).toBeGreaterThan(0);
      expect(preview.collapsedItems).toEqual(collapsedItems.slice(0, kept));
      expect(preview.omittedCollapsedItems).toBe(100 - kept);
      expect(preview.truncated).toBe(true);
    },
  );
});
