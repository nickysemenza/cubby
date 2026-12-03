import {
  scoredEntities,
  shortcodeEntities,
} from "@cubby/schemas/entity-roster";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  functionalUpdate,
  type ColumnFiltersState,
  type PaginationState,
  type SortingState,
} from "@tanstack/react-table";
import { useCallback, useEffect, useMemo } from "react";
import { z } from "zod";

import {
  entityRecordsInputSchema,
  entityRecordSchema,
  type EntityRecordsInput,
} from "~/contracts/entity-records.schema";
import { VerbMenuItem, verbBulkAction } from "~/entity/actions/action-verb-ui";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { DataQualityValue } from "~/entity/display/data-quality-value";
import {
  browserEntityDetailLink,
  entities,
  EntityIcon,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { createActionsColumnBase } from "~/entity/table/column-helpers";
import { ImageThumbnail } from "~/entity/table/image-thumbnail";
import RTable from "~/entity/table/table";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { copyShortcodes } from "~/lib/clipboard";
import type { BulkActionsConfig } from "~/ui/data-table/bulk-actions.types";
import { BulkActionBar } from "~/ui/data-table/bulk/bulk-action-bar";
import {
  numberCellData,
  textCellData,
  timestampCellData,
} from "~/ui/data-table/cell-data";
import { useTableColumnLayout } from "~/ui/data-table/column-layout";
import { FilterBar, MobileFilterTier } from "~/ui/data-table/filter-bar";
import {
  filterStateToBarFilters,
  type FilterBarField,
} from "~/ui/data-table/filter-bar-core";
import {
  buildSelectColumn,
  reconcileRowSelection,
} from "~/ui/data-table/row-selection";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyRow,
  useCubbyTable,
} from "~/ui/data-table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-table/table-meta";
import { useBulkActions } from "~/ui/data-table/use-bulk-actions";
import { useFilterBarDraft } from "~/ui/data-table/use-filter-bar-draft";
import { Stack } from "~/ui/layout/stack";
import { Description } from "~/ui/text/description";
import { EnumPill } from "~/ui/text/enum-pill";
import { renderScalarValue } from "~/ui/values/scalar-value";

type EntityRecord = z.infer<typeof entityRecordSchema>;

const EMPTY_ROWS: EntityRecord[] = [];
const helper = createCubbyColumnHelper<EntityRecord>();

/**
 * Rows of different types share no mutation, so the roster offers only what
 * reads them: inspect, select and copy. Batch edit and delete stay on the
 * single-entity lists.
 */
const COPY_ACTIONS: BulkActionsConfig<EntityRecord> = {
  actions: [
    verbBulkAction<EntityRecord>("copyCodes", {
      id: "copy-shortcodes",
      preserveSelection: true,
      onExecute: async (rows) => ({
        success: await copyShortcodes(rows.map((row) => row.original.id)),
      }),
    }),
  ],
};
const previewRow = ({ id, original }: CubbyRow<EntityRecord>) => ({
  id,
  original: { ...original, entityKind: original.kind },
});

const columns = createCubbyColumnCollection<EntityRecord>((add) => {
  add(buildSelectColumn<EntityRecord>());
  add(
    helper.accessor((row) => row.hasImage, {
      id: "hasImage",
      header: "Image",
      size: 64,
      enableSorting: true,
      enableHiding: false,
      enablePinning: false,
      meta: attachCubbyColumnMeta<EntityRecord>({
        entityColumnRole: "image",
        className: "h-px w-16 overflow-hidden px-0 py-0",
        mobile: { slot: "image", priority: -10 },
      }),
      cell: ({ row }) => (
        <ImageThumbnail
          images={row.original.displayImages}
          alt={row.original.name}
          entity={row.original.kind}
        />
      ),
    }),
  );
  add(
    helper.accessor((row) => row.name, {
      id: "name",
      header: "Name",
      meta: attachCubbyColumnMeta<EntityRecord>({
        entityColumnRole: "identity",
        className: "w-64",
        mobile: { slot: "title" },
        cellData: textCellData<EntityRecord>("text", (row) => row.name),
      }),
      cell: ({ row }) =>
        isBrowserRoutedEntity(row.original.kind) ? (
          // Marks the identity so a plain click inspects instead of navigating.
          <span data-record-identity-link className="contents">
            <EntityRefLink
              entity={row.original.kind}
              id={row.original.id}
              name={row.original.name}
              bare
            />
          </span>
        ) : (
          row.original.name
        ),
    }),
  );
  add(
    helper.accessor((row) => row.kind, {
      id: "kind",
      header: "Type",
      meta: attachCubbyColumnMeta<EntityRecord>({
        className: "w-32",
        mobile: { slot: "subtitle" },
        cellData: textCellData<EntityRecord>("select", (row) =>
          entityLabel(row.kind),
        ),
      }),
      cell: (info) => (
        <EnumPill icon={<EntityIcon entity={info.getValue()} />}>
          {entityLabel(info.getValue())}
        </EnumPill>
      ),
    }),
  );
  add(
    helper.accessor((row) => row.id, {
      id: "id",
      header: "Shortcode",
      meta: attachCubbyColumnMeta<EntityRecord>({
        className: "w-32",
        mono: true,
        code: true,
        mobile: { slot: "meta" },
        cellData: textCellData<EntityRecord>("text", (row) => row.id),
      }),
    }),
  );
  add(
    helper.accessor((row) => row.missing, {
      id: "missing",
      header: "Missing",
      sortDescFirst: false,
      meta: attachCubbyColumnMeta<EntityRecord>({
        className: "w-20",
        numeric: true,
        mobile: { slot: "meta" },
        cellData: numberCellData<EntityRecord>("number", (row) => row.missing),
        explanation: {
          resolve: (row) => ({
            entity: row.kind,
            field: "dataQuality",
            label: "Data quality",
          }),
        },
      }),
      cell: ({ row: { original } }) => (
        <DataQualityValue
          quality={
            original.qualityStatus !== null
              ? {
                  missing: original.missing ?? 0,
                  status: original.qualityStatus,
                }
              : undefined
          }
          scored={scoredEntities.some((entity) => entity === original.kind)}
        />
      ),
    }),
  );
  for (const [id, header] of [
    ["createdAt", "Created"],
    ["updatedAt", "Updated"],
  ] as const) {
    add(
      helper.accessor((row) => row[id], {
        id,
        header,
        meta: attachCubbyColumnMeta<EntityRecord>({
          mobile: { slot: "meta" },
          cellData: timestampCellData<EntityRecord>((row) => row[id]),
        }),
        cell: (info) =>
          renderScalarValue({ kind: "timestamp", raw: info.getValue() }),
      }),
    );
  }
  add(
    createActionsColumnBase(
      helper,
      (row) =>
        isBrowserRoutedEntity(row.kind)
          ? browserEntityDetailLink(row.kind, row.id)
          : null,
      (row) => (
        <VerbMenuItem
          verb="copyCodes"
          onSelect={() => void copyShortcodes([row.id])}
        />
      ),
    ),
  );
});

const FILTER_KEYS = [
  "q",
  "kind",
  "image",
  "missingMin",
  "missingMax",
  "createdFrom",
  "createdTo",
  "updatedFrom",
  "updatedTo",
] as const satisfies readonly (keyof EntityRecordsInput)[];

const QUALITY_RANGE_DESCRIPTION =
  "Quality ranges exclude records with no score.";
const filterFields: FilterBarField[] = [
  { key: "q", label: "Records", type: "text" },
  {
    key: "kind",
    label: "Type",
    type: "select",
    options: shortcodeEntities.map((kind) => ({
      value: kind,
      label: entityLabel(kind),
    })),
  },
  {
    key: "image",
    label: "Image",
    type: "select",
    valueType: "presence",
    options: [
      { value: "has", label: "Has image" },
      { value: "none", label: "No image" },
    ],
    description: "Image sorting uses image presence.",
  },
  ...(
    [
      ["missingMin", "Minimum missing"],
      ["missingMax", "Maximum missing"],
    ] as const
  ).map(([key, label]): FilterBarField => ({
    key,
    label,
    type: "text",
    inputType: "number",
    min: 0,
    max: 100,
    description: QUALITY_RANGE_DESCRIPTION,
  })),
  ...(
    [
      ["createdFrom", "Created from"],
      ["createdTo", "Created through"],
      ["updatedFrom", "Updated from"],
      ["updatedTo", "Updated through"],
    ] as const
  ).map(([key, label]): FilterBarField => ({
    key,
    label,
    type: "text",
    inputType: "date",
  })),
];

/** One server-owned roster; changes to sorting or filters reset its page. */
export function EntityRecordsTab({
  search,
  onChange,
}: {
  search: EntityRecordsInput;
  onChange: (patch: Partial<EntityRecordsInput>) => void;
}) {
  const query = useQuery({
    ...entityGraph.records.queryOptions(search),
    placeholderData: keepPreviousData,
  });
  const data = query.data?.items ?? EMPTY_ROWS;
  const sorting = useMemo<SortingState>(
    () => [{ id: search.orderBy, desc: search.direction === "desc" }],
    [search.orderBy, search.direction],
  );
  const pagination = useMemo<PaginationState>(
    () => ({ pageIndex: search.page - 1, pageSize: search.pageSize }),
    [search.page, search.pageSize],
  );
  const onSortingChange = useCallback(
    (updater: SortingState | ((previous: SortingState) => SortingState)) => {
      const next = functionalUpdate(updater, sorting)[0];
      if (next)
        onChange({
          orderBy: entityRecordsInputSchema.shape.orderBy.parse(next.id),
          direction: next.desc ? "desc" : "asc",
          page: 1,
        });
    },
    [onChange, sorting],
  );
  const onPaginationChange = useCallback(
    (
      updater:
        | PaginationState
        | ((previous: PaginationState) => PaginationState),
    ) => {
      const next = functionalUpdate(updater, pagination);
      onChange({
        page: next.pageSize === pagination.pageSize ? next.pageIndex + 1 : 1,
        pageSize: next.pageSize,
      });
    },
    [onChange, pagination],
  );
  const inspection = useEntityPreview(undefined, { responsiveInspector: true });
  const selection = useBulkActions({ config: COPY_ACTIONS });
  const { onRowSelectionChange } = selection;
  // A selection never outlives the rows it was made on.
  useEffect(() => {
    if (query.isPlaceholderData) return;
    onRowSelectionChange((current) =>
      reconcileRowSelection(current, new Set(data.map((row) => row.id))),
    );
  }, [data, query.isPlaceholderData, onRowSelectionChange]);
  const { columns: normalizedColumns, defaultLayout } = useTableColumnLayout({
    columns,
  });
  const table = useCubbyTable({
    data,
    columns: normalizedColumns,
    getRowId: (row) => row.id,
    initialState: { ...defaultLayout },
    state: { sorting, pagination, rowSelection: selection.rowSelection },
    onRowSelectionChange,
    onSortingChange,
    onPaginationChange,
    rowCount: query.data?.totalCount ?? 0,
    manualSorting: true,
    manualFiltering: true,
    manualPagination: true,
    enableMultiSort: false,
    enableSortingRemoval: false,
    enableRowSelection: true,
    meta: {
      defaultLayout,
      scrollRestorationId: "entity-records",
    },
  });
  const externalFilters = useMemo(
    () =>
      filterStateToBarFilters(
        FILTER_KEYS.flatMap((id) =>
          search[id] === undefined ? [] : [{ id, value: search[id] }],
        ),
        filterFields,
      ),
    [search],
  );
  const commit = useCallback(
    (filters: ColumnFiltersState) => {
      const values = new Map(
        filters.map((filter) => [filter.id, filter.value]),
      );
      const patch = Object.fromEntries(
        FILTER_KEYS.map((key) => [key, values.get(key)]),
      );
      const next = entityRecordsInputSchema.safeParse({
        ...search,
        ...patch,
        page: 1,
      });
      if (next.success) {
        onChange({
          q: next.data.q,
          kind: next.data.kind,
          image: next.data.image,
          missingMin: next.data.missingMin,
          missingMax: next.data.missingMax,
          createdFrom: next.data.createdFrom,
          createdTo: next.data.createdTo,
          updatedFrom: next.data.updatedFrom,
          updatedTo: next.data.updatedTo,
          page: 1,
        });
      }
    },
    [search, onChange],
  );
  const { draftFilters, handleChange } = useFilterBarDraft({
    externalFilters,
    fields: filterFields,
    commit,
  });
  const selectedRows = table.getFilteredSelectedRowModel().rows;
  return (
    <Stack gap="md">
      <Description>Records across all entity types.</Description>
      <div className="hidden md:block">
        <FilterBar
          fields={filterFields}
          filters={draftFilters}
          onChange={handleChange}
          searchKey="q"
          searchPlaceholder="Name or shortcode"
        />
      </div>
      <div className="md:hidden">
        <MobileFilterTier
          table={table}
          fields={filterFields}
          filters={draftFilters}
          onChange={handleChange}
          searchKey="q"
          searchPlaceholder="Name or shortcode"
        />
      </div>
      <RTable
        table={table}
        ariaLabel="All entity records"
        embedded
        showColumnMenu
        isLoading={query.isPending || query.isPlaceholderData}
        error={query.error}
        currentRowId={inspection.preview?.rowKey}
        onRowClick={(row) => inspection.inspectRow(previewRow(row))}
        onRowHover={(row) => inspection.onRowHover(previewRow(row))}
        onRowHoverEnd={(row) => inspection.onRowHoverEnd(previewRow(row))}
        inspector={{
          content: inspection.dockedInspector,
          title: "Record inspector",
          onClose: inspection.closePreview,
        }}
        bulkActionBar={
          <BulkActionBar
            selectedCount={selectedRows.length}
            selectedRows={selectedRows}
            actions={selection.getAvailableActions(selectedRows)}
            onExecute={selection.executeAction}
            onClearSelection={selection.clearSelection}
            isExecuting={selection.isExecuting}
            currentAction={selection.currentAction}
          />
        }
        getMobileDetailsHref={(row) =>
          isBrowserRoutedEntity(row.kind)
            ? `/${entities[row.kind].basePath}/${row.id}`
            : undefined
        }
      />
      <inspection.PreviewSheet />
    </Stack>
  );
}
