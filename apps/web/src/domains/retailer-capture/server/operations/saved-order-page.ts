import type {
  BrowserClipInput,
  BrowserEvidenceDocument,
} from "@cubby/schemas/browser-companion";
import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import {
  BROWSER_COMMAND_MAX_IMAGES,
  BROWSER_COMMAND_MAX_LINKS,
  BROWSER_COMMAND_MAX_TEXT_CHARS,
} from "@cubby/schemas/values/browser-capture";
import { browserJsonLdSummary } from "@cubby/schemas/values/browser-order";

import { pageConflictCues } from "../policy/ai-receipt-extraction";
import { runSite } from "../policy/domain-scope";
import { legacyItemText } from "../policy/printed-order";
import {
  isOriginAllowedForRun,
  parseVerifiedBrowserUrl,
} from "./browser-command-lifecycle";
import {
  orderPageKey,
  replayAliases,
  safeImageUrl,
  tableRowText,
} from "./clip-handler";

const MAX_TABLES = 12;
const MAX_ROWS = 60;
const MAX_CELL = 400;
const MAX_POSITIONS = 200;
/** A section break the page reader adds between two parts of the text. */
const BREAK = "---";

/**
 * A link's or photo's reference on the stored page: its own id, then the item
 * row it belongs to. Ids never hold a dot, so {@link savedOrderEvidence} reads
 * the row back.
 */
const refOf = ({ id, groupId }: { id: string; groupId?: string | undefined }) =>
  groupId && id.length + groupId.length < 32 ? `${id}.${groupId}` : id;

const wordsOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== BREAK)
    .join("")
    .replace(/\s+/gu, "");

/**
 * Where each block's words start in the text. Both are read in page order, and
 * a block may run over several lines, so only spacing is ignored. A block the
 * text does not hold at the start of a line has no place.
 */
function placesOf(text: string, blocks: BrowserEvidenceDocument["blocks"]) {
  const at: number[] = [];
  let dense = "";
  let offset = 0;
  for (const line of text.split("\n")) {
    if (line.trim() !== BREAK)
      for (let index = 0; index < line.length; index++)
        if (/\S/u.test(line[index]!)) {
          dense += line[index];
          at.push(offset + index);
        }
    offset += line.length + 1;
  }
  const places = new Map<string, { offset: number; end: number }>();
  let from = 0;
  for (const block of blocks) {
    const words = wordsOf(block.text);
    if (!words) continue;
    let found = dense.indexOf(words, from);
    while (
      found > 0 &&
      !text.slice(at[found - 1]! + 1, at[found]).includes("\n")
    )
      found = dense.indexOf(words, found + 1);
    if (found < 0) continue;
    from = found + words.length;
    places.set(block.id, { offset: at[found]!, end: at[from - 1]! + 1 });
  }
  return places;
}

/** The page's tables within a stored page's bounds, and whether they fit. */
function boundedTables(tables: NonNullable<BrowserClipInput["tables"]>) {
  const kept = tables.slice(0, MAX_TABLES).map(({ caption, rows }) => ({
    ...(caption !== undefined && { caption: caption.slice(0, 200) }),
    rows: rows
      .slice(0, MAX_ROWS)
      .map((row) => row.map((cell) => cell.slice(0, MAX_CELL))),
  }));
  const isWhole =
    tables.length <= MAX_TABLES &&
    tables.every(
      ({ caption, rows }) =>
        (caption === undefined || caption.length <= 200) &&
        rows.length <= MAX_ROWS &&
        rows.every((row) => row.every((cell) => cell.length <= MAX_CELL)),
    );
  return { kept, isWhole };
}

/**
 * An order clip as the page a saved-page Run starts on. It interprets nothing:
 * the text, tables and markup are the page's, a link or photo keeps the row it
 * was in and its place in the text, and whatever does not fit marks the page as
 * cut. Addresses stand only on links and photos. `identifiers` has the order
 * number the browser read and digests of the page's other addresses, by which a
 * held copy is found again.
 */
export async function savedOrderPage(
  input: BrowserClipInput,
): Promise<BrowserCommandObservation> {
  const { hostname, origin } = new URL(input.pageUrl);
  const store = runSite(hostname) ?? hostname;
  const blocks = input.evidenceDoc?.blocks ?? [];
  const seen = blocks.filter((block) => !block.collapsed);
  const compact = input.compactText ?? "";
  const located = placesOf(compact, seen);
  // A row visible only as the middle of another line has no reliable place.
  // For rows with real places, count occurrences rather than reusing one.
  const shown = wordsOf(compact);
  const foundText = new Set(
    seen
      .filter((block) => located.has(block.id))
      .map((block) => wordsOf(block.text)),
  );
  const missing = seen.filter((block) => {
    if (located.has(block.id)) return false;
    const words = wordsOf(block.text);
    return !shown.includes(words) || foundText.has(words);
  });
  const omitted = new Set(missing.map(({ id }) => id));
  const visible = [...seen.filter(({ id }) => !omitted.has(id)), ...missing];
  const full = [input.compactText, ...missing.map(({ text }) => text)]
    .filter(Boolean)
    .join(`\n${BREAK}\n`);
  const fits = full.length <= BROWSER_COMMAND_MAX_TEXT_CHARS;
  const text = fits
    ? full
    : full.slice(
        0,
        full.lastIndexOf("\n", BROWSER_COMMAND_MAX_TEXT_CHARS - 1) + 1 ||
          BROWSER_COMMAND_MAX_TEXT_CHARS,
      );
  const tables = boundedTables(input.tables ?? []);

  // Item rows first, where a page has more than a stored page holds.
  const byRow = <T extends { groupId?: string | undefined }>(all: T[]) =>
    all.toSorted((a, b) => Number(!a.groupId) - Number(!b.groupId));
  const links = byRow(input.evidenceDoc?.links ?? [])
    .flatMap((link) => {
      // The Run drops every place as soon as it has to drop one link.
      const url = parseVerifiedBrowserUrl(link.href);
      return url && isOriginAllowedForRun(url.hostname, [store])
        ? [{ id: link.id, link, href: url.href }]
        : [];
    })
    .slice(0, BROWSER_COMMAND_MAX_LINKS);
  // An upload the clip attaches itself is not the Run's.
  const attached = new Set<string>(input.stagedMediaKeys ?? []);
  const images = byRow(input.evidenceDoc?.images ?? [])
    .flatMap((image) => {
      const src = safeImageUrl(image.url);
      return src ? [{ id: image.id, image, src }] : [];
    })
    .slice(0, BROWSER_COMMAND_MAX_IMAGES);

  const refs = new Map([
    ...links.map(({ id, link }) => [id, refOf(link)] as const),
    ...images.map(({ id, image }) => [id, refOf(image)] as const),
  ]);
  const places = placesOf(text, visible);
  const rowRefs = (block: BrowserEvidenceDocument["blocks"][number]) =>
    [...(block.linkIds ?? []), ...(block.imageIds ?? [])].flatMap(
      (id) => refs.get(id) ?? [],
    );
  const positions = visible
    .flatMap((block) => {
      const place = places.get(block.id);
      return place ? rowRefs(block).map((ref) => ({ ...place, ref })) : [];
    })
    .slice(0, MAX_POSITIONS);
  const closed = blocks.filter((block) => block.collapsed);
  const collapsed = closed.slice(0, 100);
  const collapsedRefs = collapsed.map(rowRefs);
  const jsonLd = input.jsonLd ?? [];
  const jsonLdSummary = browserJsonLdSummary(jsonLd, true);
  const others = [input.canonicalUrl, input.orderLocatorUrl];
  const aliases = await replayAliases([input.pageUrl, ...others], []);
  // The summary can drop the order's status, so its conflicts are kept apart.
  const conflicts = pageConflictCues({ jsonLd });
  const locator = parseVerifiedBrowserUrl(input.orderLocatorUrl)?.href;
  return {
    url: input.pageUrl,
    finalUrl: input.pageUrl,
    origin,
    title: input.title.slice(0, 400),
    kind: "order",
    headings: [],
    text,
    tables: tables.kept,
    identifiers: {
      ...(input.orderId && { orderId: input.orderId }),
      pageKey: await orderPageKey(input),
      aliases: aliases.join(" "),
      ...(conflicts.length && { conflicts: conflicts.join(" ").slice(0, 240) }),
    },
    ...(jsonLdSummary && { jsonLdSummary }),
    ...(collapsed.length && {
      collapsedItems: collapsed.map((block) => block.text),
    }),
    ...(collapsedRefs.some((row) => row.length) && { collapsedRefs }),
    links: links.map(({ link, href }) => ({
      ref: refOf(link),
      label: (link.text ?? "").slice(0, 240),
      href,
      kind: href === locator ? ("order" as const) : ("other" as const),
    })),
    images: images.map(({ image, src }) => ({
      ref: refOf(image),
      src,
      alt: image.alt ?? "",
      // The clip does not say. Nothing on a saved page depends on it.
      width: 0,
      height: 0,
      stagedMediaKey:
        image.stagedMediaKey && !attached.has(image.stagedMediaKey)
          ? image.stagedMediaKey
          : null,
    })),
    ...(positions.length && { positions }),
    challenge: { detected: false },
    truncated: !fits || !tables.isWhole || closed.length > collapsed.length,
    observedAt: new Date().toISOString(),
  };
}

/**
 * The item text of each photo that Chrome gave an exact end. An offset alone
 * does not say where its item stops, so a place without an end, or one that is
 * cut, overlaps another photo's or is printed in a table as well, names no item.
 */
function photoRows({
  kind,
  incomplete,
  text,
  images,
  tables,
  positions = [],
  challenge,
  truncated,
}: BrowserCommandObservation) {
  if (
    kind !== "order" ||
    incomplete ||
    truncated ||
    challenge.detected ||
    !positions.some(({ end }) => end !== undefined)
  )
    return [];
  const imageRefs = new Set(images.map(({ ref }) => ref));
  const inTables = new Set(
    tables.flatMap(({ rowAssets = [] }) =>
      rowAssets.flatMap(({ imageRef }) => imageRef ?? []),
    ),
  );
  const tableRows = new Set(
    tables.flatMap(({ rows }) =>
      rows.map((cells) => wordsOf(cells.join("\n"))),
    ),
  );
  const photos = positions.filter(({ ref }) => imageRefs.has(ref));
  return photos.flatMap((photo) => {
    const { ref, offset, end } = photo;
    if (
      end === undefined ||
      !Number.isInteger(offset) ||
      !Number.isInteger(end) ||
      offset < 0 ||
      end <= offset ||
      end > text.length ||
      inTables.has(ref)
    )
      return [];
    // A photo ahead of its item's first word can sit on the break before it.
    const startsLine =
      offset === 0 || text[offset - 1] === "\n" || text[offset] === "\n";
    const endsLine = end === text.length || text[end] === "\n";
    const isOverlapped = photos.some(
      (other) =>
        other !== photo &&
        other.offset < end &&
        Math.max(other.end ?? 0, other.offset + 1) > offset,
    );
    if (!startsLine || !endsLine || isOverlapped) return [];
    const words = text.slice(offset, end).trim();
    return !words ||
      words.length > 600 ||
      words.split("\n").some((line) => line.trim() === BREAK) ||
      tableRows.has(wordsOf(words))
      ? []
      : [{ ref, words }];
  });
}

/**
 * The stored page's rows with their links and photos, as a reader cites them:
 * the inverse of {@link savedOrderPage}, for the second reading and for binding
 * what it cites. Older observations give only the start of each row. Never
 * extend a block into the next row or beyond its own printed text.
 */
export function savedOrderEvidence(
  page: BrowserCommandObservation,
  exactRowsOnly = false,
): BrowserEvidenceDocument | undefined {
  const {
    text,
    links,
    images,
    tables,
    positions = [],
    collapsedItems = [],
    collapsedRefs = [],
  } = page;
  const parse = (ref: string) => {
    const [id, groupId] = ref.split(".");
    return { id: id!, ...(groupId && { groupId }) };
  };
  const linkRefs = new Set(links.map(({ ref }) => ref));
  const starts = [...new Set(positions.map(({ offset }) => offset))].sort(
    (a, b) => a - b,
  );
  const blocks: BrowserEvidenceDocument["blocks"] = [];
  const add = (refs: string[], words: string, collapsed = false) => {
    if (!refs.length || !words) return;
    const groupId = refs.map((ref) => parse(ref).groupId).find(Boolean);
    const ids = (link: boolean) =>
      refs.flatMap((ref) => (linkRefs.has(ref) === link ? parse(ref).id : []));
    blocks.push({
      id: `b${blocks.length + 1}`,
      text: words.slice(0, 600),
      ...(collapsed && { collapsed }),
      ...(groupId && { groupId }),
      linkIds: ids(true),
      imageIds: ids(false),
    });
  };
  // An investigation gives exact table rows and photo items. Its loose text
  // offsets do not establish where an item ends, so never bind assets by those.
  if (exactRowsOnly || (!positions.length && !collapsedRefs.length)) {
    // Investigation refs are page-local and ungrouped. Reject collisions
    // before the shared resolver indexes them by ID.
    const imageRefs = new Set(images.map(({ ref }) => ref));
    if (
      linkRefs.size !== links.length ||
      imageRefs.size !== images.length ||
      links.some(({ ref }) => !/^l[0-9]+$/u.test(ref)) ||
      images.some(({ ref }) => !/^i[0-9]+$/u.test(ref))
    )
      return undefined;
    const labels = new Map(links.map(({ ref, label }) => [ref, label.trim()]));
    for (const { rows, rowAssets } of tables) {
      for (const { row, linkRefs: refs, imageRef } of rowAssets ?? []) {
        const cells = rows[row];
        if (!cells?.length) continue;
        // A linked bundle name can share its cell with a list of contents.
        // Cite the anchor itself and its sibling cells. Both readers still
        // see the complete table, including the description after the link.
        const label =
          refs.length === 1 && !imageRef ? labels.get(refs[0]!) : undefined;
        const words = tableRowText(cells, label);
        if (!words || words.length > 600 || blocks.length >= 160) continue;
        const assets = refs.filter((ref) => linkRefs.has(ref));
        if (imageRef && imageRefs.has(imageRef)) assets.push(imageRef);
        add(assets, words);
      }
    }
    if (exactRowsOnly)
      for (const { ref, words } of photoRows(page)) {
        if (blocks.length >= 160) break;
        add([ref], words);
        // Chrome strips queries, so photos of two variants can share an address,
        // under two references or one reference in two places. It then shows
        // neither, but the row still says where its item ends.
        const src = images.find((image) => image.ref === ref)?.src;
        if (
          positions.filter((place) => place.ref === ref).length > 1 ||
          images.some((image) => image.ref !== ref && image.src === src)
        )
          blocks.at(-1)!.imageIds = [];
      }
    if (!blocks.length) return undefined;
  } else {
    starts.forEach((start, index) => {
      const row = positions.filter(({ offset }) => offset === start);
      const end = Math.min(
        starts[index + 1] ?? text.length,
        ...row.map((p) => p.end ?? text.length),
      );
      const section = text.slice(start, end).split(`\n${BREAK}`)[0]!.trim();
      add(
        row.map((p) => p.ref),
        row.every((place) => place.end === undefined)
          ? legacyItemText(section.split("\n"))
          : section,
      );
    });
    collapsedItems.forEach((words, index) =>
      add(collapsedRefs[index] ?? [], words, true),
    );
  }
  return {
    blocks,
    links: links.map(({ ref, href, label }) => ({
      ...parse(ref),
      href,
      ...(label && { text: label }),
    })),
    images: images.map(({ ref, src, alt, stagedMediaKey }) => ({
      ...parse(ref),
      url: src,
      ...(alt && { alt }),
      ...(stagedMediaKey && { stagedMediaKey }),
    })),
  };
}
