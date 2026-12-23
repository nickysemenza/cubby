import {
  productGroupFactKey,
  type ProductGroupFactKey,
  type ProductGroupFacts,
} from "@cubby/schemas/product-group";
import type {
  SearchFoldedSibling,
  SearchResultGroup,
} from "@cubby/schemas/search";

export interface ProductGroupMembership {
  brandId: string;
  groupKey: string;
  facts: ProductGroupFacts;
}

const SIZE_ONLY_KEYS = new Set<ProductGroupFactKey>([
  "amount",
  "count",
  "size",
]);

const normalizeFact = (value: string | undefined): string =>
  (value ?? "").normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

function foldKindForFacts(
  factsList: readonly ProductGroupFacts[],
): "sizes" | "versions" {
  const differing: ProductGroupFactKey[] = [];
  for (const key of productGroupFactKey.options) {
    let anyPresent = false;
    const distinct = new Set<string>();
    for (const facts of factsList) {
      const normalized = normalizeFact(facts[key]?.value);
      if (normalized) anyPresent = true;
      distinct.add(normalized);
    }
    if (anyPresent && distinct.size > 1) differing.push(key);
  }
  return differing.length > 0 &&
    differing.every((key) => SIZE_ONLY_KEYS.has(key))
    ? "sizes"
    : "versions";
}

/** Extract the Product shortcode of a search result group, or null for non-Products. */
export function searchGroupProductShortcode(
  group: SearchResultGroup,
): string | null {
  if (group.kind === "product") return group.primary.id;
  if (group.primary.entityKind === "product") return group.primary.id;
  return null;
}

/**
 * Post-retrieval folding on already-returned web search results.
 *
 * Keeps retrieval and ranking completely untouched: the best-ranked member of
 * each `(brandId, groupKey)` stays at its exact original position, and later
 * siblings in the same result list collapse under it in their original order.
 * Ungrouped products, non-products, and single-hit groups pass through intact.
 */
export function foldSearchResultGroups(
  groups: readonly SearchResultGroup[],
  memberships: ReadonlyMap<string, ProductGroupMembership>,
): SearchResultGroup[] {
  if (groups.length < 2 || memberships.size === 0) return [...groups];

  type LeaderSlot = {
    index: number;
    siblings: SearchFoldedSibling[];
    factsList: ProductGroupFacts[];
  };

  const out: SearchResultGroup[] = [];
  const leaders = new Map<string, LeaderSlot>();

  for (const group of groups) {
    const code = searchGroupProductShortcode(group);
    const membership = code ? memberships.get(code) : undefined;
    if (!membership) {
      out.push(group);
      continue;
    }

    const compositeKey = `${membership.brandId}:${membership.groupKey}`;
    const existing = leaders.get(compositeKey);
    if (!existing) {
      const index = out.length;
      out.push(group);
      leaders.set(compositeKey, {
        index,
        siblings: [],
        factsList: [membership.facts],
      });
      continue;
    }

    existing.siblings.push({
      primary: group.primary,
      bestMatch: group.kind === "product" ? group.bestMatch : group.primary,
      ...(Object.keys(membership.facts).length > 0
        ? { facts: membership.facts }
        : {}),
    });
    existing.factsList.push(membership.facts);
  }

  for (const slot of leaders.values()) {
    if (slot.siblings.length === 0) continue;
    const leader = out[slot.index];
    if (!leader) continue;
    out[slot.index] = {
      ...leader,
      foldedSiblings: slot.siblings,
      foldedKind: foldKindForFacts(slot.factsList),
    };
  }

  return out;
}
