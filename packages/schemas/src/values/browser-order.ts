/**
 * The number a page prints, with its label, as `cubby-capture` keys it. Find a
 * Purchase with `normalizeOrderKey`, which also drops the label.
 */
export const browserOrderKey = (value: string) =>
  value.trim().replace(/^#\s*/u, "").toUpperCase();

/** Follow the same nested identity fields and depth as cubby-capture's
 * json_ld_order_numbers. Keep dates on their own order node. */
export function browserOrderFacts(items: readonly unknown[]) {
  const facts: Record<string, unknown>[] = [];
  function visit(value: unknown, depth: number) {
    if (depth > 8 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const child of value) visit(child, depth + 1);
      return;
    }
    const node = value as Record<string, unknown>;
    if (
      node.orderNumber !== undefined ||
      node.confirmationNumber !== undefined
    ) {
      facts.push({
        "@type": node["@type"],
        orderNumber: node.orderNumber,
        confirmationNumber: node.confirmationNumber,
        orderDate: node.orderDate,
      });
    }
    for (const key of [
      "@graph",
      "mainEntity",
      "partOfInvoice",
      "referencesOrder",
    ])
      visit(node[key], depth + 1);
  }
  for (const item of items) visit(item, 1);
  return facts;
}

export function browserJsonLdSummary(
  items: readonly unknown[],
  order: boolean,
) {
  if (!items.length) return undefined;
  const full = JSON.stringify(items);
  if (full.length <= 8000 || !order) return full.slice(0, 8000);
  const compact = JSON.stringify(browserOrderFacts(items));
  return compact.length <= 8000 ? compact : '{"orderEvidenceIncomplete":true}';
}

/** No markup gives no documents. Invalid or truncated markup cannot prove an order. */
export function readOrderMarkup(summary: string | undefined): unknown[] | null {
  if (!summary) return [];
  try {
    const value: unknown = JSON.parse(summary);
    if (
      !value ||
      typeof value !== "object" ||
      "orderEvidenceIncomplete" in value
    )
      return null;
    return Array.isArray(value) ? value : [value];
  } catch {
    // SILENT: A capture can end mid-token. Callers must hold or refuse it.
    return null;
  }
}
