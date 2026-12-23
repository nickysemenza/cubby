import {
  productGroupFoldKind,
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
      foldedKind: productGroupFoldKind(slot.factsList),
    };
  }

  return out;
}

/**
 * Command menu has no inline disclosure, so keep folded siblings as separate
 * directly selectable results right after their leader.
 */
export function unfoldSearchGroupsForCommandMenu(
  groups: readonly SearchResultGroup[],
): SearchResultGroup[] {
  const out: SearchResultGroup[] = [];
  for (const group of groups) {
    const siblings = group.foldedSiblings;
    if (!siblings || siblings.length === 0) {
      out.push(group);
      continue;
    }
    const { foldedSiblings: _, foldedKind: __, ...leader } = group;
    out.push(leader);
    for (const sibling of siblings) {
      out.push({
        kind: "entity",
        key: `${sibling.primary.entityKind}:${sibling.primary.id}`,
        primary: sibling.bestMatch,
        linkedProduct: null,
      });
    }
  }
  return out;
}
