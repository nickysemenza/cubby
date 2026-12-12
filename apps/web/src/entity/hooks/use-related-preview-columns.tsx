import { type BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type {
  RelatedPreviewGroup,
  RelatedViewDefinition,
  RelatedViewKey,
} from "@cubby/schemas/related-view";
import {
  type UseQueryResult,
  useQueries,
  useQueryClient,
} from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useState } from "react";

import { getSortableFields, isBrowserRoutedEntity } from "~/entity/entities";
import { relatedEntityListHref } from "~/entity/entity-list-href";
import { manifestFilterConfig } from "~/entity/filter-manifest";
import { entityMetadata, listFieldPresentation } from "~/entity/metadata";
import {
  createRelatedPreviewStore,
  RelatedPreviewCell,
  type RelatedPreviewSnapshot,
  type RelatedPreviewStore,
} from "~/entity/table/related-preview-cell";
import { relatedData } from "~/integrations/tanstack-query/generated/domains/relatedData.gen";
import type {
  CubbyColumnDef as ColumnDef,
  CubbyColumnHelper as ColumnHelper,
} from "~/ui/data-ink/table/table-features";
import type {
  FilterConfig,
  CubbyColumnMeta,
} from "~/ui/data-ink/table/table-meta";
import type { RuntimeFilterOptions } from "~/ui/forms/filter-option-types";

interface RelatedPreviewColumnMeta {
  headerEntity: NonNullable<CubbyColumnMeta["headerEntity"]>;
  presentation?: CubbyColumnMeta["presentation"];
  columnGroup?: string;
  filterConfig?: FilterConfig;
}

export interface RelatedPreviewOperations {
  previews: typeof relatedData.previews;
}

// Infinite lists retain earlier pages. Keep each preview read to one page of IDs.
const RELATED_PREVIEW_SOURCE_ID_LIMIT = 50;

const productionRelatedPreviewOperations: RelatedPreviewOperations = {
  previews: relatedData.previews,
};

export function useRelatedPreviewColumnDefs<TData extends { id: string }>({
  entity,
  relatedViews,
  columnHelper,
  filterOptions,
  supportsServerSorting,
  previewStore,
}: {
  entity: BrowserRoutedEntity;
  relatedViews: readonly RelatedViewDefinition[];
  columnHelper: ColumnHelper<TData>;
  filterOptions?: RuntimeFilterOptions;
  supportsServerSorting: boolean;
  previewStore: RelatedPreviewStore;
}): ColumnDef<TData>[] {
  const queryClient = useQueryClient();
  return useMemo(
    () =>
      relatedViews.map((view) => {
        const columnId = `related:${view.key}`;
        const filterConfig = supportsServerSorting
          ? manifestFilterConfig(queryClient, entity, columnId, filterOptions)
          : undefined;
        const meta: RelatedPreviewColumnMeta = {
          headerEntity: view.target,
          presentation: listFieldPresentation(queryClient, entity, columnId),
          columnGroup: view.columnGroup,
        };
        if (filterConfig) meta.filterConfig = filterConfig;
        return columnHelper.display({
          id: columnId,
          header: view.label,
          size: 160,
          enableSorting:
            supportsServerSorting &&
            getSortableFields(queryClient, entity).includes(columnId),
          meta,
          cell: (info) => {
            const sourceId = info.row.original.id;
            return (
              <RelatedPreviewCell
                source={entity}
                listHref={
                  view.listFilter && isBrowserRoutedEntity(view.target)
                    ? relatedEntityListHref(
                        view.target,
                        view.listFilter,
                        sourceId,
                      )
                    : undefined
                }
                relationship={
                  view.relationship &&
                  entityMetadata(
                    queryClient,
                    entity,
                  ).descriptor.relationships.find(
                    (relationship) => relationship.key === view.relationship,
                  )?.cardinality === "many"
                    ? view.relationship
                    : undefined
                }
                store={previewStore}
                previewKey={`${sourceId}:${view.key}`}
              />
            );
          },
        });
      }),
    [
      columnHelper,
      entity,
      filterOptions,
      previewStore,
      relatedViews,
      supportsServerSorting,
      queryClient,
    ],
  );
}

export function useRelatedPreviewStore({
  entity,
  sourceIdPages,
  visibleRelationKeys,
  operations = productionRelatedPreviewOperations,
}: {
  entity: BrowserRoutedEntity;
  sourceIdPages: readonly string[][];
  visibleRelationKeys: RelatedViewKey[];
  operations?: RelatedPreviewOperations;
}): RelatedPreviewStore {
  const relatedQueryInputs = useMemo(() => {
    if (visibleRelationKeys.length === 0) {
      return { queries: [], sourceIdChunks: [] };
    }

    const queries: ReturnType<typeof operations.previews.queryOptions>[] = [];
    const sourceIdChunks: string[][] = [];
    const seenSourceIds = new Set<string>();
    // Appending a roster page keeps earlier preview query keys intact.
    for (const sourceIds of sourceIdPages) {
      const uniquePageIds = sourceIds.filter((id) => {
        if (seenSourceIds.has(id)) return false;
        seenSourceIds.add(id);
        return true;
      });
      for (
        let start = 0;
        start < uniquePageIds.length;
        start += RELATED_PREVIEW_SOURCE_ID_LIMIT
      ) {
        const chunkIds = uniquePageIds.slice(
          start,
          start + RELATED_PREVIEW_SOURCE_ID_LIMIT,
        );
        sourceIdChunks.push(chunkIds);
        queries.push(
          operations.previews.queryOptions({
            source: entity,
            sourceIds: chunkIds,
            relationKeys: visibleRelationKeys,
          }),
        );
      }
    }
    return { queries, sourceIdChunks };
  }, [entity, operations, sourceIdPages, visibleRelationKeys]);
  const combineRelatedQueries = useMemo(
    () =>
      (results: readonly UseQueryResult<RelatedPreviewGroup[], Error>[]) => {
        const byCell = new Map<string, RelatedPreviewSnapshot>();
        results.forEach((result, index) => {
          const status = result.isLoading ? "loading" : result.error;
          if (status) {
            const chunkIds = relatedQueryInputs.sourceIdChunks[index] ?? [];
            for (const sourceId of chunkIds) {
              for (const key of visibleRelationKeys)
                byCell.set(`${sourceId}:${key}`, status);
            }
          } else {
            for (const group of result.data ?? []) {
              byCell.set(`${group.sourceId}:${group.relationKey}`, group);
            }
          }
        });
        return byCell;
      },
    [relatedQueryInputs.sourceIdChunks, visibleRelationKeys],
  );
  const snapshots = useQueries({
    queries: relatedQueryInputs.queries,
    combine: combineRelatedQueries,
  });
  const [store] = useState(() => createRelatedPreviewStore(snapshots));
  useLayoutEffect(() => {
    store.publish(snapshots);
  }, [store, snapshots]);
  return store;
}
