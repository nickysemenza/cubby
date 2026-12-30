import {
  buildFiltersFromManifest,
  filterGetterFromSearch,
  paramToSort,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { ListGroupBy, ListNesting } from "@cubby/schemas/pagination";
import type { QueryClient } from "@tanstack/react-query";

import { defaultPagination } from "~/ui/data-ink/table/table-utils";

import { entityListFor, type EntityListParams } from "./entity-list-query";
import { listGroupBy } from "./entity-list/list-grouping";
import type { ListSearch } from "./entity-list/list-slot-types";
import { getEntityFilterCores } from "./filter-specs-core";
import { entityMetadata } from "./metadata";
import {
  type EntityListParseInput,
  entityListParamsFromParsed,
  type ListEntity,
  parseEntityListInput,
} from "./model/list-contracts";

export { entityListFor, type EntityListParams };

interface CompileEntityListOptions {
  includeCount?: boolean;
  includeTotals?: boolean;
  pageSize?: number;
  defaultSort?: { orderBy: string; direction: "asc" | "desc" };
  groupBy?: ListGroupBy[];
  /** A nested table's root scope (`listNested`). */
  nesting?: ListNesting;
  /** Opt-in server-side folding of Product groups (web Products list only). */
  foldGroups?: boolean;
  fields?: string[];
}

/**
 * Compile validated route search into the exact first-page input consumed by
 * both the route loader and the infinite table. Keeping this pure means SSR,
 * hydration, preloads, and Back/Forward all share a canonical cache key.
 */
export function compileEntityListInput<E extends ListEntity>(
  queryClient: QueryClient,
  entity: E,
  validatedSearch: ListSearch,
  options: CompileEntityListOptions = {},
): EntityListParams<E> {
  const metadata = entityMetadata(queryClient, entity);
  const filters = getEntityFilterCores(queryClient, entity);
  const parsedSort = paramToSort(validatedSearch.sort)?.map((term) => ({
    orderBy: term.id,
    direction: term.desc ? ("desc" as const) : ("asc" as const),
  }));
  // The search box is not a declared filter. Without it the loader read the
  // whole unfiltered list beside every search the table made.
  const searchKey = metadata.summary.primarySearch?.key;
  const search = searchKey ? validatedSearch[searchKey] : undefined;
  const searching = Boolean(search);
  const input: EntityListParseInput = {
    entity,
    filters: {
      ...buildFiltersFromManifest(
        filters,
        filterGetterFromSearch(filters, validatedSearch),
      ),
      ...(searchKey &&
      searching &&
      !filters.some(({ columnId }) => columnId === searchKey)
        ? { [searchKey]: search }
        : {}),
    },
    pagination: {
      pageIndex: 0,
      pageSize: options.pageSize ?? defaultPagination.pageSize,
    },
    includeCount: options.includeCount ?? false,
    ...(options.includeTotals !== undefined
      ? { includeTotals: options.includeTotals }
      : {}),
    fields: options.fields,
  };
  // Omitted rather than an empty array: server list search recognizes the
  // absence of a user sort and opens in lexical relevance order. A URL sort
  // remains authoritative, including the entity's ordinary default when a
  // person selected it deliberately.
  if (parsedSort) input.sort = parsedSort;
  else if (!searching) {
    input.sort = [
      options.defaultSort ?? {
        orderBy: metadata.sort.default,
        direction: metadata.sort.direction,
      },
    ];
  }
  const dimensions = options.groupBy ?? listGroupBy(validatedSearch);
  if (dimensions?.length) input.groupBy = dimensions;
  if (options.nesting) input.nesting = options.nesting;
  // Folding turns off whenever the list is grouped by a dimension.
  if (options.foldGroups && !dimensions?.length) input.foldGroups = true;
  return entityListParamsFromParsed(
    entity,
    parseEntityListInput(entity, input),
  );
}
