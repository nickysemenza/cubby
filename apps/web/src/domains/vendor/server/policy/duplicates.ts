import type { VendorId } from "@cubby/schemas/identifiers";
import {
  compactStatementMerchantKey,
  MIN_COMPACT_MERCHANT_KEY_LENGTH,
} from "@cubby/schemas/statement-answers";
import { normalizeBrowserDomain } from "@cubby/schemas/values/browser-domains";

import {
  normalizeVendorName,
  vendorNamesMatch,
} from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { broadcastSender, distinctWebsiteDomain } from "~/lib/vendor/domains";
import type { DuplicateCandidateBase } from "~/server/generic/duplicates/core";
import type { KnownDuplicateEvidenceItem } from "~/server/generic/duplicates/wording";

/** Minimum compact alphanumeric length before a spelling typo can match two store names. */
export const STORE_SPELLING_MIN_LENGTH = 5;

/** Maximum edit distance for store names of 5–8 alphanumeric characters. */
export const STORE_SPELLING_SHORT_MAX_EDIT_DISTANCE = 1;

/** Compact length threshold at which a 2-character spelling difference stays specific. */
export const STORE_SPELLING_LONG_MIN_LENGTH = 9;

/** Maximum edit distance for store names of 9+ alphanumeric characters. */
export const STORE_SPELLING_LONG_MAX_EDIT_DISTANCE = 2;

/** Minimum number of likely cross-store Purchase pairs for weak store evidence. */
export const STORE_CROSS_PURCHASE_WEAK_MIN = 1;

/** Minimum number of likely cross-store Purchase pairs for strong store evidence. */
export const STORE_CROSS_PURCHASE_STRONG_MIN = 2;

export type VendorDuplicateRecord = {
  readonly id: VendorId;
  readonly shortcode: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly website: string | null;
  readonly browserDomains: readonly string[];
  readonly orderEmailSenders: readonly string[];
  readonly systemKey: string | null;
};

export type VendorDuplicateCandidate = Extract<
  DuplicateCandidateBase<VendorId>,
  { kind: "pair" }
> & {
  readonly left: VendorDuplicateRecord;
  readonly right: VendorDuplicateRecord;
  readonly markedDistinct: boolean;
  /**
   * Number of live Vendors using each normalized email sender across the household.
   * A shared sender counts only when no third store uses it (`count <= 2`).
   */
  readonly senderStoreCounts: Readonly<Record<string, number>>;
  /**
   * Number of live Vendors using each distinct site domain across the household.
   * A shared site domain counts only when no third store uses it (`count <= 2`).
   */
  readonly domainStoreCounts: Readonly<Record<string, number>>;
  /** Count of likely (or proved) Purchase duplicate pairs connecting these two stores. */
  readonly likelyPurchasePairCount: number;
};

export type VendorDuplicateEvidence = KnownDuplicateEvidenceItem<
  | "marked_distinct"
  | "two_system_stores"
  | "store_same_normalized_name"
  | "store_name_contains"
  | "store_small_spelling_difference"
  | "store_shared_email_sender"
  | "store_shared_site_domain"
  | "store_likely_purchase_pair"
  | "store_likely_purchase_pairs"
>;

/** Normalized non-broadcast order email senders for a store. */
export function vendorExclusiveSenderKeys(
  record: Pick<VendorDuplicateRecord, "orderEmailSenders">,
): readonly string[] {
  const result = new Set<string>();
  for (const raw of record.orderEmailSenders) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized || broadcastSender(normalized)) continue;
    result.add(normalized);
  }
  return [...result].sort();
}

/** Distinct (non-platform) registrable site domains from a store's website and browser domains. */
export function vendorDistinctSiteDomains(
  record: Pick<VendorDuplicateRecord, "website" | "browserDomains">,
): readonly string[] {
  const result = new Set<string>();
  const site = distinctWebsiteDomain(record.website);
  if (site) result.add(site);
  for (const raw of record.browserDomains) {
    const host = normalizeBrowserDomain(raw);
    if (!host) continue;
    const domain = distinctWebsiteDomain(`https://${host}`);
    if (domain) result.add(domain);
  }
  return [...result].sort();
}

/** Bounded Damerau-Levenshtein (optimal string alignment) distance. */
function damerauLevenshtein(
  left: string,
  right: string,
  maxDistance: number,
): number {
  const aLen = left.length;
  const bLen = right.length;
  if (Math.abs(aLen - bLen) > maxDistance) return maxDistance + 1;
  if (left === right) return 0;

  let prevPrev = Array.from({ length: bLen + 1 }, () => 0);
  let prev = Array.from({ length: bLen + 1 }, (_, index) => index);
  let curr = Array.from({ length: bLen + 1 }, () => 0);

  for (let i = 1; i <= aLen; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= bLen; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let best = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      if (
        i > 1 &&
        j > 1 &&
        left[i - 1] === right[j - 2] &&
        left[i - 2] === right[j - 1]
      ) {
        best = Math.min(best, prevPrev[j - 2]! + 1);
      }
      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bLen]!;
}

function smallSpellingDistance(left: string, right: string): number | null {
  const ca = compactStatementMerchantKey(left);
  const cb = compactStatementMerchantKey(right);
  if (!ca || !cb) return null;
  if (ca === cb) {
    return ca.length >= MIN_COMPACT_MERCHANT_KEY_LENGTH ? 0 : null;
  }
  const minLen = Math.min(ca.length, cb.length);
  if (minLen < STORE_SPELLING_MIN_LENGTH) return null;
  const maxDist =
    minLen >= STORE_SPELLING_LONG_MIN_LENGTH
      ? STORE_SPELLING_LONG_MAX_EDIT_DISTANCE
      : STORE_SPELLING_SHORT_MAX_EDIT_DISTANCE;
  const dist = damerauLevenshtein(ca, cb, maxDist);
  return dist <= maxDist ? dist : null;
}

function evaluateNameEvidence(
  left: VendorDuplicateRecord,
  right: VendorDuplicateRecord,
): VendorDuplicateEvidence | null {
  const leftLabels = [left.name, ...left.aliases];
  const rightLabels = [right.name, ...right.aliases];

  // 1. Exact same normalized name (strong).
  for (const l of leftLabels) {
    const nl = normalizeVendorName(l);
    if (!nl) continue;
    for (const r of rightLabels) {
      const nr = normalizeVendorName(r);
      if (nr && nl === nr) {
        return {
          code: "store_same_normalized_name",
          weight: "strong",
          facts: {
            normalizedName: nl,
            leftLabel: l,
            rightLabel: r,
          },
        };
      }
    }
  }

  // 2. One normalized name contains the other (weak, via shared vendorNamesMatch).
  for (const l of leftLabels) {
    for (const r of rightLabels) {
      if (vendorNamesMatch(l, r)) {
        return {
          code: "store_name_contains",
          weight: "weak",
          facts: { leftLabel: l, rightLabel: r },
        };
      }
    }
  }

  // 3. Small spelling difference (weak).
  let bestSpelling: {
    leftLabel: string;
    rightLabel: string;
    editDistance: number;
  } | null = null;
  for (const l of leftLabels) {
    for (const r of rightLabels) {
      const dist = smallSpellingDistance(l, r);
      if (
        dist !== null &&
        (bestSpelling === null || dist < bestSpelling.editDistance)
      ) {
        bestSpelling = { leftLabel: l, rightLabel: r, editDistance: dist };
      }
    }
  }
  if (bestSpelling) {
    return {
      code: "store_small_spelling_difference",
      weight: "weak",
      facts: bestSpelling,
    };
  }

  return null;
}

/** Pure evidence evaluator for a Store (Vendor) duplicate pair. */
export function evaluateVendorDuplicateEvidence(
  candidate: VendorDuplicateCandidate,
): readonly VendorDuplicateEvidence[] {
  const { left, right } = candidate;
  const items: VendorDuplicateEvidence[] = [];

  if (candidate.markedDistinct) {
    items.push({
      code: "marked_distinct",
      weight: "veto",
      facts: { entity: "vendor" },
    });
  }
  if (left.systemKey !== null && right.systemKey !== null) {
    items.push({
      code: "two_system_stores",
      weight: "veto",
      facts: {
        leftSystemKey: left.systemKey,
        rightSystemKey: right.systemKey,
      },
    });
  }

  const nameEvidence = evaluateNameEvidence(left, right);
  if (nameEvidence) items.push(nameEvidence);

  // Shared email sender: strong only if no third store uses it (count <= 2).
  const rightSenders = new Set(vendorExclusiveSenderKeys(right));
  const exclusiveSenders = vendorExclusiveSenderKeys(left).filter(
    (sender) =>
      rightSenders.has(sender) &&
      (candidate.senderStoreCounts[sender] ?? 2) <= 2,
  );
  if (exclusiveSenders.length > 0) {
    items.push({
      code: "store_shared_email_sender",
      weight: "strong",
      facts: { senders: exclusiveSenders },
    });
  }

  // Shared site domain: strong only if no third store uses it (count <= 2).
  const rightDomains = new Set(vendorDistinctSiteDomains(right));
  const exclusiveDomains = vendorDistinctSiteDomains(left).filter(
    (domain) =>
      rightDomains.has(domain) &&
      (candidate.domainStoreCounts[domain] ?? 2) <= 2,
  );
  if (exclusiveDomains.length > 0) {
    items.push({
      code: "store_shared_site_domain",
      weight: "strong",
      facts: { domains: exclusiveDomains },
    });
  }

  // Likely Purchase pairs across the two stores: 1 = weak, 2+ = strong.
  if (candidate.likelyPurchasePairCount >= STORE_CROSS_PURCHASE_STRONG_MIN) {
    items.push({
      code: "store_likely_purchase_pairs",
      weight: "strong",
      facts: { count: candidate.likelyPurchasePairCount },
    });
  } else if (
    candidate.likelyPurchasePairCount >= STORE_CROSS_PURCHASE_WEAK_MIN
  ) {
    items.push({
      code: "store_likely_purchase_pair",
      weight: "weak",
      facts: { count: candidate.likelyPurchasePairCount },
    });
  }

  return items;
}
