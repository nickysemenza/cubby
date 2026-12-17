import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
/** Compare copied evidence across line breaks, table cells and typographic spacing. */
export function normalizeEvidenceText(
  value: string,
  options: { ignoreBrandMarks?: boolean } = {},
): string {
  const text = options.ignoreBrandMarks ? value.replace(/[®™℠]/gu, "") : value;
  return text.replace(/\s+/gu, " ").trim();
}

/** The ordinary Pi tool and the MCP writer check the same evidence contract. */
export function orderCitationError(
  candidate: ExtractedOrderCandidate,
  sourceText: string,
) {
  const refs = candidate.sourceReferences;
  const quotes = refs
    ? [
        ...(candidate.orderAliases ?? []).map((alias) => alias.value),
        refs.orderId,
        refs.orderedAt,
        refs.printedGrandTotal,
        ...refs.lines,
        ...refs.payments,
      ].filter((quote) => quote !== null)
    : [];
  // Excerpts copied across line breaks or table cells differ only in
  // whitespace; that refusal sent receipts to a stronger model (2026-11).
  const text = normalizeEvidenceText(sourceText);
  const missing = quotes.filter((quote) => {
    const excerpt = normalizeEvidenceText(quote);
    return !excerpt || !text.includes(excerpt);
  });
  if (
    !refs ||
    (candidate.orderId !== null && refs.orderId === null) ||
    (candidate.orderedAt !== null && refs.orderedAt === null) ||
    (candidate.printedGrandTotal !== null && refs.printedGrandTotal === null) ||
    refs.lines.length !== candidate.lines.length ||
    refs.payments.length !== candidate.payments.length ||
    missing.length > 0
  )
    return `Source references must quote the current retained Email and cover every submitted identifier, date, total, line and payment. Copy one verbatim contiguous substring from the Email for each reference (whitespace/line breaks are normalized; do not add ':', ',' or ';', skip intervening lines, or join separate excerpts). Repair the references before publication.${
      missing.length > 0
        ? ` Not found in the Email: ${missing
            .slice(0, 5)
            .map((quote) => JSON.stringify(quote.slice(0, 120)))
            .join(", ")}.`
        : ""
    }`;
  return null;
}
