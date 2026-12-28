import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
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
} from "react";

import { entityRowActionReadFields } from "~/entity/actions/entity-actions";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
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
import { buildFiltersFromManifest } from "~/entity/filters";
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
import { additiveForRecord } from "~/ui/data-ink/table/bulk/table-money";
import {
  useBand,
  useSectionCount,
  useSectionEmpty,
  useSectionPath,
  useSectionTotal,
} from "~/ui/data-ink/table/detail-section-state";
import {
  createCubbyColumnHelper,
  createCubbyColumnCollection,
  type CubbyTable,
} from "~/ui/data-ink/table/table-features";
import { groupSections } from "~/ui/data-ink/table/use-grouped-list";
import { type PhoneRow, PhoneRows } from "~/ui/domain/phone-rows";
import { AddIcon } from "~/ui/icons/add.gen";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";

import { type BaseListRow, useEntityList } from "../hooks/use-entity-list";
import { useEntityFieldSave } from "../hooks/use-update-mutation";
import { ListQueryProvider } from "../table/list-query-context";
import { ListWorkbench } from "../table/list-workbench";
import type { ListQueryOptionsFn } from "../table/use-paginated-table-core";
import { type SectionLoadReport, useReportSectionLoad } from "./detail-slots";
import { usePageSectionReporter } from "./page/page-loads-context";
import { RelationScopeContext } from "./relation-scope";
import {
  relationshipMovementSource,
  RelationshipMovementBadges,
  RelationshipMovementProvider,
  type RelationshipMovementOperations,
} from "./relationship-movement";

/** What a section says about its table, on an old page or a resolved one. */
type RelationSection = Pick<
  Extract<
    CompiledEntityPresentation["detail"]["sections"][number],
    { kind: "relation" }
  >,
  "id" | "relation" | "plan"
>;

/** A compiled relation section, bound to its source entity for runtime actions. */
export type RelationSectionPlan = Omit<
  import("@cubby/schemas/entity-definitions/relation-plan").CompiledRelationSectionPlan,
  "target"
> & { source: BrowserRoutedEntity; relation: string; target: ListEntity };

const isListEntity = (value: string): value is ListEntity =>
  listEntities.some((entity) => entity === value);

/** Hides the columns every list adds beside the ones a section declared. */
function declaredColumnVisibility(
  queryClient: QueryClient,
  target: ListEntity,
  columns: readonly string[],
): Record<string, boolean> {
  const { fields, relatedViews } = entityMetadata(queryClient, target);
  const added = [
    "machineryStage",
    ...relatedViews.map((view) => `related:${view.key}`),
    ...fields.fields
      .filter((field) => field.display.list && field.display.standard)
      .map((field) => field.display.columnId ?? field.key),
  ];
  return Object.fromEntries(
    added.filter((id) => !columns.includes(id)).map((id) => [id, false]),
  );
}

/** The section's declared columns determine its canonical row demand. */
const relationReadProjection =
  (plan: RelationSectionPlan): ListReadProjection =>
  (queryClient, entity, visibility = DEFAULT_LIST_COLUMN_VISIBILITY) => {
    const columns = plan.columns === null ? null : new Set(plan.columns);
    const sectionVisibility = Object.fromEntries(
      entityMetadata(queryClient, entity)
        .fields.fields.filter((field) => field.display.list)
        .map((field) => {
          const key = field.display.columnId ?? field.key;
          return [
            key,
            columns
              ? columns.has(key)
              : key !== plan.backReferenceColumn && !field.display.listHidden,
          ];
        }),
    );
    const fields = declaredListReadProjection(queryClient, entity, {
      ...DEFAULT_LIST_COLUMN_VISIBILITY,
      ...sectionVisibility,
      ...visibility,
    });
    return [
      ...new Set([...fields, ...entityRowActionReadFields(entity)]),
    ].sort();
  };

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

/** The dialog request that adds a record to this relation; null when it cannot. */
export const relationCreateRequest = (
  plan: RelationSectionPlan,
  recordId: string,
): EntityEditDialogRequest | null =>
  plan.seed === null
    ? null
    : // SAFETY: `seed.intent` is the compiler-selected create intent and
      // `seed.field` one of that intent's declared fields; the generic
      // dialog resolves both at runtime through the registry.
      ({
        entity: plan.target as EditableEntity,
        operation: "create",
        intent: plan.seed.intent,
        seed: {
          [plan.seed.field]: plan.seedMultiple ? [recordId] : recordId,
        },
      } as never);

/**
 * A relation section's header-row actions: "+ Add" (or a declared
 * `createLabel`, e.g. the journal's "Log entry") plus "Open all", rendered as
 * the `SectionCard`'s `headerAction` — physically in the header row, not the
 * body, so both persist even while the section is collapsed... except they
 * don't: `SectionCard` hides `headerAction` while collapsed-and-closed.
 */
export function RelationSectionActions({
  plan,
  recordId,
  title,
  createLabel,
}: {
  plan: RelationSectionPlan;
  recordId: string;
  title: string;
  createLabel?: string;
}) {
  // Header labels must not admit the target's full metadata before its table.
  const { singular } = entityRoster[plan.target];
  const [creating, setCreating] = useState(false);
  const request = relationCreateRequest(plan, recordId);
  // A ghost band offers Add alone: there is nothing to open.
  const ghost = useBand()?.empty === true;

  return (
    <div className="flex items-center gap-1">
      {request !== null ? (
        <Button
          variant="ghost"
          size="sm"
          aria-label={createLabel ?? `New ${singular.toLocaleLowerCase()}`}
          onClick={() => setCreating(true)}
        >
          <AddIcon />
          {createLabel ?? "Add"}
        </Button>
      ) : null}
      {ghost ? null : (
        <Button
          variant="ghost"
          size="sm"
          nativeButton={false}
          render={
            <Link
              to="/graph"
              search={{
                source: plan.source,
                id: recordId,
                view: `relation:${plan.relation}`,
              }}
              aria-label={`Open all ${title.toLocaleLowerCase()}`}
            />
          }
        >
          Open all
          <OpenIcon />
        </Button>
      )}
      {request !== null ? (
        <EntityEditDialog
          open={creating}
          onOpenChange={setCreating}
          request={request}
        />
      ) : null}
    </div>
  );
}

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

type RelationRow = BaseListRow;

/** The server's sum of the table's first summed money column. */
function relationMoneyTotal(table: CubbyTable<RelationRow>) {
  const sums = table.options.meta?.serverTotals?.sums;
  const money = table
    .getAllLeafColumns()
    .find(
      (column) =>
        column.columnDef.meta?.valueKind === "money" &&
        additiveForRecord(column) &&
        sums?.[column.id] !== undefined,
    );
  return money ? sums?.[money.id] : undefined;
}

/** One descriptor key → the record's shortcode; the target's schema parses it. */
type RelationFilters = Partial<Record<string, string | boolean>>;

const EMBEDDED_TABLE_STATE = {
  urlSync: false,
  readUrlState: false,
  syncPaginationToUrl: false,
} as const;

const PURCHASED_COLUMN_LAYOUT = {
  priority: ["purchased", "dataQuality"],
  forceVisible: [],
} as const;

const EvidenceContext = createContext<Map<
  string,
  ConnectedRecordsOutput["items"][number]
> | null>(null);

const CONNECTED_RECORD_BATCH_SIZE = 50;

function combineConnectionBatches(
  results: UseQueryResult<ConnectedRecordsOutput>[],
) {
  return {
    items: results.flatMap(({ data }) => data?.items ?? []),
    error: results.find(({ isError }) => isError)?.error,
  };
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
  title: string;
  /** The journal variant's single-line empty copy, in place of the generic
   * "No <plural> yet" sentence. */
  emptyLabel?: string;
  /** Injectable transport seam for tests; production keeps the real one. */
  operations?: EntityRelationTableOperations;
  /** Rows to show on the overview; null uses the full page size and full paging. */
  overviewLimit?: number | null;
  /** Known row count from the page's batched read, for an exact skeleton. */
  expectedRows?: number;
  /** Rows from deeper levels too, for a caller with its own switch. */
  descendants?: boolean;
  /**
   * Opens on the declared columns alone; quality, stage and preview columns
   * wait in the column menu of the full view.
   */
  declaredOnly?: boolean;
};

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
  overviewLimit = null,
  operations = productionOperations,
}: EntityRelationTableProps) {
  const effectivePageSize = overviewLimit ?? plan.pageSize;
  const queryClient = useQueryClient();
  useEntityMetadata(plan.target);
  const projection = useMemo(() => relationReadProjection(plan), [plan]);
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
          [plan.filterKey]: recordId,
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
  overviewLimit,
  active,
}: {
  list: ReturnType<typeof useEntityList<RelationRow, RelationFilters>>;
  directCount: number | undefined;
  overviewLimit: number | null;
  active: boolean;
}) {
  const sectionReporter = usePageSectionReporter();
  const hasNextPage = list.workbench.infiniteScroll.hasNextPage;
  const listOverflow =
    hasNextPage ||
    (overviewLimit !== null &&
      directCount !== undefined &&
      directCount > overviewLimit);
  const { isLoading, error, refreshControls } = list.workbench;
  const retry = () => void refreshControls.onRefresh();
  const load =
    !sectionReporter || !active
      ? null
      : isLoading && list.data.length === 0
        ? ({ state: "pending" } as const)
        : error && list.data.length === 0
          ? ({ state: "error", error, retry } as const)
          : directCount === 0 && !error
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
  title,
  emptyLabel,
  overviewLimit = null,
  expectedRows,
  descendants = false,
  declaredOnly = false,
  operations = productionOperations,
}: EntityRelationTableProps) {
  const effectivePageSize = overviewLimit ?? plan.pageSize;
  const { target } = plan;
  const purchasedRelation =
    plan.source === "vendor" && plan.relation === "products";
  const PurchasedCell = useEntityWebPlugin(
    plan.source,
    purchasedRelation,
  )?.purchasedRelationCell;
  // Alone on its own detail tab, the table fills the viewport; stacked on
  // Overview or All it keeps the compact cap.
  const fillViewport = useBand()?.solo === true;
  const [includeDescendants, setIncludeDescendants] = useState(false);
  const canIncludeDescendants = fillViewport && plan.subtree !== null;
  const subtree =
    plan.subtree !== null &&
    (descendants || (canIncludeDescendants && includeDescendants));
  const inspectRows = isBrowserRoutedEntity(target);
  const queryClient = useQueryClient();
  useEntityMetadata(target);
  const readProjection = useMemo(() => relationReadProjection(plan), [plan]);
  const initialColumnVisibility = useMemo(
    () =>
      declaredOnly && plan.columns !== null
        ? declaredColumnVisibility(queryClient, target, plan.columns)
        : undefined,
    [declaredOnly, plan.columns, queryClient, target],
  );
  const movementSource = relationshipMovementSource(
    plan.source,
    plan.target,
    plan.relation,
  );
  const listQueryOptions: ListQueryOptionsFn<RelationFilters, RelationRow> =
    useCallback(
      (params) =>
        // SAFETY: the filter object carries the descriptor key the entity
        // compiler checked against this target; the wire input is parsed by
        // the target's own list schema before it executes.
        entityListFor(target, operations.list).listQueryPlan(params as never),
      [operations.list, target],
    );
  const helper = useMemo(() => createCubbyColumnHelper<RelationRow>(), []);
  const selectedListQueryOptions: ListQueryOptionsFn<
    RelationFilters,
    RelationRow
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
      [plan.filterKey]: recordId,
      ...(plan.subtree === null ? {} : { [plan.subtree]: subtree }),
    }),
    [plan.filterKey, plan.subtree, recordId, subtree],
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
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<RelationRow>((add) => {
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
        createEntityDisplayColumns<RelationRow>(
          queryClient,
          target,
          helper,
          undefined,
          {
            only: plan.columns ?? undefined,
            skipSpecialized: true,
            onSaveField,
          },
        )
          .filter(
            (column) =>
              plan.columns !== null || column.id !== plan.backReferenceColumn,
          )
          .visit(add);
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
      plan.backReferenceColumn,
      plan.columns,
      plan.derived,
      target,
      movementSource,
      queryClient,
      PurchasedCell,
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
  const list = useEntityList<RelationRow, RelationFilters>({
    entity: target,
    queryOptions: listQueryOptions,
    selectedQueryOptions: selectedListQueryOptions,
    readProjection,
    scopeFilters: scope,
    columns,
    initialColumnVisibility,
    adaptiveColumns: PurchasedCell ? PURCHASED_COLUMN_LAYOUT : undefined,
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
  const currentPageSize = list.workbench.table.state.pagination.pageSize;
  const setPageSize = list.workbench.table.setPageSize;
  useEffect(() => {
    if (currentPageSize !== effectivePageSize) {
      setPageSize(effectivePageSize);
    }
  }, [currentPageSize, effectivePageSize, setPageSize]);
  const renderedRows = list.workbench.table.getRowModel().rows;
  const targetBatches = useMemo(() => {
    if (PurchasedCell)
      return chunk(
        [...new Set(list.data.map((row) => row.id))],
        CONNECTED_RECORD_BATCH_SIZE,
      );
    if (plan.derived || renderedRows.length === 0) return [];
    return [
      renderedRows
        .slice(0, CONNECTED_RECORD_BATCH_SIZE)
        .map((row) => row.original.id),
    ];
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
  const { items: evidenceItems, error: evidenceError } = useQueries({
    queries: connectionQueries,
    combine: combineConnectionBatches,
  });
  const evidence = useMemo(
    () => new Map(evidenceItems.map((item) => [item.target.entityId, item])),
    [evidenceItems],
  );
  // A direct reference prints no path. A route every row shares prints once in
  // the band's gutter ("via Purchases"); only routes that differ by row earn
  // the "Connected through" column.
  const routes = new Set(
    evidenceItems.map((item) => connectionRoute(item.paths)),
  );
  const sharedRoute = routes.size === 1 ? [...routes][0] : undefined;
  useSectionPath(sharedRoute);
  const varyingRoutes = routes.size > 1;
  const connectionColumn = plan.derived
    ? undefined
    : list.workbench.table.getColumn("connection");
  useEffect(() => {
    connectionColumn?.toggleVisibility(varyingRoutes);
  }, [connectionColumn, varyingRoutes]);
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
  useSectionCount(directCount);
  const sectionReporter = usePageSectionReporter();
  // Report the list's own total and hasNextPage to the page planner so overridden
  // and non-local relations (without graph counts) still get a full View all tab.
  useRelationSectionReport({
    list,
    directCount,
    overviewLimit,
    active: !filtered && !subtree,
  });
  // A solo tab keeps its tools when the direct relation is empty, so users
  // can still include descendants. Stacked empty bands become ghost cells.
  const resolvedEmpty =
    !fillViewport &&
    !list.workbench.error &&
    !filtered &&
    list.totalCount === 0;
  useSectionEmpty(resolvedEmpty);
  const moneyTotal = list.workbench.isLoading
    ? undefined
    : relationMoneyTotal(list.workbench.table);
  useSectionTotal(
    filtered || subtree || moneyTotal === undefined
      ? undefined
      : formatCurrency(moneyTotal),
  );

  if (!fillViewport && list.workbench.error && list.data.length === 0) {
    return sectionReporter?.handledFailure === true ? null : (
      <ErrorDisplay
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
                plan={plan}
                list={list}
                title={title}
                inspectRows={inspectRows}
                fillViewport={fillViewport}
                overviewLimit={overviewLimit}
                emptyLabel={emptyLabel}
                descendants={
                  canIncludeDescendants
                    ? { included: subtree, setIncluded: setIncludeDescendants }
                    : undefined
                }
              />
            </ListQueryProvider>
          </EvidenceContext.Provider>
        </EntityDisplayImagesProvider>
        {evidenceError ? (
          <p role="alert" className="text-xs text-destructive">
            Could not load connection paths: {String(evidenceError)}
          </p>
        ) : null}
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
  onShowTable,
}: {
  plan: EntityRelationTableProps["plan"];
  list: ReturnType<typeof useEntityList<RelationRow, RelationFilters>>;
  title: string;
  onShowTable: () => void;
}) {
  const queryClient = useQueryClient();
  const { target } = plan;
  const loaded = list.workbench.table.getRowModel().rows;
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
      4,
    );
    const drawn = (column: string) => {
      const cell = row
        .getVisibleCells()
        .find((candidate) => candidate.column.id === column);
      return cell
        ? flexRender(cell.column.columnDef.cell, cell.getContext())
        : null;
    };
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
        ...facts
          .filter(({ key }) => key !== plan.backReferenceColumn)
          .slice(0, 2)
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
        ...RELATION_COLUMNS.flatMap((column) => {
          const node = drawn(column);
          return node === null ? [] : [{ id: column, node }];
        }),
      ],
      trailing: figure?.node,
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
  return <PhoneRows label={title} rows={rows} onShowTable={onShowTable} />;
}

function RelationWorkbench({
  plan,
  list,
  title,
  inspectRows,
  fillViewport,
  overviewLimit,
  emptyLabel,
  descendants,
}: {
  plan: EntityRelationTableProps["plan"];
  list: ReturnType<typeof useEntityList<RelationRow, RelationFilters>>;
  title: string;
  inspectRows: boolean;
  fillViewport: boolean;
  overviewLimit: number | null;
  emptyLabel?: string;
  descendants?: { included: boolean; setIncluded: (include: boolean) => void };
}) {
  const {
    preview,
    floatingInspector,
    closePreview,
    onRowClick,
    onRowHover,
    onRowHoverEnd,
  } = list.inspection;
  const actions = useBand()?.toolbarActions;
  const onPage = usePageSectionReporter() !== null;
  const mobile = useIsMobile();
  const [asTable, setAsTable] = useState(false);
  const filtered = list.workbench.table.state.columnFilters.length > 0;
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
        onShowTable={() => setAsTable(true)}
      />
    );
  return (
    <ListWorkbench<RelationRow>
      model={model}
      mode="embedded"
      toolbarMode={fillViewport ? "internal" : "none"}
      showColumnMenu={fillViewport}
      ariaLabel={title}
      fillViewport={fillViewport}
      contextualStatus={
        actions || descendants ? (
          <div className="flex items-center gap-1">
            {descendants ? (
              <Button
                size="sm"
                variant={descendants.included ? "secondary" : "outline"}
                aria-pressed={descendants.included}
                onClick={() => descendants.setIncluded(!descendants.included)}
              >
                Include descendants
              </Button>
            ) : null}
            {actions}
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
