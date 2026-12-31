import { isPurchaseAdjustmentExpense } from "@cubby/schemas/expense-line-kind";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { escapeRegExp } from "es-toolkit";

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

const HAS_PRICE =
  /(?:[$€£¥₹]\s*\d|\b(?:usd|cad|eur|gbp|aud|jpy)\s*\d|\d\s*(?:usd|cad|eur|gbp|aud|jpy)\b|\b\d[\d,]*\.\d{2}\b)/iu;

/** Single owner of headings that open a recommendation or promotional section. */
const RECOMMENDATION_HEADING_PATTERNS = [
  /^you (?:may|might) also (?:like|enjoy|love)(?: these| this)?$/iu,
  /^recommended (?:(?:just )?for you|products?|items?|picks?|add-?ons?|accessories)(?: (?:based on|related to|from) [\p{L}\p{N}&,\s'-]{1,60})?$/iu,
  /^recommended (?:based on|related to) [\p{L}\p{N}&,\s'-]{1,60}$/iu,
  /^(?:our |top |your |personalized )?recommendations(?: for you)?$/iu,
  /^sponsored(?: (?:products?|items?|ads?|listings?|recommendations?))?(?: (?:related to|based on) [\p{L}\p{N}&,\s'-]{1,60})?$/iu,
  /^(?:customers?|shoppers?|people|others)(?: who (?:bought|viewed|ordered|purchased) (?:this|these)(?: (?:item|product|items|products))?)? also (?:bought|viewed|shopped(?: for)?|liked|ordered|purchased|considered)$/iu,
  /^frequently bought together$/iu,
  /^(?:similar|related) (?:items?|products?)(?: to consider| you (?:may|might) like)?$/iu,
  /^more (?:items?|products?) (?:to consider|you (?:may|might) (?:like|enjoy)|like (?:this|these))$/iu,
  /^more (?:to explore|like this)$/iu,
  /^explore more(?: (?:savings|deals|items?|products?))?$/iu,
  /^inspired by your (?:browsing history|shopping trends|recent (?:views|purchases|orders)|order|history)$/iu,
  /^recently viewed(?: (?:items?|products?))?$/iu,
  /^pick up where you left off$/iu,
  /^keep shopping(?: for [\p{L}\p{N}&,\s'-]{1,40})?$/iu,
  /^because you (?:viewed|bought|ordered|shopped)(?: [\p{L}\p{N}&,\s'-]{1,60})?$/iu,
  /^(?:popular|trending|featured|top) (?:items?|products?|picks?)(?: (?:for you|right now|now))?$/iu,
  /^(?:shop )?(?:special offers?|deals? for you|promotional offers?|promotions? for you|featured deals?|today's deals?)$/iu,
  /^(?:complete (?:the|your) (?:look|set)|pair(?:s| it)? (?:well )?with|goes (?:great |well )?with|don't forget(?: to add)?)$/iu,
  /^based on your (?:recent (?:orders?|purchases?|views?)|browsing history|order|purchase)$/iu,
  /^what other (?:customers?|shoppers?) (?:are )?(?:buying|viewing|bought)$/iu,
] as const;

/** An item's own metadata right below a title rules it out as a section heading. */
const ITEM_DETAIL_NEXT_LINE =
  /^(?:qty|quantity|sku|size|colou?r|style|variant)\s*[:x#]?\s+\S+/iu;

/** Order section boundaries that may carry an order ID or amount on the same line. */
const ORDER_BOUNDARY_WITH_AMOUNT =
  /^(?:(?:item(?:\(s\)|s)?\s+)?sub-?total\b|(?:order |grand )?total(?:\s+(?:paid|charged|due))?(?:\b|$)|(?:your |this )?order\s*(?:number|no\.?|num|id|#)\s*[:#]?\s*[\p{L}\p{N}]|confirmation\s*(?:number|no\.?|num|id|#)\s*[:#]?\s*[\p{L}\p{N}]|---\s*email\s+\d+\s+of\s+\d+\b|attached pdf:?$)/iu;

/** Order section headings that end a preceding recommendation section. */
const ORDER_SECTION_HEADING_PATTERNS = [
  /^(?:your |this )?order(?: (?:summary|details?|items?|contents?|confirmation|information|receipt|recap|breakdown|totals?))?$/iu,
  /^order (?:placed|date|confirmed)\b/iu,
  /^(?:thank you|thanks) for (?:your (?:order|purchase)|shopping with us)\b/iu,
  /^(?:items?|products?) (?:ordered|purchased|in (?:this|your) (?:order|shipment|package)|shipped|delivered)(?: \(\d+\))?$/iu,
  /^(?:ordered|purchased) (?:items?|products?)(?: \(\d+\))?$/iu,
  /^item(?:s|\(s\))?(?: \(\d+\))?$/iu,
  /^(?:shipment|package|parcel|delivery)(?: \d+(?: of \d+)?)?(?: (?:details?|summary|items?|contents?))?$/iu,
  /^(?:delivered|arriving|shipped|dispatched|fulfilled|preparing for shipment|out for delivery|in transit)(?:$|[\s:,-]+(?:on |by |to |in |\d|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun|today|tomorrow|yesterday))/iu,
  /^(?:shipping|delivery|billing) (?:address|details?|information|summary|method|to)\b/iu,
  /^(?:ship(?:ping|ped)?|deliver(?:ing|ed)?) to\b/iu,
  /^(?:receipt|invoice)(?: (?:details?|summary|for|number|no\.?|#))?(?:\b|$)/iu,
  /^(?:payment|billing) (?:summary|details?|method|information)\b/iu,
  /^(?:paid (?:with|by)|billed to)\b/iu,
  /^(?:item|product|description)\b.*\b(?:qty|quantity|price|amount|total)\b/iu,
] as const;

function foldTypography(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/[\u200B\u2060\uFEFF]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function cleanHeading(line: string): string {
  return foldTypography(line)
    .replace(/^#+\s*/u, "")
    .replace(/^(?:[-*_•·|>]\s*)+/u, "")
    .replace(/(?:\s*[-*_•·|])+$/u, "")
    .replace(/[:.!?]+$/u, "")
    .trim();
}

function classifyRecommendationHeading(
  line: string,
  nextLine: string | undefined,
): string | null {
  if (HAS_PRICE.test(line)) return null;
  if (nextLine && ITEM_DETAIL_NEXT_LINE.test(foldTypography(nextLine)))
    return null;
  const heading = cleanHeading(line);
  if (!heading) return null;
  return RECOMMENDATION_HEADING_PATTERNS.some((pattern) =>
    pattern.test(heading),
  )
    ? heading
    : null;
}

function isOrderSectionBoundary(line: string): boolean {
  const folded = foldTypography(line);
  if (!folded) return false;
  if (ORDER_BOUNDARY_WITH_AMOUNT.test(folded)) return true;
  if (HAS_PRICE.test(folded)) return false;
  const heading = cleanHeading(line);
  return (
    !!heading &&
    ORDER_SECTION_HEADING_PATTERNS.some((pattern) => pattern.test(heading))
  );
}

type IndexedSectionLine = {
  folded: string;
  start: number;
  end: number;
  recommendationHeading: string | null;
};

type IndexedOrderSource = {
  full: string;
  lines: IndexedSectionLine[];
  hasRecommendationSection: boolean;
};

function indexOrderSource(sourceText: string): IndexedOrderSource {
  const rawLines = sourceText
    .split(/\r\n?|\n/u)
    .map((raw) => ({ raw, folded: foldTypography(raw).toLowerCase() }))
    .filter(({ folded }) => folded.length > 0);
  const lines: IndexedSectionLine[] = [];
  let activeHeading: string | null = null;
  let hasRecommendationSection = false;
  let cursor = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const { raw, folded } = rawLines[i]!;
    if (activeHeading !== null && isOrderSectionBoundary(raw)) {
      activeHeading = null;
    } else {
      const heading = classifyRecommendationHeading(raw, rawLines[i + 1]?.raw);
      if (heading !== null) {
        activeHeading = heading;
        hasRecommendationSection = true;
      }
    }
    const start = cursor;
    const end = start + folded.length;
    lines.push({ folded, start, end, recommendationHeading: activeHeading });
    cursor = end + 1;
  }
  return {
    full: lines.map((line) => line.folded).join(" "),
    lines,
    hasRecommendationSection,
  };
}

function recommendationHeadingForSpan(
  indexed: IndexedOrderSource,
  start: number,
  end: number,
): string | null {
  let heading: string | null = null;
  for (const line of indexed.lines) {
    if (line.end <= start) continue;
    if (line.start >= end) break;
    if (line.recommendationHeading === null) return null;
    heading ??= line.recommendationHeading;
  }
  return heading;
}

function recommendationHeadingInIndexed(
  indexed: IndexedOrderSource,
  excerpt: string,
): string | null {
  if (!indexed.hasRecommendationSection) return null;
  const wanted = foldTypography(excerpt).toLowerCase();
  if (!wanted) return null;
  let matchedHeading: string | null = null;
  let at = indexed.full.indexOf(wanted);
  while (at !== -1) {
    const heading = recommendationHeadingForSpan(
      indexed,
      at,
      at + wanted.length,
    );
    if (heading === null) return null;
    matchedHeading ??= heading;
    at = indexed.full.indexOf(wanted, at + 1);
  }
  return matchedHeading;
}

/**
 * Returns the recommendation heading when every occurrence of `excerpt` in
 * `sourceText` falls after a recommendation heading and before the next order
 * section; null when any occurrence is outside a recommendation section or when
 * section boundaries are absent or unclear.
 */
export function recommendationHeadingForExcerpt(
  sourceText: string,
  excerpt: string,
): string | null {
  return recommendationHeadingInIndexed(indexOrderSource(sourceText), excerpt);
}

/**
 * Returns the recommendation heading when every whole-phrase occurrence of
 * `title` across independent `sources` (e.g. page text and tables) sits inside
 * a recommendation section; null whenever any occurrence is outside one.
 */
export function recommendationHeadingForTitle(
  sources: readonly string[],
  title: string,
): string | null {
  const wanted = foldTypography(title).toLowerCase();
  if (!wanted) return null;
  const indexed = sources.map(indexOrderSource);
  if (!indexed.some((source) => source.hasRecommendationSection)) return null;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}]|[\\p{L}\\p{N}][-_/.])(${escapeRegExp(wanted).replaceAll(" ", "\\s")})(?![-_/.]?[\\p{L}\\p{N}])`,
    "gu",
  );
  let matchedHeading: string | null = null;
  for (const source of indexed) {
    if (!source.full) continue;
    pattern.lastIndex = 0;
    for (const match of source.full.matchAll(pattern)) {
      const heading = recommendationHeadingForSpan(
        source,
        match.index,
        match.index + match[0].length,
      );
      if (heading === null) return null;
      matchedHeading ??= heading;
    }
  }
  return matchedHeading;
}

function recommendationLineIssue(path: string, heading: string): string {
  return `${path} appears only in a recommendation or promotional section (under "${heading}"), not in the order items; drop recommended or advertised products that were not purchased`;
}

/** Refuse any purchased line whose only evidence sits in a recommendation section. */
export function recommendationLineError(
  candidate: ExtractedOrderCandidate,
  sourceText: string,
  format: "stored" | "inline" = "stored",
): string | null {
  const indexed = indexOrderSource(sourceText);
  if (!indexed.hasRecommendationSection) return null;
  const refs = candidate.sourceReferences;
  const issues: string[] = [];
  candidate.lines.forEach((line, i) => {
    if (isPurchaseAdjustmentExpense(line)) return;
    const path =
      format === "inline"
        ? `lines[${i}].quote`
        : `sourceReferences.lines[${i}]`;
    const quote = refs?.lines[i];
    const heading = quote
      ? recommendationHeadingInIndexed(indexed, quote)
      : recommendationHeadingForTitle([sourceText], line.title);
    if (heading) issues.push(recommendationLineIssue(path, heading));
  });
  return issues.length ? `${issues.slice(0, 5).join(". ")}.` : null;
}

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
  const indexed = indexOrderSource(sourceText);
  const issues: string[] = [];
  const recommendationIssues: string[] = [];
  function check(path: string, quote: string | null, required = true) {
    if (quote === null) {
      if (required) issues.push(path + " needs a quote");
      return false;
    }
    const excerpt = normalizeEvidenceText(quote);
    if (!excerpt || !text.includes(excerpt)) {
      issues.push(path + " was not found in the Email");
      return false;
    }
    return true;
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
    refs[field].forEach((quote, i) => {
      const path =
        format === "inline"
          ? `${field}[${i}].quote`
          : `sourceReferences.${field}[${i}]`;
      const found = check(path, quote);
      if (found && field === "lines") {
        const line = candidate.lines[i];
        if (!line || !isPurchaseAdjustmentExpense(line)) {
          const heading = recommendationHeadingInIndexed(indexed, quote);
          if (heading)
            recommendationIssues.push(recommendationLineIssue(path, heading));
        }
      }
    });
  }
  candidate.orderAliases?.forEach(({ value }, i) =>
    check(`orderAliases[${i}].value`, value),
  );
  if (!issues.length && !recommendationIssues.length) return null;
  if (!issues.length) return `${recommendationIssues.slice(0, 5).join(". ")}.`;
  return `${[...issues, ...recommendationIssues].slice(0, 5).join(". ")}. Copy one contiguous excerpt per submitted fact in order, including each line and payment. Whitespace is normalized. Keep punctuation as printed.`;
}
