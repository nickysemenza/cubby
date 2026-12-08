import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";

/**
 * Blank-page detection for browser captures: a retained PDF or PNG that holds
 * only an empty page. The answer is conservative; any byte shape this cannot
 * read is reported as `unknown` and keeps counting as a document.
 */
export type CaptureContent = "blank" | "content" | "unknown";

/** Captures above this size carry content; a blank page is a few KiB. */
export const BLANK_CAPTURE_MAX_BYTES = 512 * 1024;
const MAX_INFLATED_BYTES = 16 * 1024 * 1024;
const MAX_DECODED_PNG_BYTES = 64 * 1024 * 1024;
/** Share of pixels that may differ from the page colour (a scrollbar, a caret). */
const BLANK_PNG_INK_SHARE = 0.005;
const BLANK_PNG_CHANNEL_TOLERANCE = 16;

const ascii = (bytes: Uint8Array, start = 0, end = bytes.length) => {
  let text = "";
  for (let index = start; index < end; index += 1)
    text += String.fromCharCode(bytes[index]!);
  return text;
};

/** Inflate a zlib stream up to a byte cap; a malformed tail keeps what decoded. */
async function inflateBounded(bytes: Uint8Array): Promise<Uint8Array | null> {
  const reader = new Blob([Uint8Array.from(bytes).buffer])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_INFLATED_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    // SILENT: PDF writers pad streams with end-of-line bytes after the zlib
    // trailer; the bytes decoded before that are the content stream.
    if (!chunks.length) return null;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Text show (Tj, TJ, ', "), XObject paint (Do), inline image (BI), shading (sh).
const PAINTS_CONTENT =
  /(?:\)|>)\s*(?:Tj|'|")|\]\s*TJ|\/[^\s/[\]<>()]+\s+Do\b|(?:^|\s)BI\s|\/[^\s/[\]<>()]+\s+sh\b/u;

async function pdfContent(bytes: Uint8Array): Promise<CaptureContent> {
  const text = ascii(bytes);
  if (/\/Subtype\s*\/Image\b/u.test(text)) return "content";
  let cursor = 0;
  let streams = 0;
  for (;;) {
    const keyword = text.indexOf("stream", cursor);
    if (keyword === -1) break;
    cursor = keyword + "stream".length;
    // `endstream` also contains the keyword; only an opening one starts data.
    if (text.slice(keyword - 3, keyword) === "end") continue;
    let start = cursor;
    if (text[start] === "\r") start += 1;
    if (text[start] === "\n") start += 1;
    const end = text.indexOf("endstream", start);
    if (end === -1) return "unknown";
    cursor = end + "endstream".length;
    const dictionary = text.slice(
      Math.max(0, text.lastIndexOf("obj", keyword)),
      keyword,
    );
    const filters = [...dictionary.matchAll(/\/(\w+Decode)\b/gu)].map(
      (match) => match[1],
    );
    streams += 1;
    let data: Uint8Array | null = bytes.subarray(start, end);
    if (filters.length === 1 && filters[0] === "FlateDecode")
      data = await inflateBounded(data);
    else if (filters.length) return "unknown";
    if (!data) return "unknown";
    if (PAINTS_CONTENT.test(ascii(data))) return "content";
  }
  return streams ? "blank" : "unknown";
}

const readU32 = (bytes: Uint8Array, offset: number) =>
  ((bytes[offset]! << 24) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!) >>>
  0;

const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const paeth = (left: number, up: number, upLeft: number) => {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  return toLeft <= toUp && toLeft <= toUpLeft
    ? left
    : toUp <= toUpLeft
      ? up
      : upLeft;
};

/** Non-interlaced 8-bit PNGs; other shapes answer `unknown`. */
async function pngContent(bytes: Uint8Array): Promise<CaptureContent> {
  let offset = 8;
  let header: { width: number; height: number; channels: number } | null = null;
  const idat: Uint8Array[] = [];
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset);
    const type = ascii(bytes, offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (data.byteLength !== length) return "unknown";
    if (type === "IHDR") {
      const channels = PNG_CHANNELS[data[9]!];
      if (length !== 13 || data[8] !== 8 || data[12] !== 0 || !channels)
        return "unknown";
      header = {
        width: readU32(data, 0),
        height: readU32(data, 4),
        channels,
      };
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    offset += length + 12;
  }
  if (!header || !idat.length || !header.width || !header.height)
    return "unknown";
  const { width, height, channels } = header;
  const rowBytes = width * channels;
  if ((rowBytes + 1) * height > MAX_DECODED_PNG_BYTES) return "unknown";
  const compressed = new Uint8Array(
    idat.reduce((sum, chunk) => sum + chunk.byteLength, 0),
  );
  let at = 0;
  for (const chunk of idat) {
    compressed.set(chunk, at);
    at += chunk.byteLength;
  }
  const decoded = await inflateBounded(compressed);
  if (!decoded || decoded.byteLength < (rowBytes + 1) * height)
    return "unknown";
  let previous = new Uint8Array(rowBytes);
  let page: Uint8Array | null = null;
  let ink = 0;
  const allowed = Math.floor(width * height * BLANK_PNG_INK_SHARE);
  for (let row = 0; row < height; row += 1) {
    const base = row * (rowBytes + 1);
    const filter = decoded[base]!;
    const current = decoded.slice(base + 1, base + 1 + rowBytes);
    for (let index = 0; index < rowBytes; index += 1) {
      const left = index >= channels ? current[index - channels]! : 0;
      const up = previous[index]!;
      const upLeft = index >= channels ? previous[index - channels]! : 0;
      const value = current[index]!;
      if (filter === 1) current[index] = (value + left) & 0xff;
      else if (filter === 2) current[index] = (value + up) & 0xff;
      else if (filter === 3)
        current[index] = (value + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4)
        current[index] = (value + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) return "unknown";
    }
    page ??= current.slice(0, channels);
    for (let pixel = 0; pixel < rowBytes; pixel += channels) {
      for (let channel = 0; channel < channels; channel += 1) {
        if (
          Math.abs(current[pixel + channel]! - page[channel]!) >
          BLANK_PNG_CHANNEL_TOLERANCE
        ) {
          ink += 1;
          if (ink > allowed) return "content";
          break;
        }
      }
    }
    previous = current;
  }
  return "blank";
}

/** Whether a capture's bytes hold anything beyond an empty page. */
export async function captureContent(
  bytes: Uint8Array,
  contentType: string,
): Promise<CaptureContent> {
  if (bytes.byteLength > BLANK_CAPTURE_MAX_BYTES) return "content";
  const type = contentType.split(";", 1)[0]!.trim().toLowerCase();
  if (type === PDF_CONTENT_TYPE && ascii(bytes, 0, 5) === "%PDF-")
    return pdfContent(bytes);
  if (type === "image/png" && ascii(bytes, 1, 4) === "PNG")
    return pngContent(bytes);
  return "unknown";
}
