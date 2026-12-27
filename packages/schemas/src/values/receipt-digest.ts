import { sha256Hex } from "./sha256";

/** The receipt evidence the extension reads and the clip that carries it share. */
type ReceiptEvidence = {
  title?: string | undefined;
  compactText?: string | undefined;
  tables?:
    | readonly {
        caption?: string | undefined;
        rows: readonly (readonly string[])[];
      }[]
    | undefined;
  jsonLd?: readonly unknown[] | undefined;
  evidenceDoc?:
    | {
        blocks: readonly {
          text: string;
          groupId?: string | undefined;
          linkIds?: readonly string[] | undefined;
          imageIds?: readonly string[] | undefined;
          collapsed?: boolean | undefined;
        }[];
        links: readonly {
          id: string;
          href: string;
          groupId?: string | undefined;
        }[];
        images: readonly {
          id: string;
          url: string;
          groupId?: string | undefined;
        }[];
      }
    | undefined;
};

const RELATIVE_TIME =
  /\b(?:\d+\s+(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?)\s+ago|just\s+now|today|yesterday|tomorrow)\b/giu;
/** A printed amount in any currency, once `squash` has dropped its spaces. */
const AMOUNT = /\p{Sc}\d|\d\p{Sc}|\d[.,]\d{2}(?!\d)/u;
/** The page reader's caps: at either one, the document may miss evidence. */
const MAX_BLOCKS = 160;
const CUT_BLOCK = 599;

/** Text without its layout, so a block can be found in the page's own text. */
const squash = (text: string) =>
  text.replace(RELATIVE_TIME, " ").replace(/\s+/gu, "").toLowerCase();

/** A link or photo by where it leads: only the variant and SKU of its query. */
const address = (raw: string) => {
  const url = URL.parse(raw);
  if (!url) return raw;
  const kept = [...url.searchParams].filter(([key]) =>
    /^(?:variant|sku)$/u.test(key),
  );
  return [url.origin + url.pathname, ...kept];
};

const ORDER_TYPE = /(?:^|[/:#])(?:Order|Invoice)$/u;
const ORDER_KEY =
  /^(?:order(?:Number|Status)|confirmationNumber|payment(?:Status|Method)|referencesOrder|partOf(?:Order|Invoice))$/u;

/** Every JSON-LD node about an order, whole, so its items and prices count. */
function orderMarkup(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(orderMarkup);
  if (value === null || typeof value !== "object") return [];
  const node = value as Record<string, unknown>;
  const isOrder =
    [node["@type"]].flat().some((type) => ORDER_TYPE.test(String(type))) ||
    Object.keys(node).some((key) => ORDER_KEY.test(key));
  return isOrder ? [node] : Object.values(node).flatMap(orderMarkup);
}

/**
 * The part of a page that is its receipt. It starts at the first section that
 * prints the order number, an amount or an item row, so an announcement bar
 * above it is left out. It ends with the document's last row or amount: what
 * follows is text the page reader kept out of the document, such as
 * recommendations. Loose text in between counts, in any language.
 */
function receiptRegion(
  { compactText = "", evidenceDoc }: ReceiptEvidence,
  orderId: string | null,
) {
  const page = compactText.split(/^---$/mu).map(squash).join("\n");
  const blocks = (evidenceDoc?.blocks ?? []).map((block) => ({
    ...block,
    text: squash(block.text),
    isCut: block.text.length >= CUT_BLOCK,
  }));
  const anchors = [
    orderId ? page.indexOf(squash(orderId)) : -1,
    page.search(AMOUNT),
    ...blocks.map(({ groupId, text }) => (groupId ? page.indexOf(text) : -1)),
  ].filter((at) => at >= 0);
  const start = anchors.length
    ? page.lastIndexOf("\n", Math.min(...anchors)) + 1
    : 0;

  let end = 0;
  for (const { groupId, text, isCut } of blocks) {
    const at = page.indexOf(text, start);
    if (at < 0 || !(groupId || AMOUNT.test(text))) continue;
    if (at + text.length > end) end = isCut ? page.length : at + text.length;
  }
  return {
    text: page.slice(
      start,
      end && blocks.length < MAX_BLOCKS ? end : page.length,
    ),
    // Leave a block out only when the page proves it stands above the receipt.
    blocks: blocks.filter(({ text, collapsed }) => {
      const at = page.indexOf(text);
      return (
        collapsed || at < 0 || at >= start || page.indexOf(text, start) >= 0
      );
    }),
  };
}

/**
 * One digest of the evidence a receipt page carries, so an unchanged revisit
 * costs nothing. The extension uses it to send a receipt once and Cubby
 * computes its own from the clip. It hashes what the page says and where its
 * rows link, without judging it: a refund, a status or an item changes it in
 * any language. Element ids, staged uploads, relative times and the rest of a
 * URL's query never do. `context` is what else tells two receipts apart.
 */
export function receiptDigest(
  evidence: ReceiptEvidence,
  orderId: string | null,
  context: readonly unknown[],
): Promise<string> {
  const { text, blocks } = receiptRegion(evidence, orderId);
  const { links = [], images = [] } = evidence.evidenceDoc ?? {};
  const hrefs = new Map(links.map(({ id, href }) => [id, address(href)]));
  const photos = new Map(images.map(({ id, url }) => [id, address(url)]));
  // A row cites only so many assets; its group names the others.
  const cited = new Set(
    (evidence.evidenceDoc?.blocks ?? []).flatMap((block) => [
      ...(block.linkIds ?? []),
      ...(block.imageIds ?? []),
    ]),
  );
  const uncited = [...links, ...images].filter(
    ({ id, groupId }) => groupId && !cited.has(id),
  );
  return sha256Hex(
    JSON.stringify({
      v: 4,
      orderId,
      context,
      title: squash(evidence.title ?? ""),
      text,
      blocks: blocks.map((block) => [
        block.text,
        block.linkIds?.map((id) => hrefs.get(id)) ?? [],
        block.imageIds?.map((id) => photos.get(id)) ?? [],
      ]),
      uncited: uncited.map(({ id }) => hrefs.get(id) ?? photos.get(id)),
      tables: (evidence.tables ?? []).map(({ caption = "", rows }) => [
        squash(caption),
        rows.map((row) => row.map(squash)),
      ]),
      markup: orderMarkup(evidence.jsonLd ?? []),
    }),
  );
}
