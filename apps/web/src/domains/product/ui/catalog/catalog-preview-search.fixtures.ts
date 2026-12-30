import type { ListSearch } from "~/entity/entity-list/list-slot-types";

/** Apply a partial ListSearch patch, dropping keys explicitly cleared with undefined. */
export function applyListSearchPatch(
  current: ListSearch,
  patch: Partial<ListSearch>,
): ListSearch {
  const next: ListSearch = { ...current, ...patch };
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined) delete next[key];
  }
  return next;
}
