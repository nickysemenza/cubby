import { compactStatementMerchantKey } from "@cubby/schemas/statement-answers";

import { asArray, jsonLdNodes, text, typeIs } from "./ai-receipt-extraction";
import { ownStoreDomain } from "./domain-scope";

const MAX_RAW_NAME_LENGTH = 120;
const MAX_STORE_NAME_LENGTH = 80;

const TRAILING_GENERIC_WORD =
  /(?:[\s,.:;|/–—-]+)(?:shop|store|official|online|inc|incorporated|llc|l\.l\.c|ltd|limited|co|company|corp|corporation)\.?$/iu;

const cleanCandidate = (raw: string | null): string | null => {
  if (!raw) return null;
  const collapsed = raw.replace(/\s+/gu, " ").trim();
  if (
    !collapsed ||
    collapsed.length > MAX_RAW_NAME_LENGTH ||
    /\p{Cc}/u.test(collapsed)
  )
    return null;
  return collapsed;
};

function candidateNames(jsonLd: readonly unknown[]): string[] {
  const nodes = jsonLdNodes(jsonLd);
  const rawValues = [
    ...nodes
      .filter((node) => typeIs(node, "Product") || typeIs(node, "ProductGroup"))
      .flatMap((node) => asArray(node.brand)),
    ...nodes
      .filter((node) => typeIs(node, "Offer") || typeIs(node, "AggregateOffer"))
      .flatMap((node) => asArray(node.seller)),
    ...nodes
      .filter(
        (node) =>
          typeIs(node, "Organization") ||
          typeIs(node, "WebSite") ||
          typeIs(node, "OnlineStore"),
      )
      .flatMap((node) => asArray(node.name)),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of rawValues) {
    const cleaned = cleanCandidate(text(entry));
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function matchAfterStripping(
  candidate: string,
  domainKey: string,
): string | null {
  let current = candidate;
  while (TRAILING_GENERIC_WORD.test(current)) {
    const next = current.replace(TRAILING_GENERIC_WORD, "").trim();
    if (!next || next === current) break;
    current = next;
    if (
      current.length <= MAX_STORE_NAME_LENGTH &&
      compactStatementMerchantKey(current) === domainKey
    )
      return current;
  }
  return null;
}

/**
 * Derive a store's name and own registrable domain from a product page's
 * JSON-LD markup, returning `null` unless a candidate matches the domain's
 * first label directly or after stripping trailing generic store/company words.
 */
export function storeFromMarkup(
  jsonLd: readonly unknown[] | undefined,
  host: string,
): { name: string; domain: string } | null {
  const domain = ownStoreDomain(host);
  if (!domain || !jsonLd?.length) return null;
  const domainKey = compactStatementMerchantKey(domain.split(".")[0] ?? "");
  if (!domainKey) return null;
  const candidates = candidateNames(jsonLd);
  for (const candidate of candidates) {
    if (
      candidate.length <= MAX_STORE_NAME_LENGTH &&
      compactStatementMerchantKey(candidate) === domainKey
    )
      return { name: candidate, domain };
  }
  for (const candidate of candidates) {
    const stripped = matchAfterStripping(candidate, domainKey);
    if (stripped) return { name: stripped, domain };
  }
  return null;
}
