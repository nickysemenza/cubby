import { WAYFINDING_DOMAINS } from "@cubby/schemas/entity-definitions/definition-constants";
import {
  scoredEntities,
  shortcodeEntities,
} from "@cubby/schemas/entity-roster";
import {
  FILTER_NOT_PREFIX,
  splitExcluded,
} from "@cubby/schemas/filter-sentinel-fields";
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
import { renderScalarValue } from "~/ui/data-ink/scalar-value";
import type { BulkActionsConfig } from "~/ui/data-ink/table/bulk-actions.types";
import { BulkActionBar } from "~/ui/data-ink/table/bulk/bulk-action-bar";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  filterStateToBarFilters,
  type FilterBarField,
} from "~/ui/data-ink/table/filter-bar-core";
import {
  buildSelectColumn,
  reconcileRowSelection,
} from "~/ui/data-ink/table/row-selection";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyRow,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useBulkActions } from "~/ui/data-ink/table/use-bulk-actions";
import { useFilterBarDraft } from "~/ui/data-ink/table/use-filter-bar-draft";
import { DomainDot } from "~/ui/domain/icon-tile";
import { Description } from "~/ui/primitives/description";
import { EnumPill } from "~/ui/primitives/enum-pill";
import {
  domainForEntity,
  domainWayfinding,
} from "~/ui/surfaces/domain-wayfinding";
import { Stack } from "~/ui/surfaces/stack";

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
          widthKind: "activity",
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

const QUALITY_RANGE_DESCRIPTION =
  "Quality ranges exclude records with no score.";
const SYSTEM_KIND_GROUP = {
  id: "system",
  label: "Records & system",
  order: WAYFINDING_DOMAINS.length,
};
const KIND_OPTIONS = [...shortcodeEntities]
  .sort((left, right) => entityLabel(left).localeCompare(entityLabel(right)))
  .map((kind) => {
    const domain = domainForEntity(kind);
    return {
      value: kind,
      label: entityLabel(kind),
      icon: (
        <EntityIcon entity={kind} className="size-3.5 shrink-0" aria-hidden />
      ),
      group: domain
        ? {
            id: domain,
            label: domainWayfinding(domain).label,
            order: WAYFINDING_DOMAINS.indexOf(domain),
          }
        : SYSTEM_KIND_GROUP,
      groupLeading: domain ? (
        <DomainDot domain={domain} className="size-1.5" />
      ) : undefined,
    };
  });
const filterFields = [
  { key: "q", label: "Records", type: "text" },
  {
    key: "kinds",
    label: "Kinds",
    type: "multiselect",
    exclude: true,
    shelf: "index",
    omnibarScopeLabel: "Kinds",
    shelfLabel: "Record kinds",
    allOption: { label: "All kinds" },
    options: KIND_OPTIONS,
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
  ).map(([key, label]) => ({
    key,
    label,
    type: "text" as const,
    inputType: "number" as const,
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
  ).map(([key, label]) => ({
    key,
    label,
    type: "text" as const,
    inputType: "date" as const,
  })),
] satisfies readonly (FilterBarField & { key: keyof EntityRecordsInput })[];

const FILTER_KEYS = filterFields.map((field) => field.key);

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
        FILTER_KEYS.flatMap((id) => {
          // Type's two sides share one control; "is not" values carry the
          // exclusion marker the bar reads.
          const value =
            id === "kinds"
              ? [
                  ...(search.kinds ?? []),
                  ...(search.kindsExclude ?? []).map(
                    (kind) => `${FILTER_NOT_PREFIX}${kind}`,
                  ),
                ]
              : search[id];
          return value === undefined ||
            (Array.isArray(value) && value.length === 0)
            ? []
            : [{ id, value }];
        }),
        filterFields,
      ),
    [search],
  );
  const commit = useCallback(
    (filters: ColumnFiltersState) => {
      const values = new Map(
        filters.map((filter) => [filter.id, filter.value]),
      );
      const kindValues = values.get("kinds");
      const kindSides = splitExcluded(
        Array.isArray(kindValues) ? kindValues.map(String) : [],
      );
      const patch = {
        ...Object.fromEntries(FILTER_KEYS.map((key) => [key, values.get(key)])),
        kinds: kindSides.included.length ? kindSides.included : undefined,
        kindsExclude: kindSides.excluded.length
          ? kindSides.excluded
          : undefined,
      };
      const next = entityRecordsInputSchema.safeParse({
        ...search,
        ...patch,
        page: 1,
      });
      if (next.success) {
        const committed: Partial<EntityRecordsInput> = {
          kindsExclude: next.data.kindsExclude,
          page: 1,
        };
        for (const key of FILTER_KEYS) {
          (committed as Record<string, unknown>)[key] = next.data[key];
        }
        onChange(committed);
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
      <FilterBar
        fields={filterFields}
        filters={draftFilters}
        onChange={handleChange}
        searchKey="q"
        searchPlaceholder="Name or shortcode"
        defaultShelfOpen={false}
      />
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
          content: inspection.floatingInspector,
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
      />
    </Stack>
  );
}
