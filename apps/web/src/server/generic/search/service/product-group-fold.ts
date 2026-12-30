import {
  differingGroupFactKeys,
  formatGroupMemberDiff,
  productGroupFactKey,
  productGroupFacts,
  productGroupFoldKind,
  type ProductGroupFacts,
} from "@cubby/schemas/product-group";
import type {
  SearchFoldedSibling,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { z } from "zod";

export const productGroupMembershipSchema = z.object({
  brandId: z.string(),
  groupKey: z.string(),
  facts: productGroupFacts,
});
export type ProductGroupMembership = z.output<
  typeof productGroupMembershipSchema
>;

/** Extract the Product shortcode of a search result group, or null for non-Products. */
function searchGroupProductShortcode(group: SearchResultGroup): string | null {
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
    const differing = differingGroupFactKeys(slot.factsList);
    const siblings = slot.siblings.map((sibling, i) => {
      const facts = slot.factsList[i + 1] ?? {};
      const summary =
        formatGroupMemberDiff(facts, differing) ??
        formatGroupMemberDiff(facts, productGroupFactKey.options);
      return summary ? { ...sibling, factSummary: summary } : sibling;
    });
    out[slot.index] = {
      ...leader,
      foldedSiblings: siblings,
      foldedKind: productGroupFoldKind(slot.factsList),
    };
  }

  return out;
}
