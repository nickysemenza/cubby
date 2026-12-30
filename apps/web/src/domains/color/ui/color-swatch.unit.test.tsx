import type {
  ProductColorDrawing,
  ProductColorFact,
} from "@cubby/schemas/color";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { isMixedName, shadeSourceText } from "./color-copy";
import { ColorLabel, ColorSwatch } from "./color-swatch";

const SAMPLES: readonly {
  readonly kind: ProductColorDrawing["kind"];
  readonly pattern: ProductColorFact["pattern"];
  readonly hexes: string[];
  readonly copy: string;
  readonly svgViewBox?: "sized" | "fixed";
}[] = [
  {
    kind: "clear",
    pattern: "unknown",
    hexes: [],
    copy: "See-through",
    svgViewBox: "sized",
  },
  {
    kind: "rainbow",
    pattern: "many",
    hexes: [],
    copy: "Several colors",
    svgViewBox: "fixed",
  },
  {
    kind: "segments",
    pattern: "many",
    hexes: ["#242428", "#F5F5F3", "#273C60"],
    copy: "Several colors",
  },
  {
    kind: "stripe",
    pattern: "unknown",
    hexes: ["#9ED9B0", "#F5F5F3"],
    copy: "Patterned",
  },
  {
    kind: "plaid",
    pattern: "unknown",
    hexes: ["#242428", "#A7A9AD"],
    copy: "Patterned",
  },
  {
    kind: "dots",
    pattern: "unknown",
    hexes: ["#CF7596", "#F5F5F3"],
    copy: "Patterned",
    svgViewBox: "sized",
  },
  {
    kind: "leopard",
    pattern: "unknown",
    hexes: ["#D2A565", "#5B3A22"],
    copy: "Patterned",
    svgViewBox: "sized",
  },
  {
    kind: "snake",
    pattern: "unknown",
    hexes: ["#D2A565", "#5B3A22"],
    copy: "Patterned",
    svgViewBox: "sized",
  },
];

const SIZE_EXPECTATIONS = [
  ["sm", "size-3", "rounded-full", "0 0 12 12"],
  ["md", "size-5.5", "rounded-[5px]", "0 0 22 22"],
  ["lg", "size-10", "rounded-md", "0 0 40 40"],
] as const;

describe("ColorSwatch", () => {
  it.each(SAMPLES)(
    "draws $kind at sm, md and lg without colliding SVG ids",
    ({ kind, pattern, hexes, svgViewBox }) => {
      for (const [size, sizeClass, radiusClass, viewBox] of SIZE_EXPECTATIONS) {
        const { container } = render(
          <ColorSwatch
            color={{ pattern, hexes: [], drawing: { kind, hexes } }}
            size={size}
          />,
        );
        const swatch = container.firstElementChild as HTMLElement | null;
        expect(swatch).not.toBeNull();
        expect(swatch).toHaveAttribute("aria-hidden", "true");
        expect(swatch).toHaveClass(sizeClass, radiusClass);
        expect(swatch).not.toHaveClass("border-dashed");
        expect(swatch!.querySelectorAll("[id]")).toHaveLength(0);

        const expectedViewBox =
          svgViewBox === "fixed"
            ? "0 0 24 24"
            : svgViewBox === "sized"
              ? viewBox
              : null;
        expect(
          swatch!.querySelector("svg")?.getAttribute("viewBox") ?? null,
        ).toBe(expectedViewBox);
      }
    },
  );

  it("renders expected geometry and colors for each drawing kind", () => {
    // clear: checkerboard SVG using light-dark() colors
    const clearSm = render(
      <ColorSwatch
        color={{
          pattern: "unknown",
          hexes: [],
          drawing: { kind: "clear", hexes: [] },
        }}
        size="sm"
      />,
    );
    const clearRect = clearSm.container.querySelector("rect");
    const clearPath = clearSm.container.querySelector("path");
    expect(clearRect?.getAttribute("fill")).toContain("light-dark(");
    expect(clearPath?.getAttribute("fill")).toContain("light-dark(");
    // 3x3 checker has 4 dark squares (4 M commands)
    expect(clearPath?.getAttribute("d")?.match(/M/gu)).toHaveLength(4);

    const clearMd = render(
      <ColorSwatch
        color={{
          pattern: "unknown",
          hexes: [],
          drawing: { kind: "clear", hexes: [] },
        }}
        size="md"
      />,
    );
    // 4x4 checker has 8 dark squares
    expect(
      clearMd.container.querySelector("path")?.getAttribute("d")?.match(/M/gu),
    ).toHaveLength(8);

    // rainbow: 6-wedge fan
    const rainbow = render(
      <ColorSwatch
        color={{
          pattern: "many",
          hexes: [],
          drawing: { kind: "rainbow", hexes: [] },
        }}
      />,
    );
    expect(rainbow.container.querySelectorAll("path")).toHaveLength(6);

    // segments: 4 vertical bands
    const segments = render(
      <ColorSwatch
        color={{
          pattern: "many",
          hexes: [],
          drawing: {
            kind: "segments",
            hexes: ["#F5F5F3", "#50804C", "#A7A9AD", "#273C60"],
          },
        }}
      />,
    );
    const segStyle = (
      segments.container.firstElementChild as HTMLElement
    ).getAttribute("style");
    expect(segStyle).toContain("linear-gradient(90deg");
    expect(segStyle).toContain("25%");
    expect(segStyle).toContain("75%");

    // stripe: diagonal repeating linear gradient
    const stripe = render(
      <ColorSwatch
        color={{
          pattern: "unknown",
          hexes: [],
          drawing: { kind: "stripe", hexes: ["#9ED9B0", "#F5F5F3"] },
        }}
        size="md"
      />,
    );
    expect(
      (stripe.container.firstElementChild as HTMLElement).getAttribute("style"),
    ).toContain("repeating-linear-gradient(135deg");

    // plaid: crossed vertical & horizontal band gradients over base
    const plaid = render(
      <ColorSwatch
        color={{
          pattern: "unknown",
          hexes: [],
          drawing: { kind: "plaid", hexes: ["#242428", "#A7A9AD"] },
        }}
      />,
    );
    const plaidStyle = (
      plaid.container.firstElementChild as HTMLElement
    ).getAttribute("style");
    expect(plaidStyle).toContain("linear-gradient(90deg");
    expect(plaidStyle).toContain("linear-gradient(180deg");

    // dots: base fill plus dot path
    const dots = render(
      <ColorSwatch
        color={{
          pattern: "unknown",
          hexes: [],
          drawing: { kind: "dots", hexes: ["#CF7596", "#F5F5F3"] },
        }}
        size="md"
      />,
    );
    expect(dots.container.querySelector("path")).toHaveAttribute(
      "fill",
      "#F5F5F3",
    );

    // leopard: 2 / 6 / 9 rosettes per size
    for (const [size, count] of [
      ["sm", 2],
      ["md", 6],
      ["lg", 9],
    ] as const) {
      const leopard = render(
        <ColorSwatch
          color={{
            pattern: "unknown",
            hexes: [],
            drawing: { kind: "leopard", hexes: ["#D2A565", "#5B3A22"] },
          }}
          size={size}
        />,
      );
      expect(leopard.container.querySelectorAll("circle")).toHaveLength(count);
    }

    // snake: two alternating diamond scale paths
    const snake = render(
      <ColorSwatch
        color={{
          pattern: "unknown",
          hexes: [],
          drawing: { kind: "snake", hexes: ["#D2A565", "#5B3A22"] },
        }}
      />,
    );
    expect(snake.container.querySelectorAll("path")).toHaveLength(2);
  });

  it("keeps legacy output when drawing is null or absent", () => {
    for (const drawing of [null, undefined] as const) {
      const solid = render(
        <ColorSwatch
          color={{ pattern: "solid", hexes: ["#0078BF"], drawing }}
        />,
      );
      expect(
        (solid.container.firstElementChild as HTMLElement).style.background,
      ).toBe("rgb(0, 120, 191)");
      expect(solid.container.querySelector("svg")).toBeNull();

      const split = render(
        <ColorSwatch
          color={{
            pattern: "split",
            hexes: ["#242428", "#B69542"],
            drawing,
          }}
        />,
      );
      expect(
        (split.container.firstElementChild as HTMLElement).getAttribute(
          "style",
        ),
      ).toContain(
        "linear-gradient(90deg, rgb(36, 36, 40) 50%, rgb(182, 149, 66) 50%)",
      );

      const unknown = render(
        <ColorSwatch color={{ pattern: "unknown", hexes: [], drawing }} />,
      );
      expect(unknown.container.firstElementChild).toHaveClass("border-dashed");

      const many = render(
        <ColorSwatch color={{ pattern: "many", hexes: [], drawing }} />,
      );
      expect(many.container.firstElementChild).toBeNull();
    }
  });

  it.each([
    [
      "unrecognized kind",
      { kind: "herringbone", hexes: ["#242428", "#F5F5F3"] },
    ],
    ["missing hexes for stripe", { kind: "stripe", hexes: [] }],
    ["single hex for stripe", { kind: "stripe", hexes: ["#242428"] }],
    ["single hex for segments", { kind: "segments", hexes: ["#242428"] }],
    ["invalid hex value", { kind: "dots", hexes: ["red", "#F5F5F3"] }],
    [
      "too many hexes",
      {
        kind: "segments",
        hexes: ["#111111", "#222222", "#333333", "#444444", "#555555"],
      },
    ],
    ["non-array hexes", { kind: "clear", hexes: null }],
  ] as const)("falls back safely on malformed drawing (%s)", (_, malformed) => {
    const solidFallback = render(
      <ColorSwatch
        color={{
          pattern: "solid",
          hexes: ["#0078BF"],
          drawing: malformed as unknown as ProductColorDrawing,
        }}
      />,
    );
    expect(
      (solidFallback.container.firstElementChild as HTMLElement).style
        .background,
    ).toBe("rgb(0, 120, 191)");
    expect(solidFallback.container.querySelector("svg")).toBeNull();

    const unknownFallback = render(
      <ColorSwatch
        color={{
          pattern: "unknown",
          hexes: [],
          drawing: malformed as unknown as ProductColorDrawing,
        }}
      />,
    );
    expect(unknownFallback.container.firstElementChild).toHaveClass(
      "border-dashed",
    );

    const manyFallback = render(
      <ColorSwatch
        color={{
          pattern: "many",
          hexes: [],
          drawing: malformed as unknown as ProductColorDrawing,
        }}
      />,
    );
    expect(manyFallback.container.firstElementChild).toBeNull();
  });

  it("renders ColorLabel with aria-hidden swatch and visible name", () => {
    const { container, getByText } = render(
      <ColorLabel
        color={{
          name: "Mint stripe",
          families: ["Green"],
          pattern: "unknown",
          hexes: [],
          drawing: { kind: "stripe", hexes: ["#9ED9B0", "#F5F5F3"] },
        }}
      />,
    );
    expect(getByText("Mint stripe")).toBeVisible();
    const swatch = container.querySelector('[aria-hidden="true"]');
    expect(swatch).not.toBeNull();
  });
});

describe("color-copy", () => {
  it.each(SAMPLES)(
    "describes $kind as '$copy' instead of 'No shade yet'",
    ({ kind, pattern, hexes, copy }) => {
      expect(
        shadeSourceText(null, {
          from: null,
          pattern,
          drawing: { kind, hexes },
        }),
      ).toBe(copy);
    },
  );

  it("falls back to existing copy when drawing is absent or malformed", () => {
    expect(
      shadeSourceText(null, { from: null, pattern: "unknown", drawing: null }),
    ).toBe("No shade yet");
    expect(
      shadeSourceText(null, { from: null, pattern: "many", drawing: null }),
    ).toBe("Several colors");
    expect(
      shadeSourceText(null, {
        from: null,
        pattern: "unknown",
        drawing: { kind: "stripe", hexes: [] },
      }),
    ).toBe("No shade yet");
    expect(
      shadeSourceText(
        { hex: "#82263A", source: "photo" },
        { from: "brand", pattern: "solid", drawing: null },
      ),
    ).toBe("From a photo");
    expect(
      shadeSourceText(null, { from: "word", pattern: "solid", drawing: null }),
    ).toBe("Uses the typical shade");
    expect(
      shadeSourceText(null, {
        from: "family",
        pattern: "solid",
        drawing: null,
      }),
    ).toBe("Uses the family’s standard shade");
  });

  it("treats segments as mixed names and keeps non-segment drawings distinct", () => {
    expect(
      isMixedName(null, {
        pattern: "many",
        drawing: { kind: "segments", hexes: ["#242428", "#F5F5F3", "#273C60"] },
      }),
    ).toBe(true);
    expect(
      isMixedName(null, {
        pattern: "unknown",
        drawing: { kind: "segments", hexes: ["#242428", "#F5F5F3", "#273C60"] },
      }),
    ).toBe(true);
    expect(isMixedName(null, { pattern: "split", drawing: null })).toBe(true);
    expect(isMixedName(null, { pattern: "many", drawing: null })).toBe(true);
    expect(
      isMixedName(null, {
        pattern: "many",
        drawing: { kind: "rainbow", hexes: [] },
      }),
    ).toBe(false);
    expect(
      isMixedName(null, {
        pattern: "unknown",
        drawing: { kind: "clear", hexes: [] },
      }),
    ).toBe(false);
    expect(
      isMixedName(null, {
        pattern: "unknown",
        drawing: { kind: "stripe", hexes: ["#9ED9B0", "#F5F5F3"] },
      }),
    ).toBe(false);
  });
});
