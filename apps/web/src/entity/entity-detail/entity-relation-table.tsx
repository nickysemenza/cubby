import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import { buildFiltersFromManifest } from "@cubby/schemas/entity-definitions/list-filters";
import { type BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  useInfiniteQuery,
  useQueries,
  useSuspenseInfiniteQuery,
  type UseQueryResult,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { flexRender, type RowData } from "@tanstack/react-table";
import { chunk } from "es-toolkit";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { entityRowActionReadFields } from "~/entity/actions/entity-actions";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import { type EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import type {
  EditableEntity,
  EntityMutationPort,
} from "~/entity/editing/types";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { entityListFor } from "~/entity/entity-list";
import {
  declaredListReadProjection,
  DEFAULT_LIST_COLUMN_VISIBILITY,
  listReadVisibility,
  type ListReadProjection,
} from "~/entity/entity-list/list-read-demand";
import { recordCardMetadata } from "~/entity/entity-list/record-caption";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { getEntityFilters } from "~/entity/filter-manifest";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import {
  listEntities,
  entityListParamsFromParsed,
  parseEntityListInput,
  type ListEntity,
} from "~/entity/model/list-contracts";
import { useEntityWebPlugin } from "~/entity/plugin-registry";
import type { PurchasedRelationCell } from "~/entity/plugin-types";
import { readPathValue } from "~/entity/read-path";
import {
  connectionRefs,
  connectionRoute,
  ConnectionRoute,
} from "~/entity/relationships/connection-paths";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCurrency } from "~/lib/number-format";
import { columnMoneySummary } from "~/ui/data-ink/table/bulk/table-money";
import {
  createCubbyColumnHelper,
  createCubbyColumnCollection,
  type CubbyRow as Row,
  type CubbyTable,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { groupSections } from "~/ui/data-ink/table/use-grouped-list";
import { type PhoneRow, PhoneRows } from "~/ui/domain/phone-rows";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";

import { type BaseListRow, useEntityList } from "../hooks/use-entity-list";
import { useEntityFieldSave } from "../hooks/use-update-mutation";
import { ListQueryProvider } from "../table/list-query-context";
import { ListWorkbench } from "../table/list-workbench";
import type { ListQueryOptionsFn } from "../table/use-paginated-table-core";
import { type SectionLoadReport, useReportSectionLoad } from "./detail-slots";
import { HeldRows } from "./page/held-rows";
import {
  PageSectionReporterProvider,
  usePageSectionReporter,
} from "./page/page-loads-context";
import {
  isUncategorizedLine,
  purchaseLineDetail,
  purchaseLineShares,
  PurchaseReceiptTotals,
  ReceiptLineCost,
  purchaseReceiptTotals,
} from "./page/purchase-receipt";
import { overviewReadSize, overviewRows } from "./plan/plan-detail-page";
import { RelationScopeContext } from "./relation-scope";
import {
  relationshipMovementSource,
  RelationshipMovementBadges,
  RelationshipMovementProvider,
  type RelationshipMovementOperations,
} from "./relationship-movement";

/** What a section says about its table. */
type RelationSection = {
  id: string;
  relation: string;
  plan?: import("@cubby/schemas/entity-definitions/relation-plan").CompiledRelationSectionPlan;
};

/** A compiled relation section, bound to its source entity for runtime actions. */
export type RelationSectionPlan = Omit<
  import("@cubby/schemas/entity-definitions/relation-plan").CompiledRelationSectionPlan,
  "target"
> & { source: BrowserRoutedEntity; relation: string; target: ListEntity };

const isListEntity = (value: string): value is ListEntity =>
  listEntities.some((entity) => entity === value);

/**
 * Which of the target's columns a section shows at rest. The table paints
 * this, its rows request it and the first page keys on it, so a painted
 * column always has its value. A section without `columns` keeps the
 * target's own hidden defaults; `declaredOnly` also drops the columns every
 * list adds beside the declared ones. The title names the row, so it always
 * shows.
 */
export function relationColumnVisibility(
  queryClient: QueryClient,
  plan: Pick<RelationSectionPlan, "target" | "columns" | "backReferenceColumn">,
  declaredOnly: boolean,
  widened = false,
): Record<string, boolean> {
  const { fields, relatedViews } = entityMetadata(queryClient, plan.target);
  const { titleField } = entityRoster[plan.target];
  const showBackRef = widened && plan.backReferenceColumn !== null;
  const visibility = Object.fromEntries(
    fields.fields
      .filter((field) => field.display.list && field.key !== titleField)
      .map((field) => {
        const id = field.display.columnId ?? field.key;
        const added =
          id === "dataQuality" || field.display.standard
            ? !declaredOnly
            : false;
        const isWidenedBackRef = showBackRef && id === plan.backReferenceColumn;
        return [
          id,
          plan.columns === null
            ? isWidenedBackRef ||
              (id !== plan.backReferenceColumn && !field.display.listHidden)
            : isWidenedBackRef ||
              plan.columns.includes(id) ||
              (added && !field.display.listHidden),
        ];
      }),
  );
  // Product rows carry their own quality beside the relationship evidence.
  if (plan.target === "product") visibility.dataQuality = true;
  if (!declaredOnly || plan.columns === null) return visibility;
  const added = [
    ...(plan.target === "product" ? [] : ["dataQuality"]),
    "machineryStage",
    ...relatedViews.map((view) => `related:${view.key}`),
  ].filter((id) => !plan.columns?.includes(id));
  return {
    ...visibility,
    ...Object.fromEntries(added.map((id) => [id, false])),
  };
}

const relationReadProjection =
  (
    plan: RelationSectionPlan,
    declaredOnly: boolean,
    widened = false,
  ): ListReadProjection =>
  (queryClient, entity, visibility = DEFAULT_LIST_COLUMN_VISIBILITY) => {
    const fields = declaredListReadProjection(queryClient, entity, {
      ...DEFAULT_LIST_COLUMN_VISIBILITY,
      ...relationColumnVisibility(queryClient, plan, declaredOnly, widened),
      ...visibility,
    });
    return [
      ...new Set([...fields, ...entityRowActionReadFields(entity)]),
    ].sort();
  };

/** The toggleable back-reference column id when a hierarchical relation table can reveal it. */
function toggleableBackReferenceColumn(
  queryClient: QueryClient,
  plan: Pick<
    RelationSectionPlan,
    "target" | "subtree" | "backReferenceColumn" | "columns"
  >,
): string | null {
  const backRef = plan.backReferenceColumn;
  if (
    plan.subtree === null ||
    backRef === null ||
    plan.columns?.includes(backRef)
  ) {
    return null;
  }
  const { fields } = entityMetadata(queryClient, plan.target);
  const { titleField } = entityRoster[plan.target];
  return fields.fields.some(
    (field) =>
      field.display.list &&
      field.key !== titleField &&
      (field.display.columnId ?? field.key) === backRef,
  )
    ? backRef
    : null;
}

/** Column ids to construct for the relation table, including a toggleable back-reference column. */
function relationDisplayColumnIds(
  columns: RelationSectionPlan["columns"],
  toggleableBackRef: string | null,
): readonly string[] | undefined {
  if (columns === null) return undefined;
  return toggleableBackRef !== null ? [toggleableBackRef, ...columns] : columns;
}

/** Keeps one optional column's visibility aligned with a derived boolean flag. */
function useSyncColumnVisibility(
  table: CubbyTable<BaseListRow>,
  columnId: string | null,
  visible: boolean,
) {
  const column = columnId === null ? undefined : table.getColumn(columnId);
  useEffect(() => {
    column?.toggleVisibility(visible);
  }, [column, visible]);
}

/** Keeps the table's page size aligned with the active overview/full limit. */
function useSyncTablePageSize(
  table: CubbyTable<BaseListRow>,
  pageSize: number,
) {
  const current = table.state.pagination.pageSize;
  const setPageSize = table.setPageSize;
  useEffect(() => {
    if (current !== pageSize) setPageSize(pageSize);
  }, [current, pageSize, setPageSize]);
}

/** Wraps a receipt column to clear grouping and pin the cost column at the end. */
function formatReceiptColumn<TValue>(
  column: import("~/ui/data-ink/table/table-features").CubbyColumnDef<
    BaseListRow,
    TValue
  >,
) {
  return {
    ...column,
    meta: attachCubbyColumnMeta({
      ...column.meta,
      columnGroup: undefined,
      // The other columns scroll beside it, never the cost.
      pinnedEnd: column.id === RECEIPT_COST_COLUMN,
    }),
  };
}

export function planRelationSection(
  queryClient: QueryClient,
  entity: BrowserRoutedEntity,
  section: RelationSection,
): RelationSectionPlan {
  const relation = entityMetadata(
    queryClient,
    entity,
  ).descriptor.relationships.find(
    (candidate) => candidate.key === section.relation,
  );
  const plan = section.plan;
  if (!plan)
    throw new Error(`${entity}.${section.id} has no compiled relation plan`);
  if (relation?.target !== plan.target)
    throw new Error(
      `${entity}.${section.id} has an inconsistent relation target`,
    );
  if (!isListEntity(plan.target))
    throw new Error(`${entity}.${section.id} targets an unavailable list`);
  return {
    ...plan,
    target: plan.target,
    source: entity,
    relation: section.relation,
  };
}

export interface EntityRelationTableOperations extends RelationshipMovementOperations {
  list: typeof entityList.list;
  connectedRecords?: typeof entityGraph.connectedRecords;
  /** Test seam: a local operation adapter for the rows' inline field edits. */
  mutationPort?: EntityMutationPort;
}

const productionOperations: EntityRelationTableOperations = {
  list: entityList.list,
};

/** Resolve declarative create-form seed values against a loaded parent record. */
export function resolveCreateSeed(
  record: object,
  seed: Readonly<
    Record<
      string,
      import("@cubby/schemas/entity-definitions/relation-plan").CreateSeedValue
    >
  >,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(seed).map(([field, spec]) => [
      field,
      "from" in spec ? readPathValue(record, spec.from) : spec.value,
    ]),
  );
}

/** The dialog request that adds a record to this relation; null when it cannot. */
export const relationCreateRequest = (
  plan: RelationSectionPlan,
  record: { id: string },
): EntityEditDialogRequest | null =>
  plan.seed === null
    ? null
    : // SAFETY: `seed.intent` is the compiler-selected create intent and
      // `seed.field` (plus any validated `createSeed` keys) belong to that
      // intent; the generic dialog resolves them at runtime through the registry.
      ({
        entity: plan.target as EditableEntity,
        operation: "create",
        intent: plan.seed.intent,
        seed: {
          [plan.seed.field]: plan.seedMultiple ? [record.id] : record.id,
          ...(plan.createSeed
            ? resolveCreateSeed(record, plan.createSeed)
            : {}),
        },
      } as never);

/** The section header owns creation; an empty body keeps one compact state message. */
function RelationEmptyState({ emptyLabel }: { emptyLabel: string }) {
  return <p className="text-sm text-muted-foreground">{emptyLabel}</p>;
}

/** Skeleton cells sized like the data they'll hold, no shimmer. */
function SkeletonBody({
  rows,
  columnKeys,
}: {
  rows: number;
  columnKeys: readonly (string | number)[];
}) {
  return (
    <tbody>
      {Array.from({ length: rows }, (_, rowIndex) => (
        <tr
          key={rowIndex}
          className="h-(--table-row-height) border-b border-border/60"
        >
          {columnKeys.map((key, cellIndex) => (
            <td key={key} className="px-2">
              {cellIndex === 0 && rowIndex === 0 ? (
                <span className="sr-only">Loading</span>
              ) : null}
              <div
                aria-hidden
                className="h-3 rounded-sm bg-muted"
                style={{
                  width: `${40 + ((cellIndex * 17 + rowIndex * 11) % 40)}%`,
                }}
              />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

/**
 * The declaration renders its header and columns immediately; only cells are
 * skeletons, sized like the data they'll hold, no shimmer — `RTable`'s own
 * `isLoading` state replaces the whole table with a spinner, which loses the
 * header, so this reuses the real (data-independent) header row instead.
 */
function RelationLoadingSkeleton<TItem extends RowData>({
  table,
  rows,
}: {
  table: CubbyTable<TItem>;
  rows: number;
}) {
  const headerGroups = table.getHeaderGroups();
  const leafHeaders = headerGroups[headerGroups.length - 1]?.headers ?? [];
  return (
    // oxlint-disable-next-line react/forbid-elements -- the relation table is the generic table implementation.
    <table
      className="w-full border-collapse text-xs"
      aria-busy
      aria-label="Loading"
    >
      <thead>
        {headerGroups.map((headerGroup) => (
          <tr key={headerGroup.id}>
            {headerGroup.headers.map((header) => (
              <th
                key={header.id}
                className="h-(--table-header-height) border-b border-border px-2 text-left text-xs font-medium text-muted-foreground"
              >
                {header.isPlaceholder
                  ? null
                  : flexRender(
                      header.column.columnDef.header,
                      header.getContext(),
                    )}
              </th>
            ))}
          </tr>
        ))}
      </thead>
      <SkeletonBody
        rows={rows}
        columnKeys={leafHeaders.map((header) => header.id)}
      />
    </table>
  );
}

/** One descriptor key → the record's shortcode; the target's schema parses it. */
type RelationFilters = Partial<
  Record<string, string | boolean | readonly string[]>
>;

const EMBEDDED_TABLE_STATE = {
  urlSync: false,
  readUrlState: false,
  syncPaginationToUrl: false,
} as const;

const PURCHASED_COLUMN_PRIORITY = ["purchased", "dataQuality"] as const;
const PRODUCT_COLUMN_PRIORITY = ["dataQuality"] as const;

/** Where a receipt's totals sit, always in view. */
const RECEIPT_COST_COLUMN = "cost";

const EvidenceContext = createContext<Map<
  string,
  ConnectedRecordsOutput["items"][number]
> | null>(null);

const CONNECTED_RECORD_BATCH_SIZE = 50;

function combineConnectionBatches(
  results: UseQueryResult<ConnectedRecordsOutput>[],
) {
  const failed = results.filter(({ isError }) => isError);
  return {
    items: results.flatMap(({ data }) => data?.items ?? []),
    error: failed[0]?.error,
    isRetrying: failed.some(({ isFetching }) => isFetching),
    refetchFailed: () => {
      for (const result of failed) void result.refetch();
    },
  };
}

function ConnectionEvidenceFailure({
  batches,
}: {
  batches: ReturnType<typeof combineConnectionBatches>;
}) {
  return batches.error ? (
    <InlineLoadFailure
      title="connection paths"
      error={batches.error}
      isRetrying={batches.isRetrying}
      onRetry={batches.refetchFailed}
    />
  ) : null;
}

function RelationPurchasedCell({
  id,
  Cell,
}: {
  id: string;
  Cell: PurchasedRelationCell;
}) {
  const purchased = useContext(EvidenceContext)?.get(id)?.purchased;
  return <Cell purchased={purchased} />;
}

function ConnectionEvidenceCell({ id }: { id: string }) {
  const evidence = useContext(EvidenceContext)?.get(id);
  return evidence ? (
    <div className="max-w-full min-w-0 overflow-hidden">
      <ConnectionRoute paths={evidence.paths} />
    </div>
  ) : (
    <span className="text-muted-foreground">—</span>
  );
}

type EntityRelationTableProps = {
  plan: RelationSectionPlan;
  recordId: string;
  /** What `plan.filterKey` filters by, when it is not the record itself. */
  filterValue?: string | readonly string[];
  /** A table inside a custom section, which reports its own load and count. */
  standalone?: boolean;
  /** One control per row, such as undoing the link the table shows. */
  rowAction?: (row: BaseListRow) => ReactNode;
  title: string;
  /** One line for an empty table. */
  emptyLabel?: string;
  /** Injectable transport seam for tests; production keeps the real one. */
  operations?: EntityRelationTableOperations;
  /** Rows to show on the overview; null uses the full page size and full paging. */
  overviewLimit?: number | null;
  /**
   * The purchase whose receipt these lines are: the table keeps the declared
   * column order and ends on the purchase's own totals.
   */
  purchaseReceipt?: object;
  /** Known row count from the page's batched read, for an exact skeleton. */
  expectedRows?: number;
  /** Whether rows from deeper levels show too: one switch for every view of the section. */
  descendants?: { included: boolean; setIncluded: (include: boolean) => void };
  /**
   * Opens on the declared columns and Product quality. Other standard and
   * preview columns wait in the column menu of the full view.
   */
  declaredOnly?: boolean;
  /**
   * Alone on its own tab: the table fills the viewport and brings its tools,
   * even when empty, so a member can still include descendants.
   */
  fillViewport?: boolean;
};

/** The server's sum or average of the table's first summarized money column. */
function relationMoneyTotal(
  table: CubbyTable<BaseListRow>,
): { value: number; kind: "sum" | "avg" } | undefined {
  const sums = table.options.meta?.serverTotals?.sums;
  for (const column of table.getAllLeafColumns()) {
    if (column.columnDef.meta?.valueKind !== "money") continue;
    const kind = columnMoneySummary(column);
    if (kind === "none") continue;
    const value = sums?.[column.id];
    if (value !== undefined) return { value, kind };
  }
  return undefined;
}

/** Rows a loading relation shows: its known page of rows, else at most three. */
const relationSkeletonRows = (
  plan: Pick<RelationSectionPlan, "limit" | "pageSize">,
  expected?: number,
) =>
  expected === undefined
    ? plan.limit != null
      ? Math.min(plan.limit, 3)
      : 3
    : Math.min(expected, plan.limit ?? plan.pageSize);

/**
 * The streamed relation's pending state avoids constructing a table until its
 * first complete page is available.
 */
function RelationStaticSkeleton({ rows }: { rows: number }) {
  const columns = 4;
  return (
    // oxlint-disable-next-line react/forbid-elements -- the relation table's skeleton mirrors its raw table.
    <table
      className="w-full border-collapse text-xs"
      aria-busy
      aria-label="Loading"
    >
      <thead>
        <tr>
          {Array.from({ length: columns }, (_, index) => (
            <th
              key={index}
              className="h-(--table-header-height) border-b border-border px-2"
            >
              <span className="sr-only">Loading column</span>
              <div aria-hidden className="h-2.5 w-16 rounded-sm bg-muted" />
            </th>
          ))}
        </tr>
      </thead>
      <SkeletonBody
        rows={rows}
        columnKeys={Array.from({ length: columns }, (_, index) => index)}
      />
    </table>
  );
}

/**
 * A relation section's body: the target entity's own list, scoped to this
 * record through the declared descriptor, over the shared list workbench so
 * the rows carry the target's registered row actions. A solo tab adds query
 * controls and row inspection. Stacked sections keep the table and row menus.
 */
export function EntityRelationTable(props: EntityRelationTableProps) {
  const table = <ReportedRelationTable {...props} />;
  return props.standalone ? (
    <PageSectionReporterProvider value={null}>
      {table}
    </PageSectionReporterProvider>
  ) : (
    table
  );
}

function ReportedRelationTable(props: EntityRelationTableProps) {
  // Above the live table: its row-action hooks read the scope while it renders.
  const scope = useMemo(
    () => ({ source: props.plan.source, recordId: props.recordId }),
    [props.plan.source, props.recordId],
  );
  const reporter = usePageSectionReporter();
  // Each recovery resets the table's error boundary, so the rows take its place.
  const [firstRead, setFirstRead] = useState({ failed: false, recoveries: 0 });
  const onFailed = useCallback(
    (failed: boolean) =>
      setFirstRead((current) =>
        current.failed === failed
          ? current
          : { failed, recoveries: current.recoveries + (failed ? 0 : 1) },
      ),
    [],
  );
  return (
    <RelationScopeContext.Provider value={scope}>
      {reporter ? (
        // Its own boundary: the table's already says what went wrong.
        <QuerySection title="" fallback={null} errorFallback={() => null}>
          <FirstReadReport
            {...props}
            reportLoad={reporter.reportLoad}
            onFailed={onFailed}
          />
        </QuerySection>
      ) : null}
      <QuerySection
        title={props.title}
        resetKey={`${props.recordId}:${props.plan.relation}:${firstRead.recoveries}`}
        // The section above already shows this failure and its Retry.
        errorFallback={firstRead.failed ? () => null : undefined}
        fallback={
          <RelationStaticSkeleton
            rows={relationSkeletonRows(props.plan, props.expectedRows)}
          />
        }
      >
        <StreamedEntityRelationTable
          key={`${props.recordId}:${props.plan.relation}`}
          {...props}
        />
      </QuerySection>
    </RelationScopeContext.Provider>
  );
}

/**
 * The first page uses exactly the embedded table's opening filters and key.
 * Its ordinary observer then owns edits, grouping and retained refresh state.
 */
function useFirstPageOptions({
  plan,
  recordId,
  filterValue = recordId,
  overviewLimit = null,
  declaredOnly = false,
  operations = productionOperations,
}: EntityRelationTableProps) {
  const effectivePageSize =
    overviewLimit === null ? plan.pageSize : overviewReadSize(overviewLimit);
  const queryClient = useQueryClient();
  useEntityMetadata(plan.target);
  const projection = useMemo(
    () => relationReadProjection(plan, declaredOnly),
    [declaredOnly, plan],
  );
  return entityListFor(
    plan.target,
    operations.list,
  ).browserInfiniteQueryOptions(
    entityListParamsFromParsed(
      plan.target,
      parseEntityListInput(plan.target, {
        entity: plan.target,
        includeCount: true,
        includeTotals: true,
        fields: projection(queryClient, plan.target, listReadVisibility({})),
        filters: {
          ...buildFiltersFromManifest(
            getEntityFilters(queryClient, plan.target),
            () => undefined,
          ),
          [plan.filterKey]: filterValue,
          ...(plan.subtree === null ? {} : { [plan.subtree]: false }),
        },
        pagination: {
          pageIndex: 0,
          pageSize: effectivePageSize,
        },
        sort: [{ orderBy: plan.sort.field, direction: plan.sort.direction }],
        ...(plan.groupBy ? { groupBy: [{ key: plan.groupBy }] } : {}),
      }),
    ),
  );
}

function StreamedEntityRelationTable(props: EntityRelationTableProps) {
  useSuspenseInfiniteQuery(useFirstPageOptions(props));
  return <LiveEntityRelationTable {...props} />;
}

/**
 * Tells the page when the table's first read fails. The table cannot: it does
 * not exist until that read succeeds. It starts no read of its own, and stays
 * mounted through the failure so a retry from the page is seen to work.
 */
function FirstReadReport({
  reportLoad,
  onFailed,
  ...props
}: EntityRelationTableProps & {
  reportLoad: (load: SectionLoadReport) => void;
  onFailed: (failed: boolean) => void;
}) {
  const { data, error, isError, refetch } = useInfiniteQuery({
    ...useFirstPageOptions(props),
    enabled: false,
  });
  const failed = isError && data === undefined;
  useReportSectionLoad(
    { reportLoad },
    failed ? { state: "error", error, retry: () => void refetch() } : null,
  );
  const loaded = data !== undefined;
  useEffect(() => {
    // While a retry runs it is neither, and the failure stays on screen.
    if (failed || loaded) onFailed(failed);
  }, [failed, loaded, onFailed]);
  return null;
}

function useRelationSectionReport({
  list,
  directCount,
  widened,
  active,
}: {
  list: ReturnType<typeof useEntityList<BaseListRow, RelationFilters>>;
  directCount: number | undefined;
  /** Descendants' rows are listed too: they overflow the section without joining its count. */
  widened: boolean;
  active: boolean;
}) {
  const sectionReporter = usePageSectionReporter();
  const hasNextPage = list.workbench.infiniteScroll.hasNextPage;
  const listed = widened ? list.totalCount : directCount;
  const listOverflow = hasNextPage || list.heldRows !== null;
  const { isLoading, error, refreshControls } = list.workbench;
  const retry = () => void refreshControls.onRefresh();
  const load =
    !sectionReporter || !active
      ? null
      : isLoading && list.data.length === 0
        ? ({ state: "pending" } as const)
        : error && list.data.length === 0
          ? ({ state: "error", error, retry } as const)
          : listed === 0 && !error
            ? ({ state: "empty", count: 0 } as const)
            : ({
                state: "ready",
                count: directCount,
                hasMore: listOverflow,
                error: error ?? undefined,
                retry: error ? retry : undefined,
              } as const);
  useReportSectionLoad(
    sectionReporter && active
      ? { reportLoad: sectionReporter.reportLoad }
      : undefined,
    load,
  );
}

function LiveEntityRelationTable({
  plan,
  recordId,
  filterValue = recordId,
  standalone = false,
  rowAction,
  title,
  emptyLabel,
  overviewLimit = null,
  purchaseReceipt,
  expectedRows,
  descendants,
  declaredOnly = false,
  fillViewport = false,
  operations = productionOperations,
}: EntityRelationTableProps) {
  const effectivePageSize =
    overviewLimit === null ? plan.pageSize : overviewReadSize(overviewLimit);
  const { target } = plan;
  const purchasedRelation =
    plan.source === "vendor" && plan.relation === "products";
  const PurchasedCell = useEntityWebPlugin(
    plan.source,
    purchasedRelation,
  )?.purchasedRelationCell;
  const subtree = plan.subtree !== null && descendants?.included === true;
  const inspectRows = isBrowserRoutedEntity(target);
  const queryClient = useQueryClient();
  useEntityMetadata(target);
  const readProjection = useMemo(
    () => relationReadProjection(plan, declaredOnly, subtree),
    [declaredOnly, plan, subtree],
  );
  const toggleableBackRef = useMemo(
    () => toggleableBackReferenceColumn(queryClient, plan),
    [plan, queryClient],
  );
  // Only routes that differ by row earn the "Connected through" column.
  const [varyingRoutes, setVaryingRoutes] = useState(false);
  const initialColumnVisibility = useMemo(
    () => ({
      ...relationColumnVisibility(queryClient, plan, declaredOnly, subtree),
      connection: varyingRoutes,
    }),
    [declaredOnly, plan, queryClient, subtree, varyingRoutes],
  );
  const movementSource = relationshipMovementSource(
    plan.source,
    plan.target,
    plan.relation,
  );
  const listQueryOptions: ListQueryOptionsFn<RelationFilters, BaseListRow> =
    useCallback(
      (params) =>
        // SAFETY: the filter object carries the descriptor key the entity
        // compiler checked against this target; the wire input is parsed by
        // the target's own list schema before it executes.
        entityListFor(target, operations.list).listQueryPlan(params as never),
      [operations.list, target],
    );
  const helper = useMemo(() => createCubbyColumnHelper<BaseListRow>(), []);
  const selectedListQueryOptions: ListQueryOptionsFn<
    RelationFilters,
    BaseListRow
  > = useCallback(
    (params) =>
      // SAFETY: the descriptor's target parses these filters and selected fields.
      entityListFor(target, operations.list).selectedListQueryPlan(
        params as never,
      ),
    [operations.list, target],
  );
  const scope = useMemo<RelationFilters>(
    () => ({
      [plan.filterKey]: filterValue,
      ...(plan.subtree === null ? {} : { [plan.subtree]: subtree }),
    }),
    [filterValue, plan.filterKey, plan.subtree, subtree],
  );
  const hiddenFilterColumns = useMemo(
    () => [
      plan.descriptorId,
      ...getEntityFilters(queryClient, target)
        .filter(({ columnId, field }) =>
          Object.hasOwn(scope, field ?? columnId),
        )
        .map(({ columnId }) => columnId),
    ],
    [plan.descriptorId, queryClient, scope, target],
  );
  // The same inline scalar editing the target's own list page offers: a row
  // here is the target entity's record, so its update command applies as-is.
  const onSaveField = useEntityFieldSave(target, {
    mutationPort: operations.mutationPort,
  });
  const isReceipt = purchaseReceipt !== undefined;
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<BaseListRow>((add) => {
        if (PurchasedCell)
          add(
            helper.display({
              id: "purchased",
              header: "Purchased",
              size: 150,
              meta: { numeric: true },
              cell: ({ row }) => (
                <RelationPurchasedCell
                  id={row.original.id}
                  Cell={PurchasedCell}
                />
              ),
            }),
          );
        createEntityDisplayColumns<BaseListRow>(
          queryClient,
          target,
          helper,
          undefined,
          {
            only: relationDisplayColumnIds(plan.columns, toggleableBackRef),
            skipSpecialized: true,
            onSaveField,
          },
        )
          .filter(
            (column) =>
              plan.columns !== null ||
              column.id === toggleableBackRef ||
              column.id !== plan.backReferenceColumn,
          )
          .visit((column) =>
            // A column group would pull its members out of the receipt's order.
            add(isReceipt ? formatReceiptColumn(column) : column),
          );
        if (movementSource !== null)
          add(
            helper.display({
              id: "movementEvidence",
              header: "Movement",
              size: 300,
              minSize: 240,
              maxSize: 420,
              cell: ({ row }) => (
                <RelationshipMovementBadges id={row.original.id} compact />
              ),
            }),
          );
        if (rowAction)
          add(
            helper.display({
              id: "rowAction",
              header: "",
              size: 40,
              enableSorting: false,
              cell: ({ row }) => rowAction(row.original),
            }),
          );
        if (!plan.derived)
          add(
            helper.display({
              id: "connection",
              header: "Connected through",
              size: 280,
              minSize: 220,
              maxSize: 380,
              cell: ({ row }) => (
                <ConnectionEvidenceCell id={row.original.id} />
              ),
            }),
          );
      }),
    [
      helper,
      onSaveField,
      toggleableBackRef,
      plan.backReferenceColumn,
      plan.columns,
      plan.derived,
      target,
      movementSource,
      queryClient,
      PurchasedCell,
      isReceipt,
      rowAction,
    ],
  );
  const tableStateOptions = useMemo(
    () => ({
      ...EMBEDDED_TABLE_STATE,
      initialSort: plan.sort.field,
      initialSortDesc: plan.sort.direction === "desc",
      initialPagination: {
        pageIndex: 0,
        pageSize: effectivePageSize,
      },
    }),
    [effectivePageSize, plan.sort.direction, plan.sort.field],
  );
  // Header menus regroup an embedded table for the visit; the declared
  // section grouping is the default on every mount.
  const [groupBy, setGroupBy] = useState(plan.groupBy);
  const list = useEntityList<BaseListRow, RelationFilters>({
    entity: target,
    queryOptions: listQueryOptions,
    selectedQueryOptions: selectedListQueryOptions,
    readProjection,
    scopeFilters: scope,
    columns,
    initialColumnVisibility,
    columnPriority: PurchasedCell
      ? PURCHASED_COLUMN_PRIORITY
      : isReceipt
        ? (plan.columns ?? undefined)
        : target === "product"
          ? PRODUCT_COLUMN_PRIORITY
          : undefined,
    overviewRowsOf: (total) => overviewRows(overviewLimit, total),
    tableStateOptions,
    hiddenFilterColumns,
    groupBy: groupBy ? [{ key: groupBy }] : undefined,
    onGroupByChange: setGroupBy,
    // H2: never `includeCatalogActions: false` here — that would empty the
    // row `…` menu too. This only drops the checkbox column and bulk bar.
    selectable: false,
    preview: inspectRows
      ? { responsiveInspector: true, mobileBehavior: "sheet" }
      : undefined,
  });
  // Keep the overview limit separate from the full tab's page size when switching views.
  useSyncTablePageSize(list.workbench.table, effectivePageSize);
  const renderedRows = list.workbench.table.getRowModel().rows;
  const targetBatches = useMemo(() => {
    if (!PurchasedCell && plan.derived) return [];
    const ids = PurchasedCell
      ? list.data.map((row) => row.id)
      : renderedRows.map((row) => row.original.id);
    return chunk([...new Set(ids)], CONNECTED_RECORD_BATCH_SIZE);
  }, [PurchasedCell, list.data, plan.derived, renderedRows]);
  const connectedRecords =
    operations.connectedRecords ?? entityGraph.connectedRecords;
  const connectionQueries = useMemo(
    () =>
      targetBatches.map((targetIds) =>
        connectedRecords.queryOptions({
          source: { entityKind: plan.source, entityId: recordId },
          viewKey: `relation:${plan.relation}`,
          targetIds,
          limit: CONNECTED_RECORD_BATCH_SIZE,
        }),
      ),
    [connectedRecords, plan.relation, plan.source, recordId, targetBatches],
  );
  const evidenceBatches = useQueries({
    queries: connectionQueries,
    combine: combineConnectionBatches,
  });
  const evidenceItems = evidenceBatches.items;
  const evidence = useMemo(
    () => new Map(evidenceItems.map((item) => [item.target.entityId, item])),
    [evidenceItems],
  );
  const routes = new Set(
    evidenceItems.map((item) => connectionRoute(item.paths)),
  );
  if (varyingRoutes !== routes.size > 1) setVaryingRoutes(routes.size > 1);
  useSyncColumnVisibility(
    list.workbench.table,
    plan.derived ? null : "connection",
    varyingRoutes,
  );
  useSyncColumnVisibility(list.workbench.table, toggleableBackRef, subtree);
  // Header filters narrow this table for the visit; the section stays the
  // record's relation, so its count, emptiness and table do not follow them.
  const filtered = list.workbench.table.state.columnFilters.length > 0;
  const [directCount, setDirectCount] = useState(list.totalCount);
  if (
    !filtered &&
    !subtree &&
    list.totalCount !== undefined &&
    directCount !== list.totalCount
  )
    setDirectCount(list.totalCount);
  const sectionReporter = usePageSectionReporter();
  // Report the list's own total and hasNextPage to the page planner so overridden
  // and non-local relations (without graph counts) still get a full View all tab.
  useRelationSectionReport({
    list,
    directCount,
    widened: subtree,
    active: !filtered,
  });
  const reportTotal = sectionReporter?.reportTotal;
  // A filtered or widened table no longer adds up to the heading's count, and
  // one row already shows its own amount.
  const moneyTotal =
    purchaseReceipt || filtered || subtree || (list.totalCount ?? 0) < 2
      ? undefined
      : relationMoneyTotal(list.workbench.table);
  useEffect(() => {
    reportTotal?.(
      moneyTotal === undefined
        ? undefined
        : moneyTotal.kind === "avg"
          ? `avg ${formatCurrency(moneyTotal.value)}`
          : formatCurrency(moneyTotal.value),
    );
  }, [moneyTotal, reportTotal]);

  if (!fillViewport && list.workbench.error && list.data.length === 0) {
    return sectionReporter?.handledFailure === true ? null : (
      <InlineLoadFailure
        title={title.toLocaleLowerCase()}
        error={list.workbench.error}
        onRetry={() => void list.workbench.refreshControls.onRefresh()}
      />
    );
  }

  if (!fillViewport && list.workbench.isLoading) {
    return (
      <RelationLoadingSkeleton
        table={list.workbench.table}
        rows={relationSkeletonRows(plan, expectedRows)}
      />
    );
  }

  // An empty section is one quiet row: its muted heading and "0". Only a
  // declared sentence (a journal's first-entry prompt, "not a kit yet")
  // earns a body line.
  if (!fillViewport && list.totalCount === 0 && !filtered) {
    return emptyLabel === undefined ? null : (
      <RelationEmptyState emptyLabel={emptyLabel} />
    );
  }

  const truncated =
    plan.limit != null &&
    list.totalCount !== undefined &&
    list.totalCount > plan.limit;

  return (
    <RelationshipMovementProvider
      source={movementSource}
      recordId={recordId}
      targetIds={renderedRows.map((row) => row.original.id)}
      operations={operations}
    >
      <div className="space-y-2">
        <EntityDisplayImagesProvider refs={connectionRefs(evidenceItems)}>
          <EvidenceContext.Provider value={evidence}>
            {/* Facets and the live count for header filters come from this
                relation's own query, never an enclosing page list. */}
            <ListQueryProvider
              value={{
                entity: target,
                filters: list.currentFilters,
                matching: list.totalCount,
                chipsTarget: null,
              }}
            >
              <RelationWorkbench
                purchaseReceipt={purchaseReceipt}
                standalone={standalone}
                rowAction={rowAction}
                plan={plan}
                list={list}
                title={title}
                inspectRows={inspectRows}
                fillViewport={fillViewport}
                overviewLimit={overviewLimit}
                emptyLabel={emptyLabel}
                descendants={
                  fillViewport && plan.subtree !== null
                    ? descendants
                    : undefined
                }
                widened={subtree}
              />
            </ListQueryProvider>
          </EvidenceContext.Provider>
        </EntityDisplayImagesProvider>
        <ConnectionEvidenceFailure batches={evidenceBatches} />
        {truncated ? (
          <Description size="xs">
            Showing {plan.limit} of {list.totalCount} ·{" "}
            <Link
              to="/graph"
              search={{
                source: plan.source,
                id: recordId,
                view: `relation:${plan.relation}`,
              }}
            >
              Open all
            </Link>
          </Description>
        ) : null}
      </div>
    </RelationshipMovementProvider>
  );
}

/** Columns the relation adds itself, which no field of the row states. */
const RELATION_COLUMNS = ["purchased", "movementEvidence", "connection"];

/** An overview's rows at phone width, from the same read as its table. */
function RelationPhoneRows({
  plan,
  list,
  title,
  purchaseReceipt,
  rowAction,
  held,
  widened,
  onShowTable,
}: {
  plan: EntityRelationTableProps["plan"];
  purchaseReceipt?: object;
  rowAction: EntityRelationTableProps["rowAction"];
  list: ReturnType<typeof useEntityList<BaseListRow, RelationFilters>>;
  title: string;
  held: ReactNode;
  widened: boolean;
  onShowTable: () => void;
}) {
  const queryClient = useQueryClient();
  const { target } = plan;
  const loaded = list.workbench.table.getRowModel().rows;
  const receiptColumns = purchaseReceipt
    ? (plan.columns ?? undefined)
    : undefined;
  const phoneRow = (
    row: (typeof loaded)[number],
    id: string = row.id,
  ): PhoneRow => {
    const { original } = row;
    const name = readPathValue(original, entityRoster[target].titleField);
    const label =
      typeof name === "string" && name.length > 0 ? name : original.id;
    const { figure, facts } = recordCardMetadata(
      queryClient,
      target,
      original,
      receiptColumns?.length ?? 4,
      receiptColumns,
    );
    const drawn = (column: string) => {
      const cell = row
        .getVisibleCells()
        .find((candidate) => candidate.column.id === column);
      return cell
        ? flexRender(cell.column.columnDef.cell, cell.getContext())
        : null;
    };
    const quality = target === "product" ? drawn("dataQuality") : null;
    return {
      kind: "row",
      id,
      media: drawn("image"),
      title: isBrowserRoutedEntity(target) ? (
        <EntityRefLink entity={target} id={original.id} name={label} bare />
      ) : (
        label
      ),
      detail: [
        ...(quality === null
          ? []
          : [{ id: "dataQuality", node: <>Quality {quality}</> }]),
        ...facts
          .filter(
            ({ key }) =>
              (widened || key !== plan.backReferenceColumn) &&
              // The shares beneath the line name its categories.
              !(
                purchaseReceipt &&
                key === "spendingCategoryId" &&
                purchaseLineShares(original).length > 0
              ),
          )
          .slice(0, receiptColumns?.length ?? 2)
          .map(({ key, label: fact, node, needsLabel }) => ({
            id: key,
            node: needsLabel ? (
              <>
                {fact} {node}
              </>
            ) : (
              node
            ),
          })),
        ...(purchaseReceipt && isUncategorizedLine(original)
          ? [{ id: "uncategorized", node: "Uncategorized" }]
          : []),
        ...RELATION_COLUMNS.flatMap((column) => {
          const node = drawn(column);
          return node === null ? [] : [{ id: column, node }];
        }),
      ],
      trailing: purchaseReceipt ? (
        <ReceiptLineCost row={original} />
      ) : (
        figure?.node
      ),
      below: purchaseReceipt
        ? purchaseLineDetail(original, purchaseReceipt)
        : rowAction?.(original),
    };
  };
  const { groupConfig } = list.workbench;
  const rows = groupConfig
    ? groupSections(
        loaded,
        // Rows have nowhere to fold to here.
        { ...groupConfig, collapsed: undefined },
        (row) => row.original.id,
        (row) => row.depth > 0,
      ).flatMap((section): PhoneRow[] => [
        {
          kind: "group",
          id: section.key,
          label: section.labelContent ?? section.label,
          count: section.count,
        },
        ...section.items.map((row) =>
          // A record in two groups is two rows.
          phoneRow(row, `${section.key}:${row.id}`),
        ),
      ])
    : loaded.map((row) => phoneRow(row));
  return (
    <PhoneRows
      label={title}
      rows={rows}
      held={
        purchaseReceipt ? (
          <>
            <PurchaseReceiptTotals record={purchaseReceipt} />
            {held}
          </>
        ) : (
          held
        )
      }
      onShowTable={onShowTable}
    />
  );
}

function RelationWorkbench({
  plan,
  purchaseReceipt,
  standalone,
  rowAction,
  list,
  title,
  inspectRows,
  fillViewport,
  overviewLimit,
  emptyLabel,
  descendants,
  widened,
}: {
  plan: EntityRelationTableProps["plan"];
  purchaseReceipt?: object;
  standalone: boolean;
  rowAction: EntityRelationTableProps["rowAction"];
  list: ReturnType<typeof useEntityList<BaseListRow, RelationFilters>>;
  title: string;
  inspectRows: boolean;
  fillViewport: boolean;
  overviewLimit: number | null;
  emptyLabel?: string;
  descendants?: EntityRelationTableProps["descendants"];
  widened: boolean;
}) {
  const {
    preview,
    floatingInspector,
    closePreview,
    onRowClick,
    onRowHover,
    onRowHoverEnd,
  } = list.inspection;
  const onPage = usePageSectionReporter() !== null || standalone;
  const mobile = useIsMobile();
  const [tableLimit, setTableLimit] = useState<number | null | undefined>(
    undefined,
  );
  const asTable = tableLimit === overviewLimit;
  const showTable = () => setTableLimit(overviewLimit);
  const filtered = list.workbench.table.state.columnFilters.length > 0;
  const receiptDetail = (row: Row<BaseListRow>) =>
    purchaseReceipt ? purchaseLineDetail(row.original, purchaseReceipt) : null;
  const held = list.heldRows ? <HeldRows {...list.heldRows} /> : null;
  // On Overview, keep the slice capped at overviewLimit; full views page through everything.
  const model =
    overviewLimit !== null
      ? {
          ...list.workbench,
          infiniteScroll: {
            ...list.workbench.infiniteScroll,
            hasNextPage: false,
          },
        }
      : list.workbench;
  // A tab of its own and "Show as table" keep the sortable table.
  if (onPage && mobile && !fillViewport && !asTable)
    return (
      <RelationPhoneRows
        plan={plan}
        list={list}
        title={title}
        purchaseReceipt={purchaseReceipt}
        rowAction={rowAction}
        held={held}
        widened={widened}
        onShowTable={showTable}
      />
    );
  return (
    <ListWorkbench<BaseListRow>
      model={model}
      mode="embedded"
      toolbarMode={fillViewport ? "internal" : "none"}
      showColumnMenu={fillViewport}
      ariaLabel={title}
      heldRows={held && { note: held, total: list.heldRows?.total }}
      fillViewport={fillViewport}
      {...(purchaseReceipt && {
        growWithRows: true,
        rowDetail: {
          openIds: new Set(
            list.workbench.table
              .getRowModel()
              .rows.flatMap((row) => (receiptDetail(row) ? [row.id] : [])),
          ),
          render: (row: Row<BaseListRow>) => (
            // Under the name, past the image.
            <div className="border-b border-hairline-soft ps-[calc(var(--table-row-height)+0.25rem)] pb-1.5">
              {receiptDetail(row)}
            </div>
          ),
        },
        // The rule goes under the detail, not between it and its line.
        getRowClassName: (row: Row<BaseListRow>) =>
          receiptDetail(row) ? "[&>td]:bg-none!" : undefined,
        // Filtered rows no longer add up to the purchase.
        statedTotals: filtered
          ? undefined
          : {
              columnId: RECEIPT_COST_COLUMN,
              rows: purchaseReceiptTotals(purchaseReceipt),
            },
      })}
      contextualStatus={
        descendants ? (
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant={descendants.included ? "secondary" : "outline"}
              aria-pressed={descendants.included}
              onClick={() => descendants.setIncluded(!descendants.included)}
            >
              Include descendants
            </Button>
          </div>
        ) : undefined
      }
      emptyState={
        fillViewport && !filtered ? (
          <RelationEmptyState emptyLabel={emptyLabel ?? "No related records"} />
        ) : undefined
      }
      {...(inspectRows && {
        onRowClick,
        onRowHover,
        onRowHoverEnd,
        currentRowId: preview?.rowKey ?? preview?.id,
        inspector: {
          title: preview?.name ?? title,
          content: floatingInspector,
          onClose: closePreview,
        },
      })}
    />
  );
}
