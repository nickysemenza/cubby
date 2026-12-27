import {
  browserCommandObservation,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  PAGE_PREVIEW_BYTES,
  savedSection,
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

describe("summarizeObservationForModel collapsedItems", () => {
  it("preserves collapsedItems separately on order pages without altering text or navigation", () => {
    const collapsedItems = [
      "Synthetic Kettle 1L — Qty 1 — $36.00",
      "Synthetic Filter Pack — Qty 2 — $12.00",
    ];
    const obs = makeOrderObservation({ collapsedItems });

    for (const compact of [false, "auto", true] as const) {
      const preview = summarizeObservationForModel("p1", obs, compact) as {
        collapsedItems?: string[];
        omittedCollapsedItems?: number;
        text: string;
        links: Array<{ ref: string; label: string }>;
      };
      expect(preview.collapsedItems).toEqual(collapsedItems);
      expect(preview.omittedCollapsedItems).toBeUndefined();
      expect(preview.text).toBe(obs.text);
      expect(preview.text).not.toContain("Synthetic Kettle");
      expect(preview.links).toHaveLength(1);
      expect(preview.links[0]).toMatchObject({
        ref: "l1",
        label: "Print receipt",
      });
    }

    const withoutCollapsed = summarizeObservationForModel(
      "p1",
      makeOrderObservation({ collapsedItems: [] }),
      true,
    ) as Record<string, unknown>;
    expect(withoutCollapsed).not.toHaveProperty("collapsedItems");
    expect(withoutCollapsed).not.toHaveProperty("omittedCollapsedItems");
  });

  it.each(["order_list", "product", "recipe", "pdf", "page"] as const)(
    "omits collapsedItems on non-order %s pages",
    (kind) => {
      const base = makeOrderObservation({ kind });
      const withCollapsed = makeOrderObservation({
        kind,
        collapsedItems: ["Synthetic hidden item — $19.00"],
      });

      for (const compact of [false, "auto", true] as const) {
        const preview = summarizeObservationForModel(
          "p1",
          withCollapsed,
          compact,
        ) as Record<string, unknown>;
        expect(preview).toEqual(
          summarizeObservationForModel("p1", base, compact),
        );
        expect(preview).not.toHaveProperty("collapsedItems");
        expect(preview).not.toHaveProperty("omittedCollapsedItems");
      }
    },
  );

  it("omits collapsedItems when a login or captcha challenge is detected", () => {
    const obs = makeOrderObservation({
      challenge: { detected: true, reason: "login_required" },
      collapsedItems: ["Synthetic hidden item — $19.00"],
    });
    for (const compact of [false, "auto", true] as const) {
      const preview = summarizeObservationForModel(
        "p1",
        obs,
        compact,
      ) as Record<string, unknown>;
      expect(preview).not.toHaveProperty("collapsedItems");
      expect(preview).not.toHaveProperty("omittedCollapsedItems");
    }
  });

  it("preserves collapsedItems in compact preview when visible text and links overflow", () => {
    const collapsedItems = [
      "Synthetic Kettle 1L — Qty 1 — $36.00",
      "Synthetic Mug Set — Qty 1 — $24.00",
      "Synthetic Saucer — Qty 2 — $14.00",
    ];
    const links = Array.from({ length: 65 }, (_, index) => ({
      ref: `l${index + 1}`,
      kind: index === 0 ? ("receipt" as const) : ("other" as const),
      label:
        index === 0
          ? "Print receipt"
          : `Navigation link ${index} ${"x".repeat(95)}`,
      href: `https://shop.example/nav/${index}`,
    }));
    const obs = makeOrderObservation({
      text: `Order SYN-5001 visible header only.\n${"Policy filler text. ".repeat(500)}`,
      links,
      collapsedItems,
    });
    expect(jsonBytes(obs)).toBeGreaterThan(PAGE_PREVIEW_BYTES);

    const preview = summarizeObservationForModel("p1", obs, true) as {
      collapsedItems?: string[];
      omittedCollapsedItems?: number;
      links: Array<{ ref: string; label: string }>;
      omittedLinks?: number;
      text: string;
      truncated: boolean;
    };
    expect(jsonBytes(preview)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
    expect(preview.truncated).toBe(true);
    expect(preview.collapsedItems).toEqual(collapsedItems);
    expect(preview.omittedCollapsedItems).toBeUndefined();
    expect(preview.text).not.toContain("Synthetic Kettle");
    expect(preview.links[0]).toMatchObject({
      ref: "l1",
      label: "Print receipt",
    });
    expect(preview.omittedLinks).toBe(links.length - preview.links.length);
    expect(preview.omittedLinks).toBeGreaterThan(0);
  });

  it.each([
    [true, PAGE_PREVIEW_BYTES],
    ["auto", 64_000],
    [false, 64_000],
  ] as const)(
    "keeps whole folded rows within the byte budget for compact=%s",
    (mode, limit) => {
      const collapsedItems = Array.from(
        { length: 100 },
        (_, index) =>
          `Synthetic item #${index + 1} 🧶 ${"商".repeat(280)}— $19.99`,
      );
      const obs = makeOrderObservation({ collapsedItems });

      const preview = summarizeObservationForModel("p1", obs, mode) as {
        collapsedItems?: string[];
        omittedCollapsedItems?: number;
        truncated: boolean;
      };
      expect(jsonBytes(preview)).toBeLessThanOrEqual(limit);
      expect(preview.truncated).toBe(true);
      expect(preview.collapsedItems?.length).toBeGreaterThan(0);
      expect(preview.collapsedItems?.length).toBeLessThan(
        collapsedItems.length,
      );
      expect(preview.collapsedItems).toEqual(
        collapsedItems.slice(0, preview.collapsedItems!.length),
      );
      expect(preview.omittedCollapsedItems).toBe(
        collapsedItems.length - preview.collapsedItems!.length,
      );
    },
  );

  it("keeps tables and reports omittedCollapsedItems when collapsedItems overflow a tabled order", () => {
    const tables = [
      {
        caption: "Order summary",
        rows: [["SYN-5001", "Subtotal", "$48.00"]],
        rowAssets: [{ row: 0, linkRefs: ["l1"], imageRef: "i1" }],
      },
    ];
    const collapsedItems = Array.from(
      { length: 35 },
      (_, index) =>
        `Synthetic collapsed row #${index + 1} ${"spec ".repeat(55)}— $12.00`,
    );
    const obs = makeOrderObservation({ tables, collapsedItems });

    const preview = summarizeObservationForModel("p1", obs, true) as {
      tables?: typeof tables;
      collapsedItems?: string[];
      omittedCollapsedItems?: number;
      links: Array<{ ref: string }>;
    };
    expect(jsonBytes(preview)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
    expect(preview.tables).toEqual(tables);
    expect(preview.links).toHaveLength(1);
    expect(preview.collapsedItems?.length).toBeGreaterThan(0);
    expect(preview.omittedCollapsedItems).toBe(
      collapsedItems.length - preview.collapsedItems!.length,
    );
  });

  it("trims visible excerpt when needed to fit collapsedItems under byte budget", () => {
    const collapsedItems = [
      "Synthetic Kettle 1L — Qty 1 — $36.00",
      "Synthetic Filter Pack — Qty 2 — $12.00",
    ];
    const identifiers = Object.fromEntries(
      Array.from({ length: 29 }, (_, index) => [
        `id_${index}`,
        "S".repeat(220),
      ]),
    );
    const obs = makeOrderObservation({
      identifiers,
      text: `Order SYN-5001\n${"Visible shipping note. ".repeat(100)}`,
      collapsedItems,
    });

    const preview = summarizeObservationForModel("p1", obs, true) as {
      collapsedItems?: string[];
      omittedCollapsedItems?: number;
      text?: string;
    };
    expect(jsonBytes(preview)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
    expect(preview.collapsedItems).toEqual(collapsedItems);
    expect(preview.omittedCollapsedItems).toBeUndefined();
    expect(preview.text?.length).toBeGreaterThan(0);
    expect(preview.text?.length).toBeLessThan(1200);
    expect(preview.text ?? "").not.toContain("Synthetic Kettle");
  });

  it("reports omittedCollapsedItems when base preview alone exceeds byte budget", () => {
    const collapsedItems = ["Synthetic Kettle 1L — $36.00"];
    const obs = makeOrderObservation({
      title: "商".repeat(400),
      finalUrl: "https://shop.example/" + "商".repeat(1980),
      images: Array.from({ length: 40 }, (_, index) => ({
        ...makeOrderObservation().images[0]!,
        ref: `i${index + 1}`,
      })),
      collapsedItems,
    });

    const preview = summarizeObservationForModel("p1", obs, true) as {
      collapsedItems?: string[];
      omittedCollapsedItems?: number;
      truncated: boolean;
    };
    expect(jsonBytes(preview)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
    expect(preview.truncated).toBe(true);
    expect(preview.collapsedItems).toBeUndefined();
    expect(preview.omittedCollapsedItems).toBe(collapsedItems.length);
  });
});

it("reads only the requested saved section and preserves its observation time", () => {
  const page = makeOrderObservation({
    headings: ["Order", "Contents", "Returns"],
    text: "Order\nContents\nTea\nTea\nReturns\nOther items",
  });
  expect(savedSection("p2", page, "contents")).toEqual({
    pageRef: "p2",
    observedAt: page.observedAt,
    source: "saved",
    text: "Contents\nTea\nTea",
    truncated: false,
  });
  expect(
    savedSection(
      "p2",
      { ...page, text: "Contents\nReturns\nOther items" },
      "Contents",
    ),
  ).toBeUndefined();
});

it("leaves ambiguous or partial sections for Chrome", () => {
  const page = makeOrderObservation();
  for (const changes of [
    { headings: [...page.headings, ...page.headings] },
    { text: page.text + "\nOrder summary" },
    { text: "See Order summary below" },
    { challenge: { detected: true, reason: "login_required" as const } },
    { truncated: true },
  ]) {
    expect(
      savedSection("p1", { ...page, ...changes }, "Order summary"),
    ).toBeUndefined();
  }
});

describe("summarizeObservationForModel order-detail positions", () => {
  it("retains valid order-detail photo/link positions including duplicates and non-DOM images", () => {
    const text =
      "Order SYN-5001\nGlass Kettle ¥3,200\nFilter Pack A kr 199\nFilter Pack B Free";
    const positions = [
      { offset: text.indexOf("Glass Kettle"), ref: "l1" },
      { offset: text.indexOf("Glass Kettle"), ref: "i2" },
      { offset: text.indexOf("Filter Pack A"), ref: "i3" },
      { offset: text.indexOf("Filter Pack B"), ref: "i3" },
    ];
    const obs = makeOrderObservation({
      text,
      collapsedItems: ["Matcha Bowl · ¥2,400"],
      images: [
        {
          ref: "i1",
          src: "https://shop.example/images/og-banner.jpg",
          alt: "",
          width: 0,
          height: 0,
          stagedMediaKey: parseShortcodeFor("image", "IMG-AAAAA"),
        },
        {
          ref: "i2",
          src: "https://shop.example/images/kettle.jpg",
          alt: "",
          width: 120,
          height: 120,
          stagedMediaKey: parseShortcodeFor("image", "IMG-BBBBB"),
        },
        {
          ref: "i3",
          src: "https://shop.example/images/shared.jpg",
          alt: "Shared Pack",
          width: 120,
          height: 120,
          stagedMediaKey: parseShortcodeFor("image", "IMG-CCCCC"),
        },
      ],
      positions,
    });

    for (const compact of [false, "auto", true] as const) {
      const preview = summarizeObservationForModel("p1", obs, compact) as {
        positions?: typeof positions;
        flow?: unknown;
        collapsedItems?: string[];
        text: string;
        links: Array<{ ref: string }>;
        images: Array<{ ref: string }>;
      };
      expect(preview.positions).toEqual(positions);
      expect(preview.flow).toBeUndefined();
      expect(preview.collapsedItems).toEqual(["Matcha Bowl · ¥2,400"]);
      expect(preview.text).toBe(text);
      expect(preview.links).toHaveLength(1);
      expect(preview.images).toHaveLength(3);
    }
  });

  it("omits order-detail positions when compact preview overflows or positions are invalid", () => {
    const obs = makeOrderObservation({
      positions: [
        { offset: 0, ref: "l1" },
        { offset: 12, ref: "i1" },
      ],
    });
    const overflowing = makeOrderObservation({
      text: `Order SYN-5001\n${"Policy filler text. ".repeat(500)}`,
      positions: [
        { offset: 0, ref: "l1" },
        { offset: 5000, ref: "i1" },
      ],
    });
    const compactOverflow = summarizeObservationForModel(
      "p1",
      overflowing,
      true,
    ) as Record<string, unknown>;
    expect(jsonBytes(compactOverflow)).toBeLessThanOrEqual(PAGE_PREVIEW_BYTES);
    expect(compactOverflow).not.toHaveProperty("positions");

    const surrogateObs = makeOrderObservation({ text: "Order 🧶 SYN-5001" });
    const badPatches: Partial<BrowserCommandObservation>[] = [
      { positions: [{ offset: -1, ref: "l1" }] },
      { positions: [{ offset: obs.text.length + 1, ref: "l1" }] },
      {
        positions: [
          { offset: 12, ref: "i1" },
          { offset: 5, ref: "l1" },
        ],
      },
      { positions: [{ offset: 0, ref: "l99" }] },
      { challenge: { detected: true, reason: "login_required" } },
      {
        incomplete: {
          reason: "busy_indicator",
          textChars: 10,
          linkCount: 0,
          retryable: true,
        },
      },
    ];
    for (const patch of badPatches) {
      for (const compact of [false, "auto", true] as const) {
        expect(
          summarizeObservationForModel("p1", { ...obs, ...patch }, compact),
        ).not.toHaveProperty("positions");
      }
    }
    expect(
      summarizeObservationForModel(
        "p1",
        {
          ...surrogateObs,
          positions: [{ offset: "Order ".length + 1, ref: "l1" }],
        },
        false,
      ),
    ).not.toHaveProperty("positions");
  });

  it("keeps strict full-ref coverage requirement on order_list observations", () => {
    const obs = makeOrderObservation({
      kind: "order_list",
      positions: [{ offset: 0, ref: "l1" }],
    });
    for (const compact of [false, "auto", true] as const) {
      const preview = summarizeObservationForModel("p1", obs, compact);
      expect(preview).not.toHaveProperty("positions");
      expect(preview).not.toHaveProperty("flow");
    }
  });
});
