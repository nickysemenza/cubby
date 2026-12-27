import {
  MAIL_READ_HTML_PAGE_MAX_BYTES,
  MAIL_READ_IMAGES_MAX_BYTES,
  MAIL_READ_LINK_HREF_MAX_BYTES,
  MAIL_READ_LINKS_MAX_BYTES,
  MAIL_READ_RESPONSE_MAX_BYTES,
  MAIL_READ_STRUCTURED_MAX_BYTES,
  MAIL_READ_TEXT_MAX_BYTES,
  type MailReadContent,
  type MailReadInput,
  type MailAttachmentOriginal,
  type MailReadOut,
  mailAttributionHeaders,
  mailReadAgentText,
  type RetainedMailContent,
} from "@cubby/schemas/mailbox-research";

import { createAppError } from "~/server/errors/app-error";
import { htmlWasm } from "~/server/wasm-html";

const MAIL_READ_MAX_LINKS = 40;
const MAIL_READ_IDENTITY_HEADERS = ["subject", "date", "message-id"];

const encoder = new TextEncoder();

const utf8Length = (codePoint: number) =>
  codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;

const shortEscapes = new Set([0x08, 0x09, 0x0a, 0x0c, 0x0d]);

/** Bytes a character occupies inside a JSON string literal. */
function jsonLength(codePoint: number) {
  if (codePoint === 0x22 || codePoint === 0x5c) return 2;
  if (codePoint < 0x20) return shortEscapes.has(codePoint) ? 2 : 6;
  // JSON.stringify escapes a lone surrogate as \uXXXX.
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6;
  return utf8Length(codePoint);
}

/**
 * A page of whole characters starting at UTF-8 byte `offset` (moved back to
 * its character's start) whose JSON-escaped size fits `maxBytes`. It holds at
 * least one character, so paging by `nextByteOffset` always progresses and
 * concatenates back to the original. It walks code points, not a Uint8Array:
 * the byte-indexed loop intermittently ended early under Node 26's Maglev JIT
 * (mail-tool integration suite, passing with --no-maglev).
 */
function jsonPage(text: string, offset: number, maxBytes: number) {
  let byte = 0;
  let index = 0;
  let start: { byte: number; index: number } | null = null;
  let size = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    const bytes = utf8Length(codePoint);
    if (start === null && byte + bytes <= offset) {
      byte += bytes;
      index += char.length;
      continue;
    }
    start ??= { byte, index };
    const cost = jsonLength(codePoint);
    if (index > start.index && size + cost > maxBytes)
      return {
        text: text.slice(start.index, index),
        start: start.byte,
        nextByteOffset: byte,
      };
    size += cost;
    byte += bytes;
    index += char.length;
  }
  return {
    text: start === null ? "" : text.slice(start.index),
    start: start?.byte ?? byte,
    nextByteOffset: null,
  };
}

/**
 * The compactor's cue-first links that fit the count and byte budgets.
 * Drop click-tracking redirects over MAIL_READ_LINK_HREF_MAX_BYTES silently,
 * as with tracking images, so they do not mark ordinary receipts incomplete.
 */
function boundedLinks(links: readonly { href: string; text: string }[]) {
  const candidates = links.filter(
    ({ href }) => encoder.encode(href).length <= MAIL_READ_LINK_HREF_MAX_BYTES,
  );
  const { kept, omitted } = withinBytes(
    candidates,
    MAIL_READ_LINKS_MAX_BYTES,
    MAIL_READ_MAX_LINKS,
  );
  return { links: kept, linksOmitted: omitted };
}

/** Whole items, in order, while their serialized size fits `maxBytes`. */
function withinBytes<T>(
  items: readonly T[],
  maxBytes: number,
  maxItems = items.length,
) {
  const kept: T[] = [];
  let bytes = 2; // Array brackets
  for (const item of items) {
    if (kept.length === maxItems) break;
    const size =
      encoder.encode(JSON.stringify(item)).length + (kept.length ? 1 : 0);
    if (bytes + size > maxBytes) continue;
    kept.push(item);
    bytes += size;
  }
  return { kept, omitted: items.length - kept.length };
}

// Branding and social badges are never an order line's picture.
const DECORATIVE_IMAGE =
  /\b(?:logo|icon|facebook|instagram|twitter|pinterest|youtube|tiktok|linkedin|social)\b/iu;

// Open-tracking pixels and click-tracking hosts never show an order line.
const TRACKING_IMAGE_SRC =
  /(?<![a-z])(?:pixel|beacon|tracking|spacer)(?![a-z])|(?<!\d)1x1(?!\d)|^https?:\/\/(?:click|clicks|track|tracking|trk|open|pixel|beacon|links?)\./iu;

// A recommendation can carry a purchase cue too. Keep promotions available
// when they fit, behind the images that may belong to the receipt.
function imagePriority({ alt, cue }: { alt: string; cue: boolean }) {
  if (
    /\b(?:recommendations?|banners?|promotions?|advertisements?|sponsored)\b/iu.test(
      alt,
    )
  )
    return -1;
  return Number(cue);
}

/**
 * Content images for line `imageUrl`s, purchase-cue images first, each `src`
 * once. Extraction only needs the exact `src` (Cubby checks it against the
 * stored HTML), so the coordinator never pages markup for it. Tracking pixels
 * and alt-less images whose `src` exceeds MAIL_READ_LINK_HREF_MAX_BYTES
 * (tracking redirects) are dropped silently, like branding: counting them in
 * `imagesOmitted` would mark an ordinary receipt incomplete and force the
 * exception flow.
 */
function boundedImages(
  images: readonly {
    src: string;
    alt: string;
    cue: boolean;
    row_text?: string | null;
  }[],
) {
  // Repeated sources can be placeholders for several different lines.
  const remaining = new Set<string>();
  const repeated = new Set<string>();
  for (const { src } of images) {
    if (remaining.has(src)) repeated.add(src);
    remaining.add(src);
  }
  const candidates = [...images]
    .sort((a, b) => imagePriority(b) - imagePriority(a))
    .filter(({ src, alt }) => {
      if (
        DECORATIVE_IMAGE.test(alt) ||
        TRACKING_IMAGE_SRC.test(src) ||
        !remaining.delete(src)
      )
        return false;
      return !(
        alt.trim() === "" &&
        encoder.encode(src).length > MAIL_READ_LINK_HREF_MAX_BYTES
      );
    })
    .map(({ src, alt, row_text }) => ({
      src,
      alt,
      ...(row_text && !repeated.has(src) ? { rowText: row_text } : {}),
    }));
  const { kept, omitted } = withinBytes(candidates, MAIL_READ_IMAGES_MAX_BYTES);
  return { images: kept, imagesOmitted: omitted };
}

/**
 * Purchase evidence decides between the parts before readable length does:
 * retailers often send a long boilerplate text part while the order table
 * (lines, totals, order number) exists only in the HTML.
 */
function htmlIsRicher(
  compact: { text: string; cues: string[]; readable_chars: number },
  plain: string,
) {
  const missingFrom = (text: string, cues: readonly string[]) => {
    const lower = text.toLowerCase();
    return cues.filter((cue) => !lower.includes(cue.toLowerCase())).length;
  };
  const htmlOnly = missingFrom(plain, compact.cues);
  const plainOnly = missingFrom(
    compact.text,
    htmlWasm.purchase_cues(plain).cues,
  );
  if (htmlOnly !== plainOnly) return htmlOnly > plainOnly;
  return compact.readable_chars > readableChars(plain);
}

const readableChars = (text: string) =>
  (text.match(/[\p{L}\p{N}]/gu) ?? []).length;

/**
 * The read view of retained content: compact text from the HTML body when the
 * text part is empty or carries less readable text, or instead one explicitly
 * requested raw HTML page. Long retailer HTML is mostly inline styles and
 * layout tables, so the raw body overflows tool output caps before its totals.
 */
export function mailReadContent(
  content: Pick<
    RetainedMailContent,
    "snippet" | "bodyText" | "bodyHtml" | "headers"
  >,
  input: Pick<MailReadInput, "includeHtml" | "byteOffset" | "maxBytes">,
): MailReadContent {
  const htmlBytes = content.bodyHtml
    ? encoder.encode(content.bodyHtml).length
    : null;
  const compact = content.bodyHtml
    ? htmlWasm.compact_email_html(content.bodyHtml)
    : null;
  const plain = content.bodyText?.trim() ? content.bodyText : null;
  const compacted =
    compact !== null &&
    compact.text.trim() !== "" &&
    (plain === null || htmlIsRicher(compact, plain));
  const body = compacted ? compact.text : plain;
  const page =
    input.includeHtml && htmlBytes !== null
      ? jsonPage(
          content.bodyHtml ?? "",
          input.byteOffset ?? 0,
          input.maxBytes ?? MAIL_READ_HTML_PAGE_MAX_BYTES,
        )
      : null;
  // An HTML page replaces the text so the response stays under the agent cap.
  const textPage =
    page === null && body !== null
      ? jsonPage(body, input.byteOffset ?? 0, MAIL_READ_TEXT_MAX_BYTES)
      : null;
  if (textPage !== null && textPage.text === "" && (input.byteOffset ?? 0) > 0)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      `Offset ${input.byteOffset} is past the end of this Email's ${encoder.encode(body ?? "").length}-byte compact body.`,
    );
  // A compact page is truncated while more pages follow or evidence is
  // missing; a fully paged body's last page is complete. An HTML page is
  // always a fragment of the original.
  const truncated =
    page === null
      ? (compacted && compact.truncated) ||
        (textPage !== null && textPage.nextByteOffset !== null)
      : page.start > 0 || page.nextByteOffset !== null;
  const structured = withinBytes(
    compact?.structured_data ?? [],
    MAIL_READ_STRUCTURED_MAX_BYTES,
  );
  return {
    snippet: content.snippet,
    preheader: compact?.preheader ?? null,
    bodyText: textPage?.text ?? null,
    textBytes: body === null ? null : encoder.encode(body).length,
    bodyHtml: page?.text ?? null,
    nextByteOffset: page?.nextByteOffset ?? textPage?.nextByteOffset ?? null,
    ...(content.headers
      ? {
          headers: mailAttributionHeaders(
            content.headers,
            MAIL_READ_IDENTITY_HEADERS,
          ),
        }
      : {}),
    htmlBytes,
    compacted,
    truncated,
    ...boundedLinks(compact?.links ?? []),
    ...boundedImages(compact?.images ?? []),
    structuredData: structured.kept,
    structuredDataOmitted:
      structured.omitted + (compact?.structured_data_omitted ?? 0),
    headersOmitted: false,
    bodyShortened: false,
  };
}

const MAX_COMPLETE_BODY_PAGES = 24;

/** Every page of a mail's read view as one text, or `truncated` when some of
 * it is missing: a proof must not rest on part of a mail. */
export function readCompleteMail(content: RetainedMailContent): {
  text: string;
  links: string[];
  truncated: boolean;
} {
  const chunks: string[] = [];
  const links = new Set<string>();
  let preheader: string | null = null;
  let byteOffset: number | undefined;
  let truncated = false;
  for (let pageIndex = 0; pageIndex < MAX_COMPLETE_BODY_PAGES; pageIndex++) {
    const page = mailReadContent(
      content,
      byteOffset === undefined ? {} : { byteOffset },
    );
    if (pageIndex === 0 && page.preheader) preheader = page.preheader;
    if (page.bodyText) chunks.push(page.bodyText);
    for (const link of page.links) links.add(link.href);
    if (page.nextByteOffset === null) {
      // On the final page, `truncated: true` means HTML compaction itself
      // dropped content before paging; fail closed rather than proving on partial text.
      if (page.truncated) truncated = true;
      break;
    }
    if (pageIndex === MAX_COMPLETE_BODY_PAGES - 1) {
      truncated = true;
      break;
    }
    byteOffset = page.nextByteOffset;
  }
  // Concatenate bodyText pages without inserting separators so a 120KB page
  // boundary cannot split an order identifier across a newline.
  const body = chunks.join("");
  const text = [preheader, body].filter(Boolean).join("\n");
  return { text, links: [...links], truncated };
}

// Room for the MCP envelope around a read's serialized result.
const ENVELOPE_BYTES = 1_000;

const agentBytes = (read: { originalAttachment?: MailAttachmentOriginal }) =>
  encoder.encode(mailReadAgentText(read)).length + ENVELOPE_BYTES;

/** `content` with its body cut to `budget` JSON-escaped bytes, or null when nothing fits. */
function shortenBody(
  content: MailReadContent,
  budget: number,
): MailReadContent | null {
  if (budget < 1) return null;
  if (content.bodyHtml !== null) {
    const pageBytes = encoder.encode(content.bodyHtml).length;
    const start =
      (content.nextByteOffset ?? content.htmlBytes ?? 0) - pageBytes;
    const page = jsonPage(content.bodyHtml, 0, budget);
    if (page.nextByteOffset === null) return content;
    return {
      ...content,
      bodyHtml: page.text,
      nextByteOffset: start + page.nextByteOffset,
      truncated: true,
      bodyShortened: true,
    };
  }
  if (content.bodyText === null) return null;
  const pageBytes = encoder.encode(content.bodyText).length;
  const start = (content.nextByteOffset ?? content.textBytes ?? 0) - pageBytes;
  const page = jsonPage(content.bodyText, 0, budget);
  if (page.nextByteOffset === null) return content;
  return {
    ...content,
    bodyText: page.text,
    nextByteOffset: start + page.nextByteOffset,
    truncated: true,
    bodyShortened: true,
  };
}

const squashed = (text: string) => text.replace(/\s+/gu, " ").trim();

/** `snippet` and `preheader` null when the body page already begins with them. */
function withoutRepeatedLeads<T extends Pick<MailReadOut, "content">>(
  read: T,
): T {
  const { snippet, preheader, bodyText } = read.content;
  if (bodyText === null) return read;
  const body = squashed(bodyText).toLowerCase();
  const repeated = (lead: string | null) =>
    lead !== null &&
    squashed(lead) !== "" &&
    body.startsWith(squashed(lead).toLowerCase());
  if (!repeated(snippet) && !repeated(preheader)) return read;
  return {
    ...read,
    content: {
      ...read.content,
      snippet: repeated(snippet) ? null : snippet,
      preheader: repeated(preheader) ? null : preheader,
    },
  };
}

/**
 * Bound a whole Email read under the agent's response cap, measured on the
 * exact text the agent adapter emits (`mailReadAgentText`): images and
 * structured data go first, then trailing links, then headers, then the body is cut (an HTML page continues from an
 * earlier `nextByteOffset`), each reported. Purchase associations are never
 * trimmed; a read whose remaining metadata alone overflows is refused.
 */
export function fitMailRead<
  T extends Pick<MailReadOut, "content"> & {
    originalAttachment?: MailAttachmentOriginal;
  },
>(original: T, preservePreheader = false): T {
  const full = withoutRepeatedLeads(original);
  const fits = (candidate: T) =>
    agentBytes(candidate) <= MAIL_READ_RESPONSE_MAX_BYTES;
  // A sender-written lead can independently carry the same order ID as
  // the body. Preserve it for claims only when doing so costs no evidence.
  if (
    preservePreheader &&
    original.content.preheader &&
    !full.content.preheader
  ) {
    const kept = {
      ...full,
      content: { ...full.content, preheader: original.content.preheader },
    };
    if (fits(kept)) return kept;
  }
  if (fits(full)) return full;
  // Images and structured data go first; line evidence lives in the body.
  const { images, structuredData } = full.content;
  const read: T = {
    ...full,
    content: {
      ...full.content,
      images: [],
      imagesOmitted: full.content.imagesOmitted + images.length,
      structuredData: [],
      structuredDataOmitted:
        full.content.structuredDataOmitted + structuredData.length,
    },
  };
  if (fits(read)) return read;
  const { links } = read.content;
  const withLinks = (kept: number, base: T): T => ({
    ...base,
    content: {
      ...base.content,
      links: links.slice(0, kept),
      linksOmitted: base.content.linksOmitted + links.length - kept,
    },
  });
  let base: T = read;
  if (!fits(withLinks(0, base)) && base.content.headers)
    base = {
      ...base,
      content: { ...base.content, headers: undefined, headersOmitted: true },
    };
  let low = 0;
  let high = links.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(withLinks(mid, base))) low = mid;
    else high = mid - 1;
  }
  const fitted = withLinks(low, base);
  const body = fitted.content.bodyHtml ?? fitted.content.bodyText;
  let budget =
    body === null ? 0 : encoder.encode(JSON.stringify(body)).length - 2;
  while (!fits(fitted)) {
    budget -= agentBytes(fitted) - MAIL_READ_RESPONSE_MAX_BYTES;
    const content = shortenBody(fitted.content, budget);
    if (content === null)
      throw createAppError(
        "MAIL_READ_TOO_LARGE",
        `This Email read is ${agentBytes(fitted)} bytes without links or headers, over the ${MAIL_READ_RESPONSE_MAX_BYTES}-byte response cap even with its body cut; its Purchase associations or attachment list alone are too large.`,
      );
    fitted.content = content;
  }
  return fitted;
}
