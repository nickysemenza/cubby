import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { compileEntityListInput } from "~/entity/entity-list";
import { useServerTree } from "~/entity/hooks/use-server-tree";
import { useEntityMetadata } from "~/entity/metadata";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";

import { buildCategoryHierarchy } from "./category-tree";

/** The server-nested category tree, joined with each category's own products. */
export function useCategoryHierarchy() {
  const queryClient = useQueryClient();
  useEntityMetadata("productCategory");
  const input = useMemo(
    () =>
      compileEntityListInput(
        queryClient,
        "productCategory",
        {},
        { defaultSort: { orderBy: "sortOrder", direction: "asc" } },
      ),
    [queryClient],
  );
  const categories = useServerTree("productCategory", input);
  const distribution = useQuery(product.categoryDistribution.queryOptions());
  const data = useMemo(() => {
    if (!categories.tree || !distribution.data) return null;
    const directCounts = new Map<string, number>();
    for (const { category, productCount } of distribution.data) {
      if (category) directCounts.set(category.id, productCount);
    }
    return buildCategoryHierarchy(categories.tree, directCounts);
  }, [categories.tree, distribution.data]);
  return {
    data,
    isLoading: categories.isLoading || distribution.isLoading,
    isError: Boolean(categories.error) || distribution.isError,
    error: categories.error ?? distribution.error,
    refetch: () => {
      categories.refetch();
      void distribution.refetch();
    },
  };
}
