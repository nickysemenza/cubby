import { createHash } from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  detectPdfHeadings,
  extractPdfPagesFromDocument,
  extractTextLayerPdf,
  groupPdfTextItemsToLines,
  MIN_TEXT_LAYER_CHARS,
  type PdfDocumentLike,
  type PdfTextItem,
} from "./pdf-pages";

function textItem(
  str: string,
  x: number,
  y: number,
  options: { fontSize?: number; width?: number } = {},
): PdfTextItem {
  const fontSize = options.fontSize ?? 12;
  return {
    str,
    transform: [fontSize, 0, 0, fontSize, x, y],
    height: fontSize,
    width: options.width ?? str.length * fontSize * 0.5,
  };
}

/** Build a tiny valid PDF 1.4 document with one Helvetica text page. */
function buildSyntheticPdf(
  lines: readonly { text: string; size: number; y: number }[],
): Uint8Array {
  const escaped = (value: string) =>
    value
      .replaceAll("\\", "\\\\")
      .replaceAll("(", "\\(")
      .replaceAll(")", "\\)");

  const streamCommands = lines
    .map(
      (line) =>
        `BT /F1 ${line.size} Tf 1 0 0 1 72 ${line.y} Tm (${escaped(line.text)}) Tj ET`,
    )
    .join("\n");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${streamCommands.length} >>\nstream\n${streamCommands}\nendstream\nendobj\n`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let index = 1; index < offsets.length; index += 1) {
    pdf += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

describe("groupPdfTextItemsToLines", () => {
  it("sorts items top-to-bottom by Y and left-to-right by X within line-height tolerance", () => {
    const items = [
      textItem("bake for 20 minutes.", 190, 640, { fontSize: 11, width: 110 }),
      textItem("Stir well and", 72, 641.2, { fontSize: 11, width: 80 }),
      textItem("Roast Carrots", 72, 720, { fontSize: 20, width: 130 }),
      textItem("2 lb carrots, peeled", 72, 680, { fontSize: 11, width: 100 }),
      // Marked-content non-text object should be ignored cleanly.
      { type: "beginMarkedContent", id: "p0" },
      // Whitespace-only item should be ignored.
      textItem("   ", 160, 680, { fontSize: 11, width: 5 }),
    ];

    const lines = groupPdfTextItemsToLines(items);
    expect(lines.map((line) => line.text)).toEqual([
      "Roast Carrots",
      "2 lb carrots, peeled",
      "Stir well and bake for 20 minutes.",
    ]);
    expect(lines[0]?.fontSize).toBeCloseTo(20, 1);
    expect(lines[1]?.fontSize).toBeCloseTo(11, 1);
  });

  it("joins adjacent kerning fragments without inserting spurious spaces", () => {
    const items = [
      textItem("Sou", 72, 700, { fontSize: 12, width: 20 }),
      textItem("rdough", 92, 700, { fontSize: 12, width: 36 }),
      textItem("Bread", 136, 700, { fontSize: 12, width: 32 }),
    ];

    const lines = groupPdfTextItemsToLines(items);
    expect(lines.map((line) => line.text)).toEqual(["Sourdough Bread"]);
  });

  it("recovers font size from transform matrix when height is omitted", () => {
    const items: PdfTextItem[] = [
      { str: "Chapter One", transform: [18, 0, 0, 18, 72, 740] },
      { str: "Body copy line", transform: [10, 0, 0, 10, 72, 700] },
    ];

    const lines = groupPdfTextItemsToLines(items);
    expect(lines[0]?.fontSize).toBeCloseTo(18, 1);
    expect(lines[1]?.fontSize).toBeCloseTo(10, 1);
  });
});

describe("detectPdfHeadings", () => {
  it("detects lines significantly larger than body font size and skips numeric-only lines", () => {
    const lines = [
      { text: "14", x: 520, y: 760, fontSize: 18 },
      { text: "Braised Short Ribs", x: 72, y: 720, fontSize: 18 },
      {
        text: "Season the short ribs generously with kosher salt and freshly ground black pepper.",
        x: 72,
        y: 680,
        fontSize: 11,
      },
      {
        text: "Sear in a heavy Dutch oven over medium-high heat until deeply browned on all sides.",
        x: 72,
        y: 660,
        fontSize: 11,
      },
      { text: "For the Gremolata", x: 72, y: 620, fontSize: 14 },
      { text: "Braised Short Ribs", x: 72, y: 580, fontSize: 18 },
    ];

    expect(detectPdfHeadings(lines)).toEqual([
      "Braised Short Ribs",
      "For the Gremolata",
    ]);
  });
});

describe("extractPdfPagesFromDocument", () => {
  it("builds PageInput entries with headings and document metadata", async () => {
    const doc: PdfDocumentLike = {
      numPages: 2,
      async getPage(pageNumber) {
        if (pageNumber === 1) {
          return {
            async getTextContent() {
              return {
                items: [
                  textItem("Weeknight Pantry Pasta", 72, 740, { fontSize: 20 }),
                  textItem(
                    "1 pound dried rigatoni, 3 tablespoons olive oil, 4 cloves garlic thinly sliced.",
                    72,
                    700,
                    { fontSize: 11 },
                  ),
                ],
              };
            },
          };
        }
        return {
          async getTextContent() {
            return {
              items: [
                textItem("Method", 72, 740, { fontSize: 16 }),
                textItem(
                  "Boil salted water, cook pasta until al dente, toss with toasted garlic oil and pecorino.",
                  72,
                  700,
                  { fontSize: 11 },
                ),
              ],
            };
          },
        };
      },
      async getMetadata() {
        return {
          info: {
            Title: "Synthetic Kitchen Manual",
            Author: "Alex Cook; Jamie Baker",
            Subject: "Everyday Cooking",
          },
        };
      },
    };

    const extracted = await extractPdfPagesFromDocument(
      doc,
      "manual.pdf",
      "a".repeat(64),
    );

    expect(extracted.metadata.sha256).toBe("a".repeat(64));
    expect(extracted.metadata).toEqual({
      label: "manual.pdf",
      title: "Synthetic Kitchen Manual",
      authors: ["Alex Cook", "Jamie Baker"],
      subjects: ["Everyday Cooking"],
      sha256: "a".repeat(64),
    });
    expect(extracted.pages).toEqual([
      {
        page_number: 1,
        text: "Weeknight Pantry Pasta\n1 pound dried rigatoni, 3 tablespoons olive oil, 4 cloves garlic thinly sliced.",
        headings: ["Weeknight Pantry Pasta"],
      },
      {
        page_number: 2,
        text: "Method\nBoil salted water, cook pasta until al dente, toss with toasted garlic oil and pecorino.",
        headings: ["Method"],
      },
    ]);
  });

  it("rejects scanned image-only PDFs below the minimum text threshold", async () => {
    const shortText = "x".repeat(MIN_TEXT_LAYER_CHARS - 1);
    const scannedDoc: PdfDocumentLike = {
      numPages: 2,
      async getPage(pageNumber) {
        return {
          async getTextContent() {
            return {
              items:
                pageNumber === 1
                  ? [textItem(shortText, 72, 700, { fontSize: 11 })]
                  : [],
            };
          },
        };
      },
    };

    await expect(
      extractPdfPagesFromDocument(scannedDoc, "scanned.pdf", "b".repeat(64)),
    ).rejects.toThrow(
      "This PDF has no embedded text layer (scanned image PDFs are not supported yet).",
    );
  });
});

describe("extractTextLayerPdf", () => {
  it("extracts text pages and SHA-256 from real synthetic PDF bytes using pdfjs-dist", async () => {
    const bytes = buildSyntheticPdf([
      { text: "Lemon Ricotta Pancakes", size: 20, y: 740 },
      {
        text: "1 cup whole-milk ricotta, 2 large eggs, 3/4 cup buttermilk, 1 cup all-purpose flour.",
        size: 11,
        y: 700,
      },
      {
        text: "Whisk wet ingredients with lemon zest, fold in dry ingredients, and griddle until golden.",
        size: 11,
        y: 680,
      },
    ]);

    const expectedHash = createHash("sha256").update(bytes).digest("hex");
    const result = await extractTextLayerPdf(bytes, "pancakes.pdf");

    expect(result.metadata.label).toBe("pancakes.pdf");
    expect(result.metadata.sha256).toBe(expectedHash);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]?.page_number).toBe(1);
    expect(result.pages[0]?.text).toContain("Lemon Ricotta Pancakes");
    expect(result.pages[0]?.text).toContain("whole-milk ricotta");
    expect(result.pages[0]?.headings).toEqual(["Lemon Ricotta Pancakes"]);
  });
});
