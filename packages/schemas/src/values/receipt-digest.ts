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
  const { blocks = [], links = [], images = [] } = evidence.evidenceDoc ?? {};
  const hrefs = new Map(links.map(({ id, href }) => [id, address(href)]));
  const photos = new Map(images.map(({ id, url }) => [id, address(url)]));
  // A row cites only so many assets; its group names the others.
  const cited = new Set(
    blocks.flatMap((block) => [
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
      text: squash(evidence.compactText ?? ""),
      blocks: blocks.map((block) => [
        squash(block.text),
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
