import type { BrowserClipInput } from "@cubby/schemas/browser-companion";
import { sha256Hex } from "@cubby/shared/sha256";

import { normalizeOrderKey } from "~/server/domains/purchase-money/policy/order-identity";

import { pageConflictCues } from "./ai-receipt-extraction";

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

/** Every `orderStatus` and `paymentMethod` an Order node prints, as written. */
function orderFacts(jsonLd: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const node = value as Record<string, unknown>;
    if (
      [node["@type"]]
        .flat()
        .some(
          (type) => typeof type === "string" && /(?:^|[/:])Order$/u.test(type),
        )
    )
      out.push(
        JSON.stringify([node.orderStatus ?? null, node.paymentMethod ?? null]),
      );
    if (node["@graph"]) visit(node["@graph"], depth + 1);
  };
  for (const document of jsonLd ?? []) visit(document, 0);
  return out.sort();
}

/** Only the schema.org Order nodes of the page's JSON-LD, as written. */
function orderMarkup(jsonLd: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const node = value as Record<string, unknown>;
    const types = [node["@type"]].flat();
    if (
      types.some(
        (type) => typeof type === "string" && /(?:^|[/:])Order$/u.test(type),
      )
    )
      out.push(JSON.stringify(node));
    if (node["@graph"]) visit(node["@graph"], depth + 1);
  };
  for (const document of jsonLd ?? []) visit(document, 0);
  return out.sort();
}

export async function receiptFingerprint(
  input: Pick<
    BrowserClipInput,
    "compactText" | "tables" | "jsonLd" | "lineEvidence"
  >,
  orderId: string | null,
): Promise<string | null> {
  const tableText = (input.tables ?? [])
    .map((table) => table.rows.map((row) => row.join(" | ")).join("\n"))
    .join("\n");
  const text = `${input.compactText ?? ""}\n${tableText}`;
  const amounts = moneyTokens(text);
  const lines = (input.lineEvidence ?? []).map((line) => [
    collapse(line.title),
    line.variant ? collapse(line.variant) : null,
    line.quantity ?? null,
    line.amount ?? null,
    line.sku ?? null,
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
