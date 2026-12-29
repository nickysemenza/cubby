import { searchableEntitySchema, type SearchHit } from "@cubby/schemas/search";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  keepPreviousData,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { z } from "zod";

import { entityDetailFor } from "~/entity/entity-detail";
import { getEntityFilters } from "~/entity/filter-manifest";
import { flattenUniquePageItems } from "~/entity/hooks/infinite-page-utils";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import type { ComboboxItem, PickerEntity } from "~/ui/forms/combobox-types";

/** Every lexical picker pages the same ranked search.find population. */
export function pickerLexicalQueryOptions(
  input: Parameters<typeof search.find.infiniteQueryOptions>[0],
  operation = search.find,
) {
  const limit = input.limit ?? pagination.pageSize;
  return {
    ...operation.infiniteQueryOptions(
      { ...input, limit, offset: 0 },
      {
        pageParamSchema: z.number().int().nonnegative(),
        initialPageParam: 0,
        page: (pageInput, offset) => ({ ...pageInput, offset }),
        getNextPageParam: () => undefined,
      },
    ),
    select: (data: InfiniteData<SearchHit[], number>) => ({
      ...data,
      items: flattenUniquePageItems(data.pages.map((items) => ({ items }))),
    }),
    getNextPageParam: (
      page: SearchHit[],
      _pages: SearchHit[][],
      offset: number,
    ) => (page.length === limit ? offset + limit : undefined),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  };
}

/** Shared query controls retain loaded candidates when a later page fails. */
export function pickerQueryState(query: {
  isLoading: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetching: boolean;
  isFetchNextPageError: boolean;
  error: Error | null;
  fetchNextPage: () => void;
  refetch: () => void;
}) {
  return {
    isLoading: query.isLoading,
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    error: query.error?.message ?? null,
    onLoadMore: () => {
      if (query.hasNextPage && !query.isFetching && !query.error)
        query.fetchNextPage();
    },
    onRetry: () => {
      if (query.isFetching) return;
      if (query.isFetchNextPageError) query.fetchNextPage();
      else query.refetch();
    },
  };
}

type PickerQueryState = ReturnType<typeof pickerQueryState>;

/**
 * Filter values supplied by a manifest reference's dependent-field scope.
 * `null` means the scope is declared but not ready yet; callers must not
 * widen that request into an unscoped candidate list.
 */
export type EntitySearchScope = Readonly<
  Record<string, string | readonly string[]>
>;

export const pagination = {
  pageIndex: 0,
  pageSize: 20,
};

/** The entities `useEntityListSource` drives end-to-end (list + typed +
 * exact-code + optional create): every pickable entity but the category
 * taxonomy, whose provider reads the whole tree. */
export type PickerSearchEntity = Exclude<PickerEntity, "productCategory">;

/**
 * Row source for the blank- or typed-query branch. Hook-shaped (its own
 * `useQuery` runs unconditionally every render) so per-entity variants can be
 * selected by plain object lookup — `config.useListSource(...)` — without ever
 * putting a hook call inside a branch.
 */
type EntitySearchRowSource<TRow> = (
  searchQuery: string,
  enabled: boolean,
  scope?: EntitySearchScope | null,
) => {
  data: TRow[] | undefined;
  isLoading: boolean;
} & PickerQueryState;

export interface UseEntitySearchConfig<TId extends string, TRow, TDetail> {
  /**
   * Detail-shaped placeholder id queried (disabled) while no exact code is
   * typed — keeps the exact-lookup `useQuery` call unconditional.
   */
  detailPlaceholder: string;
  /**
   * false collapses the blank/typed split into a single always-live source
   * (product: one `product.search` call for every query, typed or not).
   */
  splitBlankTyped: boolean;
  /** False for list-backed entities that are intentionally absent from global search. */
  supportsGlobalSearch?: boolean;
  /** Exact codes must also satisfy this list's built-in candidate filters. */
  exactViaList?: boolean;
  /** Hook-shaped row source for the blank-query (or, when `splitBlankTyped`
   * is false, every) branch. */
  useListSource: EntitySearchRowSource<TRow>;
  /** Maps a list/search row into a picker item. */
  build: (row: TRow) => ComboboxItem<TId>;
  /** Builds the whole blank-query roster at once instead of row by row (a
   * hierarchical entity arranges it as a tree). Defaults to mapping `build`. */
  buildBlank?: (rows: readonly TRow[]) => ComboboxItem<TId>[];
  /** Maps an exact-code detail read into a picker item (may differ in shape
   * from `build`'s list rows — location's ancestor chain, for instance). */
  buildDetail: (row: TDetail) => ComboboxItem<TId>;
  /** Maps a global-search hit into a picker item for the typed-query branch
   * (vendor's name-keyed picker overrides the id onto the hit's title). */
  buildSearchHit: (hit: SearchHit) => ComboboxItem<TId>;
  /**
   * Hook-shaped: resolves the value handed to the picker as `onCreateNew`.
   * Receives the raw dialog-opening function; returns `undefined` for
   * entities with no create-from-picker affordance.
   */
  useOnCreateNew: (
    openDialog: (name: string) => Promise<ComboboxItem<TId>>,
  ) => ((name: string) => Promise<ComboboxItem<TId>>) | undefined;
  /**
   * "dialog" renders `EntitySearchCreateDialog` (the generic
   * `EntityEditDialog` capture request) on create; "none" leaves creation
   * entirely to `useOnCreateNew` (vendor mints its own row on save, with no
   * dialog in the picker at all).
   */
  createNew: "dialog" | "none";
}

/**
 * Defer an entity-list options query until the picker is first opened (or the
 * user starts typing). Returns an `enabled` flag for the query plus the
 * `onOpenChange` handler to hand back through the render prop. Once activated it
 * stays on, so closing/reopening keeps the cached options.
 */
function useDeferredSearch(searchQuery: string) {
  const [activated, setActivated] = useState(false);
  const onOpenChange = useCallback((open: boolean) => {
    if (open) setActivated(true);
  }, []);
  return {
    enabled: activated || searchQuery.length > 0,
    onOpenChange,
  };
}

/**
 * Custom hook for entity search with dialog-based creation.
 * Extracts common state management for search hooks that need:
 * - Search query state
 * - Dialog open/close state
 * - Promise-based dialog resolution for combobox integration
 *
 * Generic over the branded entity id so created items keep their branding
 * end-to-end (picker → onSave).
 */
function useEntitySearchWithDialog<TId extends string = string>() {
  const [searchQuery, setSearchQuery] = useState("");
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [pendingName, setPendingName] = useState("");
  const pendingPromiseRef = useRef<{
    resolve: (item: ComboboxItem<TId>) => void;
    reject: (error: Error) => void;
  } | null>(null);

  const onSearchChange = useCallback((query: string) => {
    setSearchQuery(query);
  }, []);

  const openDialog = useCallback((name: string): Promise<ComboboxItem<TId>> => {
    setPendingName(name);
    setIsDialogOpen(true);
    return new Promise<ComboboxItem<TId>>((resolve, reject) => {
      pendingPromiseRef.current = { resolve, reject };
    });
  }, []);

  const closeDialog = useCallback(() => {
    setIsDialogOpen(false);
    pendingPromiseRef.current?.reject(new Error("Entity creation cancelled"));
    pendingPromiseRef.current = null;
  }, []);

  const handleDialogOpenChange = useCallback(
    (open: boolean) => {
      if (open) setIsDialogOpen(true);
      else closeDialog();
    },
    [closeDialog],
  );

  const resolveWithEntity = useCallback((item: ComboboxItem<TId>) => {
    setIsDialogOpen(false);
    if (pendingPromiseRef.current) {
      pendingPromiseRef.current.resolve(item);
      pendingPromiseRef.current = null;
    }
  }, []);

  return {
    searchQuery,
    onSearchChange,
    isDialogOpen,
    setIsDialogOpen: handleDialogOpenChange,
    pendingName,
    openDialog,
    closeDialog,
    resolveWithEntity,
  };
}

/**
 * The filter field a blank-query list request keys a typed name on: the
 * manifest-declared `name` column's filter (`nameFilter`, `search`, …), or
 * none for an entity without one (its candidates come from scope alone).
 */
export function resolveBlankFilterKey(
  queryClient: QueryClient,
  entity: Exclude<PickerSearchEntity, "vendor">,
): string | null {
  return (
    getEntityFilters(queryClient, entity).find(
      (spec) => spec.columnId === "name",
    )?.field ?? null
  );
}

const resolveSearchPath = (
  searchQuery: string,
  entity: PickerSearchEntity,
  config: Pick<
    UseEntitySearchConfig<string, unknown, unknown>,
    "splitBlankTyped" | "supportsGlobalSearch"
  >,
  scope?: EntitySearchScope | null,
) => {
  const parsedCode = parseShortcode(searchQuery);
  const exactCode = parsedCode?.type === entity ? parsedCode.shortcode : null;
  const searchingByCode = Boolean(parsedCode);
  const useBlankPath =
    scope !== undefined ||
    config.supportsGlobalSearch === false ||
    !config.splitBlankTyped ||
    searchQuery.trim() === "";
  const globalSearchEntity =
    config.supportsGlobalSearch === false
      ? "product"
      : searchableEntitySchema.parse(entity);
  return {
    exactCode,
    searchingByCode,
    useBlankPath,
    globalSearchEntity,
  };
};

/**
 * Renumbers each grouped item's `presentation.group.order` to its group's
 * first-appearance index in `items` — every builder that stamps a group
 * (e.g. `buildLocationComboboxItem`) has no visibility into its siblings, so
 * it can only ever assign one constant. The blank-query roster is typically
 * sorted by the row's OWN name, not clustered by root, so without this a
 * root's rows interleave with other roots' and the group header (rendered
 * on every `group.id` transition, `Picker`) would repeat. Leaves
 * ungrouped items untouched and preserves each group's internal order.
 */
function stabilizeGroupOrder<TId extends string>(
  items: readonly ComboboxItem<TId>[],
): ComboboxItem<TId>[] {
  const orderByGroupId = new Map<string, number>();
  return items.map((item) => {
    const group = item.presentation?.group;
    if (!group) return item;
    let order = orderByGroupId.get(group.id);
    if (order === undefined) {
      order = orderByGroupId.size;
      orderByGroupId.set(group.id, order);
    }
    return order === group.order
      ? item
      : {
          ...item,
          presentation: { ...item.presentation, group: { ...group, order } },
        };
  });
}

const buildSearchItems = <
  E extends PickerSearchEntity,
  TId extends string,
  TRow,
  TDetail,
>(
  searchingByCode: boolean,
  scopeReady: boolean,
  exactItem: EntityDetailByEntity[E] | null | undefined,
  scopedExactCode: string | null,
  useBlankPath: boolean,
  rows: readonly TRow[] | undefined,
  searchHits: readonly SearchHit[] | undefined,
  config: UseEntitySearchConfig<TId, TRow, TDetail>,
): ComboboxItem<TId>[] => {
  if (!scopeReady) return [];
  if (searchingByCode) {
    if (scopedExactCode) {
      return (rows ?? [])
        .map(config.build)
        .filter(({ id }) => id === scopedExactCode);
    }
    if (!exactItem) return [];
    // SAFETY: the detail query and config are selected by the same entity key;
    // TDetail is the smaller picker-facing structural shape that config needs.
    return [config.buildDetail(exactItem as TDetail)];
  }
  if (useBlankPath)
    return stabilizeGroupOrder(
      config.buildBlank
        ? config.buildBlank(rows ?? [])
        : (rows ?? []).map(config.build),
    );
  return (searchHits ?? []).map(config.buildSearchHit);
};

const searchLoading = (
  exactCode: string | null,
  useBlankPath: boolean,
  states: { exact: boolean; rows: boolean; search: boolean },
): boolean => {
  if (exactCode) return states.exact;
  return useBlankPath ? states.rows : states.search;
};

/**
 * Shared orchestration behind every entity combobox: search-query + optional
 * dialog state, the exact-shortcode detail lookup, and the blank/typed row
 * queries — resolved via `config`'s hook-shaped `useListSource`/
 * `useOnCreateNew` so a single object-property call site stays unconditional
 * regardless of which entity is active (see each field's doc for why).
 */
export function useEntitySearchRows<
  E extends PickerSearchEntity,
  TId extends string,
  TRow,
  TDetail,
>(
  entity: E,
  config: UseEntitySearchConfig<TId, TRow, TDetail>,
  scope?: EntitySearchScope | null,
) {
  const {
    searchQuery,
    onSearchChange,
    isDialogOpen,
    setIsDialogOpen,
    pendingName,
    openDialog,
    resolveWithEntity,
  } = useEntitySearchWithDialog<TId>();
  const { enabled, onOpenChange } = useDeferredSearch(searchQuery);

  // `undefined` means this picker has no dependent scope. `null` means it
  // does, but one of its source fields is currently empty. Treating the latter
  // as disabled is important: a missing location/date must never turn a
  // contextual planting picker into an all-plantings query.
  const scopeReady = scope !== null;

  const { exactCode, searchingByCode, useBlankPath, globalSearchEntity } =
    useMemo(
      () => resolveSearchPath(searchQuery, entity, config, scope),
      [searchQuery, entity, config, scope],
    );

  const scopedExactCode =
    scopeReady && (scope !== undefined || config.exactViaList)
      ? exactCode
      : null;

  const rowSource = config.useListSource(
    scopedExactCode ? "" : searchQuery,
    enabled &&
      scopeReady &&
      (scopedExactCode !== null || (!searchingByCode && useBlankPath)),
    scopedExactCode ? { ...scope, ids: [scopedExactCode] } : scope,
  );
  const searchSource = useInfiniteQuery({
    ...pickerLexicalQueryOptions({
      query: searchQuery || entity,
      entityKinds: [globalSearchEntity],
      limit: pagination.pageSize,
    }),
    enabled:
      enabled &&
      scopeReady &&
      !searchingByCode &&
      config.splitBlankTyped &&
      !useBlankPath,
  });
  const rows = rowSource.data;
  const searchHits = useMemo(
    () => searchSource.data?.items,
    [searchSource.data],
  );
  const detailCode = scopedExactCode ? null : exactCode;
  const exactSource = useQuery(
    entityDetailFor(entity).queryOptions(
      detailCode ?? config.detailPlaceholder,
      { enabled: detailCode != null && scopeReady },
    ),
  );

  const exactItem = detailCode ? exactSource.data : undefined;
  const onCreateNew = config.useOnCreateNew(openDialog);

  const items = useMemo(
    () =>
      flattenUniquePageItems([
        {
          items: buildSearchItems(
            searchingByCode,
            scopeReady,
            exactItem,
            scopedExactCode,
            useBlankPath,
            rows,
            searchHits,
            config,
          ),
        },
      ]),
    [
      searchingByCode,
      scopeReady,
      exactItem,
      scopedExactCode,
      useBlankPath,
      rows,
      searchHits,
      config,
    ],
  );
  const isLoading =
    scopeReady &&
    searchLoading(exactCode, useBlankPath, {
      exact: scopedExactCode ? rowSource.isLoading : exactSource.isLoading,
      rows: rowSource.isLoading,
      search: searchSource.isLoading,
    });

  const controls = !scopeReady
    ? {
        hasNextPage: false,
        isFetchingNextPage: false,
        onLoadMore: undefined,
        error: null,
        onRetry: undefined,
      }
    : searchingByCode
      ? {
          hasNextPage: false,
          isFetchingNextPage: false,
          onLoadMore: undefined,
          error: scopedExactCode
            ? rowSource.error
            : detailCode
              ? (exactSource.error?.message ?? null)
              : null,
          onRetry: scopedExactCode
            ? rowSource.onRetry
            : detailCode
              ? () => {
                  void exactSource.refetch();
                }
              : undefined,
        }
      : useBlankPath
        ? rowSource
        : pickerQueryState(searchSource);

  return {
    items,
    isLoading,
    hasNextPage: controls.hasNextPage,
    isFetchingNextPage: controls.isFetchingNextPage,
    onLoadMore: controls.onLoadMore,
    error: controls.error,
    onRetry: controls.onRetry,
    onSearchChange,
    onOpenChange,
    onCreateNew,
    isDialogOpen,
    setIsDialogOpen,
    pendingName,
    resolveWithEntity,
  };
}
