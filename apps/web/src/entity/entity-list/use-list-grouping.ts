import type { Entity } from "@cubby/schemas/entity";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  inventoryCatalogCategory,
  inventoryCatalogGroupingFor,
} from "~/domains/inventory/catalog-grouping";
import { useEntityMetadata } from "~/entity/metadata";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";

import { listGroupingFor } from "./list-grouping";
import type { ListSearch } from "./list-slot-types";

export function useListGrouping(entity: Entity, search: ListSearch) {
  const queryClient = useQueryClient();
  const declared = useEntityMetadata(entity).listFields.grouping;
  const categoryId =
    entity === "inventory"
      ? inventoryCatalogCategory(search.category, search.placement)
      : undefined;
  const includeDescendants =
    search.includeSubProductCategories !== "false" &&
    search.includeSubProductCategories !== false;
  const [catalogQuery] = useQueries({
    queries: (categoryId ? [categoryId] : []).map((id) =>
      product.catalog.queryOptions({
        categoryId: id,
        groupingScope: includeDescendants ? "subtree" : "category",
      }),
    ),
  });
  const data = catalogQuery?.data;
  const catalog = useMemo(
    () =>
      data?.groupingTables && data.categoryId === categoryId
        ? inventoryCatalogGroupingFor(data.categoryName, data.groupingTables)
        : undefined,
    [categoryId, data],
  );
  const choices = useMemo(
    () => (catalog ? [...declared, ...catalog.choices] : declared),
    [catalog, declared],
  );
  return {
    choices,
    dimensions: listGroupingFor(queryClient, entity, search, catalog),
  };
}
