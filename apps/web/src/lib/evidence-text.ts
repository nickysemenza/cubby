import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
/** Compare copied evidence across line breaks, table cells and typographic spacing. */
export function normalizeEvidenceText(
  value: string,
  options: { ignoreBrandMarks?: boolean } = {},
): string {
  const text = options.ignoreBrandMarks ? value.replace(/[®™℠]/gu, "") : value;
  return text.replace(/\s+/gu, " ").trim();
}

const PROVISIONAL_TOTAL =
  /\b(?:estimated|provisional|approximate)\s+(?:[\p{L}-]+\s+){0,2}(?:total|tax|taxes|amount|price|cost|charge|payment)\b|\b(?:pre-?)?authori[sz]ation\s+(?:hold|amount)|\btemporar(?:y|ily)\s+(?:[\p{L}-]+\s+){0,2}(?:hold|authori[sz]|charge)|\btotal\s*\(?\s*(?:is\s+)?(?:an?\s+)?estimated?\b|\bfinal\s+(?:total|charge|amount|price)\s+(?:will|may|could)\b/iu;

/** Whether an order source says its total can still change before the charge. */
export const printsProvisionalTotal = (text: string) =>
  PROVISIONAL_TOTAL.test(normalizeEvidenceText(text));

/** The ordinary Pi tool and the MCP writer check the same evidence contract. */
export function orderCitationError(
  candidate: ExtractedOrderCandidate,
  sourceText: string,
  format: "stored" | "inline" = "stored",
) {
  const refs = candidate.sourceReferences;
  if (!refs)
    return "Include candidate.sourceReferences from the current retained Email.";
  const text = normalizeEvidenceText(sourceText);
  const issues: string[] = [];
  function check(path: string, quote: string | null, required = true) {
    if (quote === null) {
      if (required) issues.push(path + " needs a quote");
      return;
    }
    const excerpt = normalizeEvidenceText(quote);
    if (!excerpt || !text.includes(excerpt))
      issues.push(path + " was not found in the Email");
  }
  for (const field of ["orderId", "orderedAt", "printedGrandTotal"] as const)
    check("sourceReferences." + field, refs[field], candidate[field] !== null);
  for (const field of ["lines", "payments"] as const) {
    const expected = candidate[field].length;
    const received = refs[field].length;
    if (expected !== received)
      issues.push(
        `sourceReferences.${field} expected ${expected} quotes and received ${received}`,
      );
    refs[field].forEach((quote, i) =>
      check(
        format === "inline"
          ? `${field}[${i}].quote`
          : `sourceReferences.${field}[${i}]`,
        quote,
      ),
    );
  }
  candidate.orderAliases?.forEach(({ value }, i) =>
    check(`orderAliases[${i}].value`, value),
  );
  if (!issues.length) return null;
  return `${issues.slice(0, 5).join(". ")}. Copy one contiguous excerpt per submitted fact in order, including each line and payment. Whitespace is normalized. Keep punctuation as printed.`;
}
