import { buildFiltersFromManifest } from "@cubby/schemas/entity-definitions/list-filters";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useMemo } from "react";

import type { ListFacet } from "~/contracts/entity-list.contract";
import { getEntityFilters } from "~/entity/filter-manifest";
import type { ListEntity } from "~/entity/model/list-contracts";
import { viewsForEntity } from "~/entity/model/view-manifest";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import type { FilterBarField } from "~/ui/data-ink/table/filter-bar-core";

/**
 * The page list's server query, published by `GenericEntityList` to its
 * workbench: the filters the list request sends (facets count under them),
 * the filtered total, the row above the records the active-filter chips render
 * into, the footer slot suggestion status renders into, and what the list adds
 * to the toolbar's Display and Actions menus.
 */
export interface ListQueryState {
  entity: ListEntity;
  filters: object;
  matching: number | undefined;
  chipsTarget: HTMLElement | null;
  statusTarget?: HTMLElement | null;
  /** The list prints its own totals in the footer. */
  declaresTotals?: boolean;
  /** Layout controls for the Display popover. */
  displaySections?: ReactNode;
  /** Top-level Group by menu rendered directly in the page table toolbar. */
  groupControl?: ReactNode;
  /** List-level commands for the `Actions` menu (Find suggestions). */
  actionsMenuItems?: ReactNode;
}

const ListQueryContext = createContext<ListQueryState | null>(null);

export function ListQueryProvider({
  value,
  children,
}: {
  value: ListQueryState;
  children: ReactNode;
}) {
  return <ListQueryContext value={value}>{children}</ListQueryContext>;
}

/** The page list's query, when `entity` is the page's own list. */
export function useListQuery(entity: string | undefined) {
  const query = useContext(ListQueryContext);
  return query && query.entity === entity ? query : null;
}

const bareCode = (value: string) => parseShortcode(value)?.shortcode ?? value;

/**
 * Facets for the open editor and the active filters only, under the list's
 * other filters. Counts are advisory: a failed or pending read shows none.
 */
export function useFilterFacets(
  query: ListQueryState | null,
  facetIds: readonly string[],
): ReadonlyMap<string, ListFacet> {
  const ids = [...new Set(facetIds)].slice(0, 12).sort();
  const result = useQuery({
    ...entityList.facetCounts.queryOptions({
      entity: query?.entity ?? "product",
      filters: { ...query?.filters },
      facetIds: ids.length > 0 ? ids : ["-"],
    }),
    enabled: query !== null && ids.length > 0,
    placeholderData: (previous) =>
      previous && previous.entity === query?.entity ? previous : undefined,
  });
  return useMemo(
    () =>
      new Map(
        result.isError
          ? []
          : (result.data?.facets ?? []).map((facet) => [facet.id, facet]),
      ),
    [result.data, result.isError],
  );
}

/** Overlays loaded facets: option counts as hints, a range's min/max as bounds. */
export function withFacets(
  fields: FilterBarField[],
  facets: ReadonlyMap<string, ListFacet>,
): FilterBarField[] {
  if (facets.size === 0) return fields;
  return fields.map((field) => {
    const facet = facets.get(field.key);
    if (!facet) return field;
    if (facet.kind === "range")
      return (facet.unresolvedCount ?? 0) > 0
        ? field
        : { ...field, bounds: { min: facet.min, max: facet.max } };
    const counts = new Map(
      facet.options.map((option) => [bareCode(option.value), option.count]),
    );
    return {
      ...field,
      options: field.options?.map((option) =>
        // A meta option (No value, Any value) is a predicate, not a value the
        // facet counts; a 0 there would be wrong, so it carries no hint.
        option.hint !== undefined || option.meta
          ? option
          : {
              ...option,
              hint: `${counts.get(bareCode(option.value)) ?? 0}${(facet.unresolvedCount ?? 0) > 0 ? " known" : ""}`,
            },
      ),
    };
  });
}

/** Each declared saved view's count and the unfiltered total ("All"). */
export function useViewCounts(
  entity: ListEntity | undefined,
  enabled: boolean,
) {
  const queryClient = useQueryClient();
  const views = useMemo(() => {
    if (!entity) return [];
    const specs = getEntityFilters(queryClient, entity);
    return viewsForEntity(queryClient, entity).map((view) => {
      const values = new Map(view.filters.map(({ id, value }) => [id, value]));
      return {
        id: view.id,
        filters: buildFiltersFromManifest(specs, (id) => values.get(id)),
      };
    });
  }, [entity, queryClient]);
  const result = useQuery({
    ...entityList.viewCounts.queryOptions({
      entity: entity ?? "product",
      views,
    }),
    enabled: enabled && entity !== undefined,
  });
  return useMemo(
    () => ({
      total: result.isError ? undefined : result.data?.total,
      unresolvedCounts: new Map(
        result.isError
          ? []
          : (result.data?.views ?? []).map((view) => [
              view.id,
              view.unresolvedCount ?? 0,
            ]),
      ),
      counts: new Map(
        result.isError
          ? []
          : (result.data?.views ?? []).map((view) => [view.id, view.count]),
      ),
    }),
    [result.data, result.isError],
  );
}
