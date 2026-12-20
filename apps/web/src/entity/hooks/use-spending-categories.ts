import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { entityListFor, type EntityListParams } from "~/entity/entity-list";
import { flattenUniquePageItems } from "~/entity/hooks/infinite-page-utils";
import { useLoadAllPages } from "~/entity/hooks/use-all-entity-records";
import { useHydratedLoading } from "~/lib/hooks/use-hydrated";

// Full lightweight vocabulary so SpendingCategory pickers keep hierarchy and
// `groupOnly` flags for both blank tree views and typed searches.
const input = {
  filters: {},
  pagination: { pageIndex: 0, pageSize: 500 },
  sort: [{ orderBy: "name", direction: "asc" }],
  fields: ["name", "aliases", "parentId", "emoji", "groupOnly"],
} satisfies EntityListParams<"spendingCategory">;

type SpendingCategoryOut = DetailRecordOf<"spendingCategory">;
/** A vocabulary row: exactly the requested label, hierarchy and mark fields. */
export type SpendingCategoryVocabularyRow = Pick<
  SpendingCategoryOut,
  "id" | "name" | "parentId" | "aliases" | "groupOnly"
> & {
  fields: Pick<SpendingCategoryOut["fields"], "emoji">;
};

/** A complete shared vocabulary: later pages must remain selectable, including
 * broad parents that a relevance-ranked first page might omit. */
export function useSpendingCategories(enabled = true) {
  const query = useInfiniteQuery({
    ...entityListFor("spendingCategory").browserInfiniteQueryOptions(input),
    enabled,
  });
  useLoadAllPages(query, enabled);
  const categories = useMemo(
    () =>
      // SAFETY: the operation parsed each page with Spending Category's
      // selected schema for exactly `input.fields`; the selected result type
      // is the union over every list entity, so name this entity's row once.
      flattenUniquePageItems(
        query.data?.pages as unknown as
          | ReadonlyArray<{ items: readonly SpendingCategoryVocabularyRow[] }>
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
