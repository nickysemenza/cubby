import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { useQueryClient } from "@tanstack/react-query";
import type { ColumnVisibilityState } from "@tanstack/react-table";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { UnitMappingsCellValue } from "~/domains/units/ui/unit-mappings-column";
import { DEFAULT_LIST_COLUMN_VISIBILITY } from "~/entity/entity-list/list-read-demand";
import { getEntityFilters } from "~/entity/filter-manifest";
import { useEntityMetadata } from "~/entity/metadata";
import type { ListPresentation } from "~/entity/model/read-presentation";
import {
  defaultSortDirectionFor,
  defaultSortFor,
} from "~/entity/sortable-fields";
import type { RowLinkResolver } from "~/entity/table/column-helpers";
import {
  overlayTableStateOptions,
  type TableStateOptions,
  useTableState,
} from "~/entity/table/use-table-state";
import type { BulkActionsConfig } from "~/ui/data-ink/table/bulk-actions.types";
import { useRevealTableColumnsOnce } from "~/ui/data-ink/table/column-layout";
import {
  createCubbyColumnCollection,
  type CubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import type { RuntimeFilterOptions } from "~/ui/forms/filter-option-types";

import type { EntityActionSubject } from "../actions/entity-actions";
import type { DeletableConfig } from "./use-deletable-config";
import type { BaseListRow } from "./use-entity-list";
import { useListBulkActions } from "./use-list-bulk-actions";
import { useOptimisticDelete } from "./use-optimistic-delete";
import {
  useRelatedPreviewColumnDefs,
  useRelatedPreviewStore,
} from "./use-related-preview-columns";
import { type FilterInput, useStandardColumns } from "./use-standard-columns";

const NO_FILTERS: FilterInput[] = [];
type ListTreeNode = {
  id: string;
  subRows?: readonly ListTreeNode[];
};

/** The list query and the workbench share this input state. */
export function useEntityListTableState({
  entity,
  tableStateOptions,
}: {
  entity: BrowserRoutedEntity;
  tableStateOptions?: Partial<TableStateOptions>;
}) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const merged = useMemo(() => {
    const options = overlayTableStateOptions(
      {
        initialSort: defaultSortFor(queryClient, entity),
        initialSortDesc: defaultSortDirectionFor(queryClient, entity) !== "asc",
        urlSync: true,
        filterSpecs: getEntityFilters(queryClient, entity),
        primarySearch: metadata.summary.primarySearch,
      },
      tableStateOptions,
    );
    return options.urlSync
      ? { initialFilter: metadata.summary.list.initialFilter, ...options }
      : options;
  }, [entity, metadata, queryClient, tableStateOptions]);
  return { tableState: useTableState(merged), urlSync: merged.urlSync };
}

export function useEntityListActions<TData extends BaseListRow>({
  entity,
  deletable,
  bulkActions,
  onInspectRow,
  includeCatalogActions,
  selectable,
  selectionScope,
  listActions,
}: {
  entity: BrowserRoutedEntity;
  deletable?: DeletableConfig;
  bulkActions?: BulkActionsConfig<TData>;
  onInspectRow?: (row: { id?: string; original: TData }) => void;
  includeCatalogActions?: boolean;
  /** See `useListBulkActions`: no checkbox column or bulk bar, row menu kept. */
  selectable?: boolean;
  selectionScope: object;
  listActions?: readonly string[];
}) {
  const { combinedExtraActions, deleteActionDefinition, deleteDialog } =
    useOptimisticDelete<TData>({
      deletable,
    });
  const additionalActions = useMemo(
    () => (deleteActionDefinition ? [deleteActionDefinition] : []),
    [deleteActionDefinition],
  );
  const listBulkActions = useListBulkActions({
    entity,
    bulkActions,
    additionalActions,
    onInspectRow,
    includeCatalogActions,
    selectable,
    listActions,
  });
  const selectionScopeKey = useMemo(
    () => JSON.stringify(selectionScope),
    [selectionScope],
  );
  const previousSelectionScopeKeyRef = useRef(selectionScopeKey);
  useEffect(() => {
    if (previousSelectionScopeKeyRef.current === selectionScopeKey) return;
    previousSelectionScopeKeyRef.current = selectionScopeKey;
    listBulkActions.state.clearSelection();
    // oxlint-disable-next-line react/exhaustive-deps -- The fresh wrapper is intentionally excluded; stable semantic members and scalar keys govern this hook.
  }, [selectionScopeKey, listBulkActions.state.clearSelection]);
  return {
    listBulkActions,
    // The catalog owns this entity's Delete. Keep the legacy column fallback
    // only when an unnegotiated list was configured to delete another entity.
    combinedExtraActions:
      listActions === undefined && deletable?.entity !== entity
        ? combinedExtraActions
        : undefined,
    deleteDialog,
  };
}

export function useEntityListColumnVisibility({
  entity,
  initialColumnVisibility,
  transientColumnVisibility,
  revealColumns,
}: {
  entity: BrowserRoutedEntity;
  initialColumnVisibility?: Record<string, boolean>;
  transientColumnVisibility?: Record<string, boolean>;
  revealColumns?: { key: string; visibility: Record<string, boolean> };
}) {
  const relatedViews = useEntityMetadata(entity).relatedViews;
  const relatedInitialVisibility = useMemo(
    () =>
      Object.fromEntries(
        relatedViews.map((view) => [
          `related:${view.key}`,
          view.defaultVisible,
        ]),
      ),
    [relatedViews],
  );
  const mergedInitialColumnVisibility = useMemo<ColumnVisibilityState>(
    () => ({
      ...DEFAULT_LIST_COLUMN_VISIBILITY,
      ...relatedInitialVisibility,
      ...transientColumnVisibility,
      ...initialColumnVisibility,
    }),
    [
      initialColumnVisibility,
      relatedInitialVisibility,
      transientColumnVisibility,
    ],
  );
  const [columnVisibility, setColumnVisibility] =
    useState<ColumnVisibilityState>(mergedInitialColumnVisibility);
  useRevealTableColumnsOnce(setColumnVisibility, revealColumns);
  return {
    columnVisibility,
    setColumnVisibility,
    initialColumnVisibility: mergedInitialColumnVisibility,
  };
}

export function listPagePlan(presentation: ListPresentation | undefined) {
  if (presentation?.version === 1 && presentation.surface === "page")
    return presentation;
}

/** Negotiation changes what the table draws. Only member choices affect the read projection. */
export function useNegotiatedListColumns(
  visibility: ReturnType<typeof useEntityListColumnVisibility>,
  listVisibility: ColumnVisibilityState,
  listPresentation: ListPresentation | undefined,
  transientVisibility: ColumnVisibilityState | undefined,
) {
  const [negotiatedChoices, setNegotiatedChoices] = useState<
    Record<string, boolean>
  >({});
  const presentedDefaults = useMemo(() => {
    const defaults = { ...visibility.initialColumnVisibility };
    for (const id of listPresentation?.columns ?? [])
      defaults[id] = !listPresentation?.hiddenColumns.includes(id);
    return { ...defaults, ...transientVisibility };
  }, [
    listPresentation,
    transientVisibility,
    visibility.initialColumnVisibility,
  ]);
  const displayedColumns = useMemo<ColumnVisibilityState>(() => {
    if (!listPresentation) return listVisibility;
    const localChanges = Object.entries(listVisibility).filter(
      ([id, visible]) =>
        visible !== (visibility.initialColumnVisibility[id] !== false),
    );
    return {
      ...presentedDefaults,
      ...Object.fromEntries(localChanges),
      ...negotiatedChoices,
    };
  }, [
    listPresentation,
    listVisibility,
    presentedDefaults,
    visibility.initialColumnVisibility,
    negotiatedChoices,
  ]);
  const { setColumnVisibility } = visibility;
  const setDisplayedColumns: typeof setColumnVisibility = (change) => {
    if (!listPresentation) {
      setColumnVisibility(change);
      return;
    }
    const next =
      typeof change === "function" ? change(displayedColumns) : change;
    const changes = Object.fromEntries(
      [
        ...new Set([...Object.keys(displayedColumns), ...Object.keys(next)]),
      ].flatMap((id) => {
        const visible = next[id] !== false;
        return visible === (displayedColumns[id] !== false)
          ? []
          : [[id, visible]];
      }),
    );
    setNegotiatedChoices((current) => ({ ...current, ...changes }));
    setColumnVisibility((current) => ({ ...current, ...changes }));
  };

  return { presentedDefaults, displayedColumns, setDisplayedColumns };
}

/**
 * Shared presentation half for server and client list adapters: persisted
 * layout, standard/related columns, delete/bulk actions, and preview data.
 * Query membership, server pagination/grouping/select-all, and client-tree
 * expansion remain in their adapters because their behavior is not shared.
 */
export function useEntityListPresentation<TData extends BaseListRow>({
  entity,
  pages,
  columns: customColumns,
  filters,
  filterOptions,
  visibility,
  state,
  supportsServerSorting,
  mappingsMap = null,
  hasUnitMappings = false,
  nameClassName,
  nameEditable,
  nameSuffix,
  namePrefix,
  hiddenFilterColumns,
  expandable,
  rowLink,
  rowActionGuard,
  subject,
}: {
  entity: BrowserRoutedEntity;
  pages: readonly { items: readonly ListTreeNode[] }[] | undefined;
  columns: CubbyColumnCollection<TData>;
  filters?: FilterInput[];
  filterOptions?: RuntimeFilterOptions;
  visibility: ReturnType<typeof useEntityListColumnVisibility>;
  state: ReturnType<typeof useEntityListActions<TData>>;
  supportsServerSorting: boolean;
  mappingsMap?: Record<string, UnitMappingsCellValue> | null;
  hasUnitMappings?: boolean;
  nameClassName?: string;
  nameEditable?: {
    onSave: (newValue: string, row: TData) => Promise<void>;
    getValue?: (row: TData) => string | null;
  };
  nameSuffix?: (row: TData) => ReactNode;
  namePrefix?: (row: TData) => ReactNode;
  hiddenFilterColumns?: string[];
  expandable?: boolean;
  rowLink?: RowLinkResolver<TData>;
  rowActionGuard?: (row: TData) => boolean;
  /** What each row is about, when that is a different record. */
  subject?: (row: TData) => EntityActionSubject | null;
}) {
  const columnHelper = useMemo(() => createCubbyColumnHelper<TData>(), []);
  const relatedViews = useEntityMetadata(entity).relatedViews;
  const { columnVisibility, setColumnVisibility } = visibility;
  const sourceIdPages = useMemo(() => {
    const seen = new Set<string>();
    return (pages ?? []).map(({ items }) => {
      const ids: string[] = [];
      const visit = (rows: readonly ListTreeNode[]) => {
        for (const row of rows) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          ids.push(row.id);
          if (row.subRows) visit(row.subRows);
        }
      };
      visit(items);
      return ids;
    });
  }, [pages]);
  // Visibility is available before the table exists so hidden related columns
  // never fetch preview data.
  const visibleRelatedKeys = useMemo(
    () =>
      relatedViews
        .filter((view) => columnVisibility[`related:${view.key}`] !== false)
        .map((view) => view.key),
    [columnVisibility, relatedViews],
  );
  const previewStore = useRelatedPreviewStore({
    entity,
    sourceIdPages,
    visibleRelationKeys: visibleRelatedKeys,
  });
  const relatedColumns = useRelatedPreviewColumnDefs({
    entity,
    relatedViews,
    columnHelper,
    filterOptions,
    supportsServerSorting,
    previewStore,
  });
  const combinedCustomColumns = useMemo(
    () =>
      createCubbyColumnCollection<TData>((add) => {
        customColumns.visit(add);
        for (const column of relatedColumns) add(column);
      }),
    [customColumns, relatedColumns],
  );
  const guardedExtraActions = useMemo(
    () =>
      rowActionGuard
        ? (row: TData) =>
            rowActionGuard(row) ? state.combinedExtraActions?.(row) : null
        : state.combinedExtraActions,
    // oxlint-disable-next-line react/exhaustive-deps -- The fresh wrapper is intentionally excluded; stable semantic members and scalar keys govern this hook.
    [rowActionGuard, state.combinedExtraActions],
  );
  const allColumns = useStandardColumns<TData>({
    entity,
    columnHelper,
    customColumns: combinedCustomColumns,
    filters: filters ?? NO_FILTERS,
    filterOptions,
    enableRowSelection: state.listBulkActions.enableRowSelection,
    combinedExtraActions: guardedExtraActions,
    mappingsMap,
    hasUnitMappings,
    nameClassName,
    nameEditable,
    nameSuffix,
    namePrefix,
    hiddenFilterColumns,
    expandable,
    rowLink,
    subject,
  });
  return {
    allColumns,
    columnVisibility,
    setColumnVisibility,
    initialColumnVisibility: visibility.initialColumnVisibility,
  };
}
