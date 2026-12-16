import type {
  BookMetadataInput,
  PageInput,
} from "@cubby/recipebridge/cookbook";
import { sha256Hex } from "@cubby/schemas/values/sha256";

/** Minimum non-whitespace text characters required to treat a PDF as having a text layer. */
export const MIN_TEXT_LAYER_CHARS = 80;

/** Minimum font-size ratio over body text to classify a line as a heading. */
const HEADING_FONT_RATIO = 1.15;

/** Maximum length for a detected heading line. */
const MAX_HEADING_CHARS = 160;

/** Minimal subset of a PDF.js `TextItem` needed for layout reconstruction. */
export type PdfTextItem = {
  str: string;
  transform: readonly number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
  fontName?: string;
};

/** One reconstructed visual text line on a PDF page. */
export type PdfTextLine = {
  text: string;
  x: number;
  y: number;
  fontSize: number;
};

/** Minimal PDF.js page interface for testable document extraction. */
type PdfPageLike = {
  getTextContent: () => Promise<{ items: readonly unknown[] }>;
};

/** Minimal PDF.js document interface for testable document extraction. */
export type PdfDocumentLike = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPageLike>;
  getMetadata?: () => Promise<{ info?: unknown } | null>;
};

/** Result of extracting a text-layer PDF into `open_pages` inputs. */
export type ExtractedTextLayerPdf = {
  pages: PageInput[];
  metadata: BookMetadataInput;
  sha256: string;
};

type PositionedTextItem = {
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
};

type LineCluster = {
  y: number;
  fontSize: number;
  items: PositionedTextItem[];
};

function isPdfTextItem(value: unknown): value is PdfTextItem {
  if (typeof value !== "object" || value === null) return false;
  if (!("str" in value) || typeof value.str !== "string") return false;
  if (!("transform" in value) || !Array.isArray(value.transform)) return false;
  return value.transform.length >= 6;
}

function itemFontSize(item: PdfTextItem): number {
  if (
    typeof item.height === "number" &&
    Number.isFinite(item.height) &&
    item.height > 0
  ) {
    return item.height;
  }
  const a = Number(item.transform[0] ?? 0);
  const b = Number(item.transform[1] ?? 0);
  const c = Number(item.transform[2] ?? 0);
  const d = Number(item.transform[3] ?? 0);
  const verticalScale = Math.hypot(c, d);
  if (Number.isFinite(verticalScale) && verticalScale > 0) return verticalScale;
  const horizontalScale = Math.hypot(a, b);
  if (Number.isFinite(horizontalScale) && horizontalScale > 0) {
    return horizontalScale;
  }
  return 12;
}

function joinLineItems(items: readonly PositionedTextItem[]): string {
  const sorted = [...items].sort((left, right) => left.x - right.x);
  let line = "";
  let previous: PositionedTextItem | undefined;
  for (const item of sorted) {
    if (previous) {
      const endsWithSpace = /\s$/.test(line);
      const startsWithSpace = /^\s/.test(item.text);
      if (!endsWithSpace && !startsWithSpace) {
        const gap =
          previous.width > 0
            ? item.x - (previous.x + previous.width)
            : item.x - previous.x;
        const spaceThreshold =
          previous.width > 0 ? Math.max(1, previous.fontSize * 0.15) : 0;
        if (gap > spaceThreshold) {
          line += " ";
        }
      }
    }
    line += item.text;
    previous = item;
  }
  return line.replace(/\s+/g, " ").trim();
}

function weightedLineFontSize(items: readonly PositionedTextItem[]): number {
  let weightedSum = 0;
  let totalWeight = 0;
  for (const item of items) {
    const weight = item.text.replace(/\s+/g, "").length;
    if (weight <= 0) continue;
    weightedSum += item.fontSize * weight;
    totalWeight += weight;
  }
  if (totalWeight <= 0) return items[0]?.fontSize ?? 12;
  return weightedSum / totalWeight;
}

/**
 * Reconstruct readable lines from raw PDF.js `getTextContent().items` by
 * clustering items within line-height tolerance and sorting lines top-to-bottom
 * (Y descending) and spans left-to-right (X ascending).
 */
export function groupPdfTextItemsToLines(
  items: readonly unknown[],
): PdfTextLine[] {
  const positioned: PositionedTextItem[] = [];
  for (const raw of items) {
    if (!isPdfTextItem(raw)) continue;
    if (raw.str.trim().length === 0) continue;
    const x = Number(raw.transform[4]);
    const y = Number(raw.transform[5]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const width =
      typeof raw.width === "number" &&
      Number.isFinite(raw.width) &&
      raw.width > 0
        ? raw.width
        : 0;
    positioned.push({
      text: raw.str,
      x,
      y,
      width,
      fontSize: itemFontSize(raw),
    });
  }

  positioned.sort((left, right) => {
    if (right.y !== left.y) return right.y - left.y;
    return left.x - right.x;
  });

  const clusters: LineCluster[] = [];
  for (const item of positioned) {
    let matched: LineCluster | undefined;
    for (let index = clusters.length - 1; index >= 0; index -= 1) {
      const candidate = clusters[index];
      if (!candidate) continue;
      const tolerance = Math.max(
        2,
        Math.min(candidate.fontSize, item.fontSize) * 0.45,
      );
      if (Math.abs(candidate.y - item.y) <= tolerance) {
        matched = candidate;
        break;
      }
      if (
        candidate.y - item.y >
        Math.max(candidate.fontSize, item.fontSize) * 2
      ) {
        break;
      }
    }
    if (matched) {
      matched.items.push(item);
      matched.fontSize = Math.max(matched.fontSize, item.fontSize);
    } else {
      clusters.push({ y: item.y, fontSize: item.fontSize, items: [item] });
    }
  }

  clusters.sort((left, right) => right.y - left.y);

  const lines: PdfTextLine[] = [];
  for (const cluster of clusters) {
    const text = joinLineItems(cluster.items);
    if (!text) continue;
    const minX = cluster.items.reduce(
      (min, item) => (item.x < min ? item.x : min),
      cluster.items[0]?.x ?? 0,
    );
    lines.push({
      text,
      x: minX,
      y: cluster.y,
      fontSize: weightedLineFontSize(cluster.items),
    });
  }
  return lines;
}

function estimateBodyFontSize(lines: readonly PdfTextLine[]): number {
  const weighted = lines
    .map((line) => ({
      fontSize: line.fontSize,
      weight: line.text.replace(/\s+/g, "").length,
    }))
    .filter((entry) => entry.weight > 0 && entry.fontSize > 0)
    .sort((left, right) => left.fontSize - right.fontSize);

  const totalWeight = weighted.reduce((sum, entry) => sum + entry.weight, 0);
  if (totalWeight === 0) return 12;

  const midpoint = totalWeight / 2;
  let seen = 0;
  for (const entry of weighted) {
    seen += entry.weight;
    if (seen >= midpoint) return entry.fontSize;
  }
  return weighted[weighted.length - 1]?.fontSize ?? 12;
}

/**
 * Identify heading lines whose font size stands out above the body font size.
 * When `bodyFontSize` is omitted, estimates it as the character-weighted median
 * font size across `lines`.
 */
export function detectPdfHeadings(
  lines: readonly PdfTextLine[],
  bodyFontSize?: number,
): string[] {
  if (lines.length === 0) return [];
  const baseline =
    bodyFontSize !== undefined &&
    Number.isFinite(bodyFontSize) &&
    bodyFontSize > 0
      ? bodyFontSize
      : estimateBodyFontSize(lines);
  const threshold = baseline * HEADING_FONT_RATIO;

  const headings: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (line.fontSize < threshold) continue;
    const text = line.text.trim();
    if (text.length < 2 || text.length > MAX_HEADING_CHARS) continue;
    if (!/\p{L}/u.test(text)) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    headings.push(text);
  }
  return headings;
}

function readMetadataField(info: unknown, key: string): string | undefined {
  if (typeof info !== "object" || info === null || !(key in info)) {
    return undefined;
  }
  const value: unknown = Reflect.get(info, key);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function splitListField(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Extract `PageInput[]` and `BookMetadataInput` from an opened PDF document.
 * Rejects scanned image-only PDFs whose embedded text totals fewer than
 * {@link MIN_TEXT_LAYER_CHARS} non-whitespace characters.
 */
export async function extractPdfPagesFromDocument(
  doc: PdfDocumentLike,
  label: string,
  sha256: string,
): Promise<ExtractedTextLayerPdf> {
  const linesPerPage: PdfTextLine[][] = [];
  let totalNonWhitespaceChars = 0;

  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    const lines = groupPdfTextItemsToLines(content.items);
    for (const line of lines) {
      totalNonWhitespaceChars += line.text.replace(/\s+/g, "").length;
    }
    linesPerPage.push(lines);
  }

  if (totalNonWhitespaceChars < MIN_TEXT_LAYER_CHARS) {
    throw new Error(
      "This PDF has no embedded text layer (scanned image PDFs are not supported yet).",
    );
  }

  const documentLines = linesPerPage.flat();
  const bodyFontSize = estimateBodyFontSize(documentLines);

  const pages: PageInput[] = linesPerPage.map((lines, index) => {
    const headings = detectPdfHeadings(lines, bodyFontSize);
    return {
      page_number: index + 1,
      text: lines.map((line) => line.text).join("\n"),
      ...(headings.length > 0 ? { headings } : {}),
    };
  });

  let info: unknown;
  try {
    const rawMeta = await doc.getMetadata?.();
    info = rawMeta?.info;
  } catch {
    // SILENT: PDF metadata is optional; extraction succeeds from pages and label alone.
  }

  const title = readMetadataField(info, "Title");
  const authors = splitListField(readMetadataField(info, "Author"));
  const subjects = [
    ...splitListField(readMetadataField(info, "Subject")),
    ...splitListField(readMetadataField(info, "Keywords")),
  ];

  const metadata: BookMetadataInput = {
    label,
    ...(title ? { title } : {}),
    ...(authors.length > 0 ? { authors } : {}),
    ...(subjects.length > 0 ? { subjects } : {}),
    sha256,
  };

  return { pages, metadata, sha256 };
}

let pdfjsPromise:
  | Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")>
  | undefined;

async function loadPdfJs(): Promise<
  typeof import("pdfjs-dist/legacy/build/pdf.mjs")
> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      // Load the worker runtime into this Dedicated Worker so pdf.js uses its
      // in-thread loopback (`globalThis.pdfjsWorker.WorkerMessageHandler`)
      // instead of spawning a nested worker or fetching an external worker URL.
      if (!("pdfjsWorker" in globalThis)) {
        // @ts-expect-error -- pdfjs-dist ships pdf.worker.mjs without a .d.ts file.
        await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
      }
      return import("pdfjs-dist/legacy/build/pdf.mjs");
    })();
    void pdfjsPromise.catch(() => {
      // SILENT: caller receives the rejection; clear cache so a retry can succeed.
      pdfjsPromise = undefined;
    });
  }
  return pdfjsPromise;
}

/**
 * Extract all embedded text pages and document metadata from a PDF file inside
 * the cookbook Web Worker, suitable for passing straight into `open_pages`.
 */
export async function extractTextLayerPdf(
  bytes: Uint8Array,
  label: string,
): Promise<ExtractedTextLayerPdf> {
  const sha256 = await sha256Hex(bytes);
  const pdfjs = await loadPdfJs();
  // Copy `bytes` before handing to pdf.js because its transport may detach the buffer.
  const data = new Uint8Array(bytes.byteLength);
  data.set(bytes);

  const loadingTask = pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    disableFontFace: true,
    disableWorkerRendering: true,
    useSystemFonts: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });

  try {
    const doc = await loadingTask.promise;
    return await extractPdfPagesFromDocument(doc, label, sha256);
  } finally {
    await loadingTask.destroy();
  }
}
