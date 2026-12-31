import type { VendorId } from "@cubby/schemas/identifiers";

import { WALLET_PREFIX } from "~/domains/financial-transaction/server/policy/bipartite-dedup";
import type { DuplicateCandidateBase } from "~/server/generic/duplicates/core";
import type { KnownDuplicateEvidenceItem } from "~/server/generic/duplicates/wording";

/** Legal suffixes stripped when normalizing a Store name key (meaningful words stay). */
const STORE_LEGAL_SUFFIXES: ReadonlySet<string> = new Set([
  "inc",
  "llc",
  "ltd",
  "co",
  "corp",
  "corporation",
  "ab",
  "gmbh",
]);

/** Minimum leading-word letter count for two store names to count as related on a shared Purchase pair. */
const STORE_RELATED_FIRST_WORD_MIN_LETTERS = 4;

/** Minimum word count of the shorter name for `store_name_extends` to fire. */
export const STORE_NAME_EXTENDS_MIN_WORDS = 2;

/** Minimum normalized key length for a shared name or alias (`store_shared_alias`). */
export const STORE_SHARED_ALIAS_MIN_LENGTH = 4;

/** Minimum compact key length before a spelling typo can relate two store names on a Purchase pair. */
const STORE_SPELLING_MIN_LENGTH = 5;

/** Maximum edit distance for store names of 5–8 alphanumeric characters. */
const STORE_SPELLING_SHORT_MAX_EDIT_DISTANCE = 1;

/** Compact length threshold at which a 2-character spelling difference stays specific. */
const STORE_SPELLING_LONG_MIN_LENGTH = 9;

/** Maximum edit distance for store names of 9+ alphanumeric characters. */
const STORE_SPELLING_LONG_MAX_EDIT_DISTANCE = 2;

export type VendorDuplicateRecord = {
  readonly id: VendorId;
  readonly shortcode: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly systemKey: string | null;
  /** True when the Store has at least one live (non-deleted) Purchase. */
  readonly hasLivePurchase: boolean;
};

export type VendorDuplicateCandidate = Extract<
  DuplicateCandidateBase<VendorId>,
  { kind: "pair" }
> & {
  readonly left: VendorDuplicateRecord;
  readonly right: VendorDuplicateRecord;
  readonly markedDistinct: boolean;
  /** Count of likely (or proved) Purchase duplicate pairs connecting these two stores. */
  readonly likelyPurchasePairCount: number;
};

export type VendorDuplicateEvidence = KnownDuplicateEvidenceItem<
  | "marked_distinct"
  | "two_system_stores"
  | "store_same_normalized_name"
  | "store_likely_purchase_pair"
  | "store_name_extends"
  | "store_shared_alias"
>;

const TRAILING_DOT_COM_RE =
  /\.com(?=\s*(?:[,.]?\s*(?:inc|llc|ltd|co|corp|corporation|ab|gmbh)\.?\s*)*$)/u;

/**
 * Normalized words of a Store label: lowercased, accents removed, trailing
 * `.com` removed, apostrophes elided, split on punctuation/whitespace, leading
 * `"the"` and trailing legal suffixes stripped (keeping meaningful words).
 */
export function storeNameWords(raw: string): readonly string[] {
  const cleaned = raw
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim()
    .replace(/['’]/gu, "")
    .replace(TRAILING_DOT_COM_RE, "");

  const words = cleaned.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length > 1 && words[0] === "the") {
    words.shift();
  }
  while (words.length > 1 && STORE_LEGAL_SUFFIXES.has(words.at(-1)!)) {
    words.pop();
  }
  return words;
}

/**
 * Single-owner Store duplicate name key: `storeNameWords` joined with no spaces
 * or punctuation ("The Fern Nursery" = "Fern Nursery", "Café Lumo" = "Cafe Lumo",
 * "lumobyfern.com" = "Lumo by Fern", while "Pearl" != "Pearl Market").
 */
export function storeNameKey(raw: string): string {
  return storeNameWords(raw).join("");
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

function smallSpellingDistance(
  leftKey: string,
  rightKey: string,
): number | null {
  if (!leftKey || !rightKey) return null;
  if (leftKey === rightKey) {
    return leftKey.length >= STORE_SHARED_ALIAS_MIN_LENGTH ? 0 : null;
  }
  const minLen = Math.min(leftKey.length, rightKey.length);
  if (minLen < STORE_SPELLING_MIN_LENGTH) return null;
  const maxDist =
    minLen >= STORE_SPELLING_LONG_MIN_LENGTH
      ? STORE_SPELLING_LONG_MAX_EDIT_DISTANCE
      : STORE_SPELLING_SHORT_MAX_EDIT_DISTANCE;
  const dist = damerauLevenshtein(leftKey, rightKey, maxDist);
  return dist <= maxDist ? dist : null;
}

const letterCount = (word: string): number =>
  word.replace(/\P{L}/gu, "").length;

function areStoreLabelsRelated(leftLabel: string, rightLabel: string): boolean {
  // An alias can be a card descriptor; two stores don't match on the wallet name.
  const leftWords = storeNameWords(leftLabel.replace(WALLET_PREFIX, ""));
  const rightWords = storeNameWords(rightLabel.replace(WALLET_PREFIX, ""));
  if (leftWords.length === 0 || rightWords.length === 0) return false;

  // Same first word of 4+ letters.
  if (
    leftWords[0] === rightWords[0] &&
    letterCount(leftWords[0]!) >= STORE_RELATED_FIRST_WORD_MIN_LETTERS
  ) {
    return true;
  }

  // Every word of the shorter name appears in the longer.
  const [shorter, longer] =
    leftWords.length <= rightWords.length
      ? [leftWords, rightWords]
      : [rightWords, leftWords];
  const longerSet = new Set(longer);
  if (shorter.every((word) => longerSet.has(word))) {
    return true;
  }

  // Small spelling difference on the compact store-name keys.
  return (
    smallSpellingDistance(leftWords.join(""), rightWords.join("")) !== null
  );
}

/**
 * True when two Stores' names or aliases are related enough to corroborate a
 * likely cross-store Purchase pair.
 */
export function areStoreNamesRelated(
  left: Pick<VendorDuplicateRecord, "name" | "aliases">,
  right: Pick<VendorDuplicateRecord, "name" | "aliases">,
): boolean {
  const leftLabels = [left.name, ...left.aliases];
  const rightLabels = [right.name, ...right.aliases];
  for (const l of leftLabels) {
    for (const r of rightLabels) {
      if (areStoreLabelsRelated(l, r)) return true;
    }
  }
  return false;
}

/**
 * True when the longer Store name starts with all words of the shorter Store
 * name and the shorter name has at least 2 words.
 */
export function matchStoreNameExtends(
  leftName: string,
  rightName: string,
): { readonly shorterLabel: string; readonly longerLabel: string } | null {
  const leftWords = storeNameWords(leftName);
  const rightWords = storeNameWords(rightName);
  if (leftWords.length === rightWords.length) return null;
  if (leftWords.join("") === rightWords.join("")) return null;

  const [shorterWords, longerWords, shorterLabel, longerLabel] =
    leftWords.length < rightWords.length
      ? [leftWords, rightWords, leftName, rightName]
      : [rightWords, leftWords, rightName, leftName];

  if (shorterWords.length < STORE_NAME_EXTENDS_MIN_WORDS) return null;
  if (!shorterWords.every((word, idx) => longerWords[idx] === word)) {
    return null;
  }
  return { shorterLabel, longerLabel };
}

/**
 * Find a shared normalized name or alias (4+ characters) across two Stores.
 */
function findSharedStoreAlias(
  left: Pick<VendorDuplicateRecord, "name" | "aliases">,
  right: Pick<VendorDuplicateRecord, "name" | "aliases">,
): {
  readonly sharedKey: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
} | null {
  const rightByKey = new Map<string, string>();
  for (const label of [right.name, ...right.aliases]) {
    const key = storeNameKey(label);
    if (key.length >= STORE_SHARED_ALIAS_MIN_LENGTH && !rightByKey.has(key)) {
      rightByKey.set(key, label);
    }
  }
  for (const label of [left.name, ...left.aliases]) {
    const key = storeNameKey(label);
    if (key.length < STORE_SHARED_ALIAS_MIN_LENGTH) continue;
    const rightLabel = rightByKey.get(key);
    if (rightLabel !== undefined) {
      return { sharedKey: key, leftLabel: label, rightLabel };
    }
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

  const leftKey = storeNameKey(left.name);
  const rightKey = storeNameKey(right.name);
  const sameNormalizedName = leftKey !== "" && leftKey === rightKey;

  if (sameNormalizedName) {
    items.push({
      code: "store_same_normalized_name",
      weight: "strong",
      facts: {
        normalizedName: leftKey,
        leftLabel: left.name,
        rightLabel: right.name,
      },
    });
  }

  if (candidate.likelyPurchasePairCount >= 1) {
    if (areStoreLabelsRelated(left.name, right.name)) {
      items.push({
        code: "store_likely_purchase_pair",
        weight: "strong",
        facts: { count: candidate.likelyPurchasePairCount },
      });
    } else if (areStoreNamesRelated(left, right)) {
      items.push({
        code: "store_likely_purchase_pair",
        weight: "weak",
        facts: { count: candidate.likelyPurchasePairCount },
      });
    }
  }

  if (!sameNormalizedName && left.hasLivePurchase && right.hasLivePurchase) {
    const extendsMatch = matchStoreNameExtends(left.name, right.name);
    if (extendsMatch) {
      items.push({
        code: "store_name_extends",
        weight: "weak",
        facts: extendsMatch,
      });
    }

    const sharedAlias = findSharedStoreAlias(left, right);
    if (sharedAlias) {
      items.push({
        code: "store_shared_alias",
        weight: "weak",
        facts: sharedAlias,
      });
    }
  }

  return items;
}
