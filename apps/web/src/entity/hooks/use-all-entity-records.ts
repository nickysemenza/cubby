import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import {
  compileEntityListInput,
  type EntityListParams,
  entityListFor,
} from "~/entity/entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import type {
  EntityListResultByEntity,
  ListEntity,
} from "~/entity/model/list-contracts";
import { useHydratedLoading } from "~/lib/hooks/use-hydrated";

import { flattenUniquePageItems } from "./infinite-page-utils";

/** One list row of entity E. */
export type EntityListRecord<E extends ListEntity> =
  EntityListResultByEntity[E]["items"][number];

/** Keeps fetching until an infinite query has loaded every page. */
export function useLoadAllPages(
  query: {
    data: { pages: readonly unknown[] } | undefined;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isError: boolean;
    fetchNextPage: (options: { cancelRefetch: false }) => void;
  },
  enabled = true,
) {
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  // Cached pages can settle between renders without changing the fetching flags.
  const pageCount = query.data?.pages.length ?? 0;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetchingNextPage && !isError) {
      fetchNextPage({ cancelRefetch: false });
    }
  }, [
    enabled,
    hasNextPage,
    isFetchingNextPage,
    isError,
    fetchNextPage,
    pageCount,
  ]);
}

/**
 * Every row of an entity's list, for the surfaces that need the complete set
 * (schedules, vocabularies, pickers): the client twin of the server's
 * `listAll`. Pages are drained in order, so `isLoading` stays true until the
 * last one lands. `input` defaults to an unfiltered 500-row page size.
 */
export function useAllEntityRecords<E extends ListEntity>(
  entity: E,
  input?: EntityListParams<E>,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const query = useInfiniteQuery({
    ...entityListFor(entity).infiniteQueryOptions(
      input ??
        compileEntityListInput(queryClient, entity, {}, { pageSize: 500 }),
    ),
    enabled,
  });
  useLoadAllPages(query, enabled);
  const records = useMemo(
    () =>
      flattenUniquePageItems<EntityListRecord<E>>(
        // SAFETY: entityListFor(entity) parses every page with entity E's list
        // output schema; TS cannot resolve the indexed type through generic E.
        query.data?.pages as
          | readonly { items: readonly EntityListRecord<E>[] }[]
          | undefined,
      ),
    [query.data],
  );
  return {
    records,
    totalCount: query.data?.pages[0]?.meta.totalCount,
    isLoading: useHydratedLoading(
      enabled &&
        !query.isError &&
        (query.isPending || query.hasNextPage || query.isFetchingNextPage),
    ),
    error: query.error,
    refetch: query.refetch,
  };
}

export type AllEntityRecords<E extends ListEntity> = ReturnType<
  typeof useAllEntityRecords<E>
>;

/**
 * Loads every page of a lightweight selected-field vocabulary over the browser
 * list endpoint, preserving entity-specific row projections and completion state.
 */
export function useCompleteVocabulary<
  E extends ListEntity,
  TRow extends { id: string },
>(entity: E, input: EntityListParams<E>, enabled = true) {
  const query = useInfiniteQuery({
    ...entityListFor(entity).browserInfiniteQueryOptions(input),
    enabled,
  });
  useLoadAllPages(query, enabled);
  const categories = useMemo(
    () =>
      // SAFETY: the operation parsed each page with entity E's selected schema
      // for `input.fields`; the union result type is narrowed to TRow once here.
      flattenUniquePageItems(
        query.data?.pages as unknown as
          | ReadonlyArray<{ items: readonly TRow[] }>
          | undefined,
      ),
    [query.data],
  );
  return {
    categories,
    isLoading: useHydratedLoading(
      !query.isError &&
        (query.isPending || query.hasNextPage || query.isFetchingNextPage),
    ),
    error: query.error,
    onRetry: () => {
      if (query.isFetching) return;
      if (query.isFetchNextPageError) void query.fetchNextPage();
      else void query.refetch();
    },
    isComplete:
      !query.isPending &&
      !query.hasNextPage &&
      !query.isFetchingNextPage &&
      !query.isError,
  };
}
