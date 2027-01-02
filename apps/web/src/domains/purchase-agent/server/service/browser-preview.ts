import {
  BROWSER_READ_BATCH_SIZE,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import type { JsonValue } from "@earendil-works/chord/json";

export const PAGE_PREVIEW_BYTES = 12_000;

const encoder = new TextEncoder();
export const jsonBytes = (value: unknown) =>
  encoder.encode(JSON.stringify(value)).byteLength;

// Measure the actual JSON, including UTF-8 and escaped characters.
function fit<T>(max: number, render: (n: number) => T, limit: number) {
  let lo = 0,
    hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(render(mid)) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return render(lo);
}

/** A page cannot print a reference of its own. */
const plain = (words: string) => words.replace(/\[(?=[li]\d)/gu, "(");

/**
 * The page's text with a reference wherever a link or photo stands: `[l3]`
 * before the words it links, `[l4 Blue kettle]` when the page prints no name
 * there, `[i2 Blue kettle]` for a photo. The saved text itself never changes.
 */
function readingOrder({
  text,
  links,
  images,
  positions = [],
}: BrowserCommandObservation) {
  const labels = new Map(
    [
      ...links.map(({ ref, label }) => [ref, label] as const),
      ...images.map(({ ref, alt }) => [ref, alt] as const),
    ].map(([ref, label]) => [ref, label.trim().slice(0, 160)]),
  );
  const printed = (from: number, to?: number) => plain(text.slice(from, to));
  const isPlaced = positions.every(
    ({ offset, ref }, i) =>
      labels.has(ref) &&
      offset <= text.length &&
      offset >= (positions[i - 1]?.offset ?? 0),
  );
  const placed = new Set<string>();
  const referenceRanges: { start: number; end: number }[] = [];
  if (!isPlaced) return { flow: printed(0), labels, placed, referenceRanges };
  const named = new Set<string>();
  // A photo and its name often share one link.
  const here = new Set<string>();
  let flow = "";
  let at = 0;
  for (const { offset, ref } of positions) {
    let start = Math.max(offset, at);
    while (/\s/u.test(text.charAt(start))) start++;
    if (start > at) here.clear();
    flow += printed(at, start);
    at = start;
    if (here.has(ref)) continue;
    here.add(ref);
    const label = labels.get(ref)!;
    const isPrinted =
      text.startsWith(label, at) || (ref.startsWith("i") && named.has(label));
    const reference =
      label && !isPrinted ? `[${ref} ${plain(label)}]` : `[${ref}]`;
    referenceRanges.push({
      start: flow.length,
      end: flow.length + reference.length,
    });
    flow += reference + " ";
    named.add(label);
    placed.add(ref);
  }
  return { flow: flow + printed(at), labels, placed, referenceRanges };
}

/** What Pi sees of a page Chrome read. Refs resolve against the saved page. */
export function summarizeObservationForModel(
  pageRef: string,
  obs: BrowserCommandObservation,
  compact = false,
): JsonValue {
  const limit = PAGE_PREVIEW_BYTES * (compact ? 1 : BROWSER_READ_BATCH_SIZE);
  const { flow, labels, placed, referenceRanges } = readingOrder(obs);
  const chars = Array.from(flow);
  const menus = obs.links.flatMap(({ ref }) =>
    placed.has(ref) ? [] : [`[${ref} ${plain(labels.get(ref)!)}]`],
  );
  const products = obs.links.filter(({ kind }) => kind === "product");
  const images = obs.images.flatMap(({ ref, alt, stagedMediaKey }) =>
    placed.has(ref) && !stagedMediaKey
      ? []
      : [
          {
            ref,
            ...(!placed.has(ref) && alt && { alt }),
            ...(stagedMediaKey && { stagedMediaKey }),
          },
        ],
  );
  // Mounted but closed items: page text that is neither proof nor navigation.
  const collapsedItems =
    obs.kind === "order" && !obs.challenge.detected
      ? (obs.collapsedItems ?? [])
      : [];
  const identifierEntries = Object.entries(obs.identifiers);
  // Reserve room for rendered evidence even if the page supplies many labels.
  const identifierLimit = limit / 4;
  const identifiers =
    jsonBytes(obs.identifiers) <= identifierLimit
      ? obs.identifiers
      : fit(
          identifierEntries.length,
          (n) => Object.fromEntries(identifierEntries.slice(0, n)),
          identifierLimit,
        );
  const omittedIdentifiers =
    identifierEntries.length - Object.keys(identifiers).length;
  const base = {
    pageRef,
    url: obs.finalUrl,
    title: obs.title,
    kind: obs.kind,
    challenge: obs.challenge,
    ...(obs.incomplete && { incomplete: obs.incomplete }),
    ...(!obs.truncated &&
      !obs.incomplete &&
      !obs.challenge.detected && { capturedImageCount: obs.images.length }),
    ...(Object.keys(identifiers).length && { identifiers }),
    ...(omittedIdentifiers > 0 && { omittedIdentifiers }),
  };
  const orders = obs.visibleOrders?.length && {
    visibleOrders: obs.visibleOrders.map(({ orderId, linkRef }) => ({
      orderId,
      linkRef,
    })),
  };
  // What a page too long for its preview gives up, in this order. Its text
  // shrinks before anything else is lost, and always says that it did.
  const extras = [
    { ...(menus.length && { otherLinks: menus.join(" ") }) },
    { ...(obs.jsonLdSummary && { jsonLdSummary: obs.jsonLdSummary }) },
    {
      ...(products.length && {
        productLinks: products.map(({ ref, href }) => ({ ref, href })),
      }),
    },
    {
      ...(obs.tables.length && {
        tables: obs.tables.map(({ caption, rows }) => ({
          ...(caption && { caption }),
          rows,
        })),
      }),
    },
    { ...(collapsedItems.length && { collapsedItems }) },
    { ...(images.length && { images }) },
    { ...orders },
  ];
  const render = (dropped: number) => (n: number) => {
    const prefix = chars.slice(0, n).join("");
    const splitReference = referenceRanges.find(
      ({ start, end }) => start < prefix.length && prefix.length < end,
    );
    const text = splitReference
      ? prefix.slice(0, splitReference.start)
      : prefix;
    const omittedTextChars =
      chars.length -
      n +
      (splitReference
        ? Array.from(prefix.slice(splitReference.start)).length
        : 0);
    return {
      ...base,
      ...Object.assign({}, ...extras.slice(dropped)),
      text,
      ...(omittedTextChars > 0 && { omittedTextChars }),
      ...(dropped > 4 &&
        collapsedItems.length && {
          omittedCollapsedItems: collapsedItems.length,
        }),
      truncated:
        obs.truncated ||
        omittedTextChars > 0 ||
        omittedIdentifiers > 0 ||
        dropped > 0,
    };
  };
  const enough = Math.min(chars.length, 1_200);
  const someItems = (n: number) => ({
    ...render(5)(enough),
    ...(n && { collapsedItems: collapsedItems.slice(0, n) }),
    omittedCollapsedItems: collapsedItems.length - n,
  });
  for (let dropped = 0; dropped < extras.length; dropped++) {
    if (
      dropped === 5 &&
      collapsedItems.length &&
      jsonBytes(someItems(1)) <= limit
    )
      return fit(collapsedItems.length, someItems, limit);
    if (jsonBytes(render(dropped)(enough)) <= limit)
      return fit(chars.length, render(dropped), limit);
  }
  return fit(chars.length, render(extras.length), limit);
}
