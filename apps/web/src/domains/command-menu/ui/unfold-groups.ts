import type { SearchResultGroup } from "@cubby/schemas/search";

import { foldedSiblingGroup } from "~/domains/search/ui/search-results";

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
      out.push(foldedSiblingGroup(sibling));
    }
  }
  return out;
}
