import type { BrowserClipInput } from "@cubby/schemas/browser-companion";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import {
  jsonLdNodes,
  jsonLdOrders,
  pageConflictCues,
} from "./ai-receipt-extraction";

/**
 * A stable digest of the receipt facts a page bundle carries, computed before
 * any AI call so a passive revisit of an unchanged order costs nothing. It
 * reads only what a receipt is made of (the order number, every printed money
 * amount in page order, every lifecycle, refund and tender cue (cancellation,
 * refunds, voids, split payment, gift cards, store credit), the page's
 * deterministic conflicts (every JSON-LD `orderStatus` and `paymentMethod`),
 * line rows and the page's own Order markup), so page chrome such as
 * "delivered 2 hours ago", recommendations or banners does not change it,
 * while a new cancellation or refund always does. Null when the bundle
 * carries no money at all.
 */

const MONEY = /-?\(?\$?\s?\d{1,3}(?:,\d{3})*\.\d{2}\)?|-?\(?\$\s?\d+\)?/gu;
const SIGNALS =
  /\b(?:refund(?:ed|s)?|returns?|returned|gift ?cards?|e-?gift|store ?credit|points|cancel(?:l?ed|lations?)?|void(?:ed)?|charge ?back|split (?:payment|tender)|substitut(?:ed|ion)|replaced|adjust(?:ed|ment))\b/giu;

const moneyTokens = (text: string) =>
  [...text.matchAll(MONEY)].map((match) => match[0].replace(/[\s,$]/gu, ""));

const signals = (text: string) =>
  [...text.matchAll(SIGNALS)].map((match) => match[0].toLowerCase()).sort();

const collapse = (value: string) =>
  value.toLowerCase().replace(/\s+/gu, " ").trim();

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
    | "title"
    | "compactText"
    | "tables"
    | "jsonLd"
    | "lineEvidence"
    | "evidenceDoc"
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
  const lines = (input.lineEvidence ?? []).map((line) => [
    collapse(line.title),
    line.variant ? collapse(line.variant) : null,
    line.quantity ?? null,
    line.amount ?? null,
    line.sku ?? null,
    ...(line.unitPrice !== undefined ? [line.unitPrice] : []),
  ]);
  const markup = orderMarkup(input.jsonLd);
  if (!amounts.length && !lines.length && !markup.length) return null;
  return sha256Hex(
    JSON.stringify({
      v: 2,
      order: orderId ? normalizeOrderKey(orderId) : null,
      amounts,
      signals: signals(text),
      conflicts: pageConflictCues(input),
      statuses: orderFacts(input.jsonLd),
      lines,
      markup,
    }),
  );
}
