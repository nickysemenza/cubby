import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type {
  FilterOptionItem,
  FilterOptionProjection,
  FilterOptionsInput,
} from "@cubby/schemas/filter-options";
import type { ExpenseShortcode } from "@cubby/schemas/identifiers";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { tagFilterOption } from "~/entity/filter-option-presentation";
import { useLoadAllPages } from "~/entity/hooks/use-all-entity-records";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { entityFilterOptions } from "~/integrations/tanstack-query/generated/domains/entityFilterOptions.gen";

const NO_ITEMS: FilterOptionItem[] = [];

function useFilterOptionsList<T>(
  input: FilterOptionsInput,
  enabled: boolean,
  empty: T[],
  mapItems: (items: FilterOptionItem[]) => T[],
) {
  const query = useInfiniteQuery({
    ...cursorQueryOptions(entityFilterOptions.filterOptions, input),
    enabled,
  });
  useLoadAllPages(query, enabled);
  const items = useMemo(
    () =>
      query.data
        ? mapItems(query.data.pages.flatMap((page) => page.items))
        : empty,
    [query.data, empty, mapItems],
  );
  return {
    items,
    isLoading:
      enabled &&
      !query.isError &&
      (query.isPending || query.hasNextPage || query.isFetchingNextPage),
    error: query.error,
    onRetry: () => {
      void query.refetch();
    },
  };
}

const identityItems = (items: FilterOptionItem[]) => items;
const mapTagOptions = (items: FilterOptionItem[]) => items.map(tagFilterOption);

/**
 * The whole (small, personal-household) roster for a shortcode entity, with
 * optional per-row projections (`count`, `logo`, `kind`, `emoji`, `dates`) —
 * the one client integration point over `getFilterOptions` for a
 * chart that needs a complete identity map, unlike the search-as-you-type
 * combobox path (`useEntityListSource`). Replaces the former
 * `project.options`/`ledgerParty.options` procedures.
 */
export function useEntityOptions(
  entity: ShortcodeEntity,
  options: {
    include?: readonly FilterOptionProjection[];
    /** See `filterOptionsInput`'s `excludeExpenseId` (project `dates` only). */
    excludeExpenseId?: ExpenseShortcode;
    /** False skips the request — a value already known elsewhere. */
    enabled?: boolean;
  } = {},
) {
  const { include = [], excludeExpenseId, enabled = true } = options;
  return useFilterOptionsList(
    {
      source: "entity",
      entity,
      search: "",
      selectedIds: [],
      include: [...include],
      limit: 1000,
      excludeExpenseId,
    },
    enabled,
    NO_ITEMS,
    identityItems,
  );
}

const NO_TAG_OPTIONS: Array<{ value: string; label: string }> = [];

/**
 * The recipe/product tag universe as `{value,label}` options — feeds each
 * list's Tags filter (`optionsKey: "tags"`). Tags carry a usage count
 * alongside the label: with free-text tags the count is what exposes a
 * near-duplicate ("M18 (13)" next to a stray "m18 (1)") before it spreads.
 */
export function useTagOptions(
  entity: Extract<FilterOptionsInput, { source: "tags" }>["entity"],
  enabled = true,
) {
  const {
    items: options,
    isLoading,
    error,
    onRetry,
  } = useFilterOptionsList(
    {
      source: "tags",
      entity,
      search: "",
      selectedIds: [],
      limit: 1000,
    },
    enabled,
    NO_TAG_OPTIONS,
    mapTagOptions,
  );
  return { options, isLoading, error, onRetry };
}
