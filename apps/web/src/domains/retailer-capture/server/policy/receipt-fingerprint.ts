import type { BrowserClipInput } from "@cubby/schemas/browser-companion";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import {
  jsonLdNodes,
  jsonLdOrders,
  pageConflictCues,
} from "./ai-receipt-extraction";

/**
 * A stable v3 digest of the receipt facts a page bundle carries, computed
 * before any AI call so a passive revisit of an unchanged order costs nothing.
 * It reads only what a receipt is made of (the order number, every printed
 * money amount in page order, every lifecycle, refund and tender cue, the
 * page's deterministic conflicts, every JSON-LD `orderStatus` / `paymentStatus`
 * / `paymentMethod`, grouped `evidenceDoc` block text and referenced link
 * labels — never `b#`/`g#`/`L#`/`I#` IDs or raw URLs — and the page's own
 * Order markup). Page chrome or renumbered IDs do not change it, while a
 * cancellation, refund, same-price item swap, or price reallocation always
 * does. Prefixed with `v3:` so legacy unprefixed fingerprints can be treated
 * as absent. Null when the bundle carries no amounts, grouped facts or markup.
 */

const MONEY = /-?\(?\$?\s?\d{1,3}(?:,\d{3})*\.\d{2}\)?|-?\(?\$\s?\d+\)?/gu;
const SIGNALS =
  /\b(?:refund(?:ed|s)?|returns?|returned|gift ?cards?|e-?gift|store ?credit|points|cancel(?:l?ed|lations?)?|void(?:ed)?|charge ?back|split (?:payment|tender)|substitut(?:ed|ion)|replaced|adjust(?:ed|ment))\b/giu;
const RELATIVE_TIME =
  /\b(?:\d+\s+(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?)\s+ago|just\s+now|today|yesterday|tomorrow)\b/giu;

const moneyTokens = (text: string) =>
  [...text.matchAll(MONEY)].map((match) => match[0].replace(/[\s,$]/gu, ""));

const signals = (text: string) =>
  [...text.matchAll(SIGNALS)].map((match) => match[0].toLowerCase()).sort();

const collapse = (value: string) =>
  value.replace(RELATIVE_TIME, " ").toLowerCase().replace(/\s+/gu, " ").trim();

const isOrderOrInvoice = (node: Record<string, unknown>) =>
  [node["@type"]]
    .flat()
    .some(
      (type) =>
        typeof type === "string" && /(?:^|[/:])(?:Order|Invoice)$/u.test(type),
    );

const orderAndInvoiceNodes = (jsonLd: readonly unknown[] | undefined) => {
  const nodes = new Set<Record<string, unknown>>(jsonLdOrders(jsonLd ?? []));
  for (const node of jsonLdNodes(jsonLd ?? [])) {
    if (isOrderOrInvoice(node)) nodes.add(node);
  }
  return [...nodes];
};

/** Every `orderStatus`, `paymentStatus` and `paymentMethod` an Order or Invoice node prints, including nested/untyped ones. */
function orderFacts(jsonLd: readonly unknown[] | undefined): string[] {
  return orderAndInvoiceNodes(jsonLd)
    .map((node) =>
      JSON.stringify([
        node.orderStatus ?? null,
        node.paymentStatus ?? null,
        node.paymentMethod ?? null,
      ]),
    )
    .sort();
}

/** Every schema.org Order and Invoice node in the page's JSON-LD, including nested/untyped ones, as written. */
function orderMarkup(jsonLd: readonly unknown[] | undefined): string[] {
  return orderAndInvoiceNodes(jsonLd)
    .map((node) => JSON.stringify(node))
    .sort();
}

export async function receiptFingerprint(
  input: Pick<
    BrowserClipInput,
    "title" | "compactText" | "tables" | "jsonLd" | "evidenceDoc"
  >,
  orderId: string | null,
): Promise<string | null> {
  const tableText = (input.tables ?? [])
    .map((table) =>
      [table.caption ?? "", ...table.rows.map((row) => row.join(" | "))].join(
        "\n",
      ),
    )
    .join("\n");
  const collapsedEvidenceText = (input.evidenceDoc?.blocks ?? [])
    .filter((block) => block.collapsed)
    .map((block) => block.text)
    .join("\n");
  const text = `${input.title ?? ""}\n${input.compactText ?? ""}\n${tableText}${collapsedEvidenceText ? `\n${collapsedEvidenceText}` : ""}`;
  const amounts = moneyTokens(text);
  // Hash grouped block text (never raw IDs, URLs, or relative timestamps) so
  // item swaps and price reallocations bust the digest while renumbering
  // `b#`/`g#`/`L#`/`I#` or ticking delivery chrome ("2 hours ago") do not.
  const groupedFacts = (input.evidenceDoc?.blocks ?? [])
    .filter((block) => Boolean(block.groupId))
    .map((block) => collapse(block.text))
    .filter(Boolean);
  const markup = orderMarkup(input.jsonLd);
  if (!amounts.length && !groupedFacts.length && !markup.length) return null;
  const digest = await sha256Hex(
    JSON.stringify({
      v: 3,
      order: orderId ? normalizeOrderKey(orderId) : null,
      amounts,
      signals: signals(text),
      conflicts: pageConflictCues(input),
      statuses: orderFacts(input.jsonLd),
      groupedFacts,
      markup,
    }),
  );
  return `v3:${digest}`;
}
