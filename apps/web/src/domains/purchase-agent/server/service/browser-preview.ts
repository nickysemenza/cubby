import {
  BROWSER_READ_BATCH_SIZE,
  type BrowserCommandLink,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import type { JsonValue } from "@earendil-works/chord/json";

export const PAGE_PREVIEW_BYTES = 8000;

const encoder = new TextEncoder();
const bytes = (value: unknown) =>
  encoder.encode(JSON.stringify(value)).byteLength;

// Measure the actual JSON, including UTF-8 and escaped characters.
function fit<T>(
  max: number,
  render: (n: number) => T,
  limit = PAGE_PREVIEW_BYTES,
) {
  let lo = 0,
    hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(render(mid)) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return render(lo);
}

// A grouped preview can omit text that Chrome already sent. A saved
// excerpt identifies its original observation and grants no new links.
export function savedSection(
  pageRef: string,
  page: BrowserCommandObservation,
  hint: string,
) {
  if (page.challenge.detected || page.incomplete || page.truncated) return;
  const heading = hint.trim().toLowerCase();
  const matches = (line: string) => line.trim().toLowerCase() === heading;
  if (page.headings.filter(matches).length !== 1) return;
  const lines = page.text.split("\n");
  const start = lines.findIndex(matches);
  if (start < 0 || lines.findLastIndex(matches) !== start) return;
  const headings = new Set(page.headings);
  const end = lines.findIndex(
    (line, i) => i > start && headings.has(line.trim()),
  );
  const section = lines.slice(start, end < 0 ? undefined : end);
  if (!section.slice(1).some((line) => line.trim())) return;
  const text = section.join("\n");
  const result = {
    pageRef,
    source: "saved",
    observedAt: page.observedAt,
    text,
    truncated: false,
  };
  const limit = BROWSER_READ_BATCH_SIZE * PAGE_PREVIEW_BYTES;
  if (bytes(result) <= limit) return result;
  const chars = Array.from(text);
  return fit(
    chars.length,
    (n) => ({ ...result, text: chars.slice(0, n).join(""), truncated: true }),
    limit,
  );
}

export function summarizeObservationForModel(
  pageRef: string,
  obs: BrowserCommandObservation,
  compact: boolean | "auto" = false,
): JsonValue {
  // Repeated labels need their printed context. Never infer a position
  // from link order or use the excerpt as authority to follow a URL.
  const contextChars = 160;
  const labelCounts = new Map<string, number>();
  for (const { label } of obs.links)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  const nearbyText = (link: BrowserCommandLink) => {
    const offset = link.textOffset;
    if (
      offset === undefined ||
      labelCounts.get(link.label) === 1 ||
      !obs.text.startsWith(link.label, offset)
    )
      return;
    const before = obs.text
      .slice(Math.max(0, offset - contextChars), offset)
      .split("\n---\n")
      .at(-1)
      ?.trim();
    return before ? { precedingText: before } : undefined;
  };
  // Mounted collapsed items are untrusted order-page text kept separate from
  // visible text, proof and navigation.
  const collapsedItems =
    obs.kind === "order" &&
    !obs.challenge.detected &&
    obs.collapsedItems?.length
      ? obs.collapsedItems
      : [];
  const full = {
    pageRef,
    url: obs.finalUrl,
    title: obs.title,
    kind: obs.kind,
    challenge: obs.challenge,
    headings: obs.headings,
    identifiers: obs.identifiers,
    ...(obs.jsonLdSummary ? { jsonLdSummary: obs.jsonLdSummary } : {}),
    tables: obs.tables,
    ...(collapsedItems.length ? { collapsedItems } : {}),
    links: obs.links.map((l) => ({
      ref: l.ref,
      kind: l.kind,
      label: l.label,
      ...nearbyText(l),
      href: l.href,
    })),
    images: obs.images.map((img) => ({
      ref: img.ref,
      alt: img.alt,
      width: img.width,
      height: img.height,
      ...(img.stagedMediaKey ? { stagedMediaKey: img.stagedMediaKey } : {}),
    })),
    ...(obs.visibleOrders?.length ? { visibleOrders: obs.visibleOrders } : {}),
    ...(obs.incomplete ? { incomplete: obs.incomplete } : {}),
    text: obs.text,
    truncated: obs.truncated,
  };
  // Only expose offsets that still describe the complete scoped observation.
  function renderedOrder() {
    const { positions } = obs;
    if (
      obs.kind !== "order_list" ||
      obs.challenge.detected ||
      obs.incomplete ||
      !positions?.length
    )
      return;
    const labels = new Map<string, string>();
    for (const link of obs.links) labels.set(link.ref, link.label);
    for (const image of obs.images) labels.set(image.ref, image.alt);
    if (
      labels.size !== obs.links.length + obs.images.length ||
      new Set(positions.map((p) => p.ref)).size !== labels.size
    )
      return;
    let previous = 0;
    for (const { offset, ref } of positions) {
      if (
        !labels.has(ref) ||
        !Number.isInteger(offset) ||
        offset < previous ||
        offset > obs.text.length ||
        /[\uDC00-\uDFFF]/u.test(obs.text.charAt(offset))
      )
        return;
      previous = offset;
    }
    return { positions, labels };
  }
  const order = renderedOrder();
  const original = order ? { ...full, positions: order.positions } : full;

  function withRows<T extends object>(page: T, limit: number) {
    if (!collapsedItems.length) return page;
    const complete = { ...page, collapsedItems };
    if (bytes(complete) <= limit) return complete;
    return fit(
      collapsedItems.length - 1,
      (n) => ({
        ...page,
        truncated: true,
        ...(n ? { collapsedItems: collapsedItems.slice(0, n) } : {}),
        omittedCollapsedItems: collapsedItems.length - n,
      }),
      limit,
    );
  }
  if (!compact || (compact === "auto" && obs.kind !== "order_list")) {
    if (!collapsedItems.length) return original;
    const { collapsedItems: _rows, ...page } = original;
    return withRows(page, BROWSER_READ_BATCH_SIZE * PAGE_PREVIEW_BYTES);
  }

  // Separate lists lose repeated photos when Chrome couldn't pair the cards.
  const fits = bytes(full) <= PAGE_PREVIEW_BYTES;
  if (fits && !order) return full;
  const stagedImages = full.images.filter((image) => image.stagedMediaKey);
  const preview = {
    pageRef,
    url: obs.finalUrl,
    kind: obs.kind,
    challenge: obs.challenge,
    title: obs.title,
    truncated: true,
    ...(obs.incomplete ? { incomplete: obs.incomplete } : {}),
    images: stagedImages.map(({ ref, stagedMediaKey }) => ({
      ref,
      stagedMediaKey: stagedMediaKey ?? null,
    })),
  };
  function orderedPreview({ positions, labels }: NonNullable<typeof order>) {
    if (obs.tables?.length || !obs.images.length || !obs.links.length) return;
    const seen = new Map<string, string>();
    const blocks = positions.map(({ offset, ref }, i) => {
      const label = labels.get(ref)!;
      const prior = seen.get(label);
      if (label && !prior) seen.set(label, ref);
      const rest = obs.text.slice(offset, positions[i + 1]?.offset).trim();
      return {
        token: label ? [ref, prior ?? label] : [ref],
        text: Array.from(
          label && rest.startsWith(label)
            ? rest.slice(label.length).trim()
            : rest,
        ),
      };
    });
    const intro = Array.from(obs.text.slice(0, positions[0]!.offset).trim());
    const render = (radius: number) => {
      const flow: (string | string[])[] = [];
      if (intro.length) flow.push(radius ? intro.slice(-radius).join("") : "…");
      for (const { token, text } of blocks) {
        flow.push(token);
        if (text.length)
          flow.push(
            !radius
              ? "…"
              : text.length <= 2 * radius
                ? text.join("")
                : text.slice(0, radius).join("") +
                  "…" +
                  text.slice(-radius).join(""),
          );
      }
      return {
        ...preview,
        identifiers: obs.identifiers,
        flow,
        truncated:
          obs.truncated ||
          intro.length > radius ||
          blocks.some(({ text }) => text.length > 2 * radius),
      };
    };
    // Shrink prose only. Keep every occurrence or use the card preview.
    const result = fit(obs.text.length, render);
    const printed = result.flow
      .map((item) => (typeof item === "string" ? item : labels.get(item[0]!)))
      .join("\n");
    if (
      bytes(result) <= PAGE_PREVIEW_BYTES &&
      (obs.visibleOrders ?? []).every(({ orderId }) =>
        printed.includes(orderId),
      )
    )
      return result;
  }
  if (order) {
    const ordered = orderedPreview(order);
    if (ordered && fits) {
      const complete = { ...full, flow: ordered.flow };
      if (bytes(complete) <= PAGE_PREVIEW_BYTES) return complete;
    }
    if (ordered) return ordered;
  }
  if (compact === "auto") return original;
  if (fits) return full;
  const excerpt = Array.from(
    obs.text.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, ""),
  );
  const listing = {
    ...preview,
    identifiers: obs.identifiers,
    text: excerpt.join(""),
  };
  if (full.tables?.length && !obs.challenge.detected) {
    const { collapsedItems: _rows, ...rest } = full;
    const structured = withRows(
      { ...rest, text: listing.text, truncated: true },
      PAGE_PREVIEW_BYTES,
    );
    if (bytes(structured) <= PAGE_PREVIEW_BYTES) return structured;
  }
  const fallback = withRows(preview, PAGE_PREVIEW_BYTES);
  if (bytes(fallback) > PAGE_PREVIEW_BYTES)
    return {
      pageRef,
      kind: obs.kind,
      challenge: { detected: obs.challenge.detected },
      truncated: true,
      ...(collapsedItems.length
        ? { omittedCollapsedItems: collapsedItems.length }
        : {}),
    };
  function previewWithExcerpt() {
    const listed = withRows(listing, PAGE_PREVIEW_BYTES);
    if (bytes(listed) <= PAGE_PREVIEW_BYTES) return listed;
    if (!collapsedItems.length) return fallback;
    const shorter = fit(excerpt.length, (n) => ({
      ...listing,
      collapsedItems,
      text: excerpt.slice(0, n).join(""),
    }));
    return bytes(shorter) <= PAGE_PREVIEW_BYTES ? shorter : fallback;
  }
  const base = previewWithExcerpt();
  if (obs.challenge.detected) return base;

  const orders = obs.visibleOrders ?? [];
  const links = full.links.map(({ href: _href, ...link }) => link);
  // Keep whole links and their orders together. A shared photo is
  // ambiguous whenever one of its orders fell outside the preview.
  function pack(
    count: number,
    images: typeof full.images | typeof preview.images,
    candidates = links,
  ) {
    const prefix = candidates.slice(0, count);
    const included = new Set(prefix.map((l) => l.ref));
    const shown = new Set(images.map((i) => i.ref));
    for (const row of orders)
      if (!included.has(row.linkRef))
        for (const ref of row.imageRefs ?? []) shown.delete(ref);
    const visibleOrders = orders
      .filter((row) => included.has(row.linkRef))
      .map(({ imageRefs, ...row }) => {
        const refs = imageRefs?.filter((ref) => shown.has(ref));
        return refs?.length ? { ...row, imageRefs: refs } : row;
      });
    return {
      ...base,
      images,
      links: prefix,
      ...(visibleOrders.length ? { visibleOrders } : {}),
      ...(count < links.length ? { omittedLinks: links.length - count } : {}),
    };
  }
  const all = pack(links.length, full.images);
  // All row references still resolve before we start dropping links or photos.
  if (full.tables?.length) {
    const structured = { ...all, tables: full.tables };
    if (bytes(structured) <= PAGE_PREVIEW_BYTES) return structured;
  }
  if (bytes(all) <= PAGE_PREVIEW_BYTES) return all;
  if (orders.length && full.images.length) {
    const verified = new Set(orders.map((row) => row.linkRef));
    const prioritized = links
      .toSorted(
        (a, b) => Number(verified.has(b.ref)) - Number(verified.has(a.ref)),
      )
      .map((link) =>
        verified.has(link.ref)
          ? { ref: link.ref, label: link.label, kind: link.kind }
          : link,
      );
    const text = orders.some((row) => row.imageRefs?.length)
      ? listing.text
      : excerpt.slice(0, contextChars).join("");
    const gallery = fit(links.length, (n) => ({
      ...pack(n, full.images, prioritized),
      text,
    }));
    if (gallery.visibleOrders?.length === orders.length) return gallery;
  }
  const minimal = fit(links.length, (n) => pack(n, preview.images));
  if (bytes(minimal) > PAGE_PREVIEW_BYTES) return base;
  const detailed = pack(minimal.links.length, full.images);
  if (bytes(detailed) <= PAGE_PREVIEW_BYTES) return detailed;
  const staged = pack(minimal.links.length, stagedImages);
  const labeled = fit(excerpt.length, (n) => ({
    ...staged,
    text: excerpt.slice(0, n).join(""),
  }));
  return bytes(labeled) <= PAGE_PREVIEW_BYTES ? labeled : minimal;
}
