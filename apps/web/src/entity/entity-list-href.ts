import {
  clearedFiltersParam,
  encodeFilters,
  FILTERS_KEY,
  sortToParam,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { ListGroupBy } from "@cubby/schemas/pagination";
import type { QueryClient } from "@tanstack/react-query";

import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { getEntityFilters } from "~/entity/filter-manifest";
import { relatedFilterUrlKeys } from "~/entity/generated/entity-related-filter-keys.gen";
import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { entityMetadata } from "~/entity/metadata";
import type { ViewDefinition } from "~/entity/model/view-manifest";

type ListState = {
  filters: readonly ViewDefinition["filters"][number][];
  sort?: readonly { id: string; desc: boolean }[];
  view?: string;
  groupBy?: ListGroupBy[];
};

/**
 * The list route search that reproduces declared filter, sort, view, and
 * grouping state exactly: the same column-filter encoding the list writes
 * itself. An undeclared filter id throws rather than yielding a silently wider
 * list.
 */
export const entityListSearch = (
  queryClient: QueryClient,
  entity: BrowserRoutedEntity,
  state: ListState,
) => {
  const specs = getEntityFilters(queryClient, entity);
  const known = new Set(specs.map((spec) => spec.columnId));
  const unknown = state.filters.find(({ id }) => !known.has(id));
  if (unknown)
    throw new Error(`${entity} list has no filter ${unknown.id} to link`);
  const values = new Map(state.filters.map(({ id, value }) => [id, value]));
  const search: ListSearch = {};
  for (const [key, value] of Object.entries(
    encodeFilters(specs, (columnId) => values.get(columnId)),
  )) {
    if (value !== undefined) search[key] = value;
  }
  // With no filter to write, an empty search would reopen the list's default.
  const cleared = clearedFiltersParam(
    Object.keys(search),
    entityMetadata(queryClient, entity).summary.list.initialFilter,
  );
  if (cleared) search[FILTERS_KEY] = cleared;
  const sort = state.sort && sortToParam([...state.sort]);
  if (sort) search.sort = sort;
  if (state.view) search.view = state.view;
  if (state.groupBy !== undefined) search.groupBy = state.groupBy;
  return search;
};

/** `href` (not a typed `to`) because the entity is dynamic. */
export const entityListHref = (
  queryClient: QueryClient,
  entity: BrowserRoutedEntity,
  state: ListState,
  params: Record<string, string> = {},
): string => {
  const search = new URLSearchParams(params);
  for (const [key, value] of Object.entries(
    entityListSearch(queryClient, entity, state),
  )) {
    if (value !== undefined)
      search.set(
        key,
        typeof value === "string" ? value : JSON.stringify(value),
      );
  }
  return `${generatedBrowserRoutes[entity].routes.list}?${search}`;
};

/**
 * Direct list link for a related-view preview cell without requiring the target
 * entity's full `filterDescriptors` metadata slice in the browser bundle.
 */
export const relatedEntityListHref = (
  target: BrowserRoutedEntity,
  listFilter: string,
  sourceId: string,
): string => {
  const key = `${target}:${listFilter}`;
  const urlKey = Object.hasOwn(relatedFilterUrlKeys, key)
    ? (relatedFilterUrlKeys as Readonly<Record<string, string>>)[key]
    : undefined;
  if (!urlKey) {
    throw new Error(
      `${target} list has no related filter ${listFilter} to link`,
    );
  }
  return `${generatedBrowserRoutes[target].routes.list}?${new URLSearchParams({
    [urlKey]: sourceId,
  }).toString()}`;
};
