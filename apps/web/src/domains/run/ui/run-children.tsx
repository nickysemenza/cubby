import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import {
  type CustomSectionPlace,
  type DetailSlotComponent,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { HeldRows } from "~/entity/entity-detail/page/held-rows";
import {
  overviewReadSize,
  overviewRows,
} from "~/entity/entity-detail/plan/plan-detail-page";
import { entityListFor } from "~/entity/entity-list";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { formatCount } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";

type RunRow = ListRowOf<"run">;
type ChildRunFilters = { parentRunId?: string[] };

/** One page of the full view; the overview's own limit is in the declaration. */
const FULL_PAGE_SIZE = 25;

/** The purpose is the kind tag beside each name. */
const CHILD_COLUMNS = [
  "displayStatus",
  "outcomeLine",
  "startedAt",
  "chargedCost",
];

const helper = createCubbyColumnHelper<RunRow>();
const listRuns = entityListFor("run").listQueryPlan;

/**
 * Every run this one started, as the Runs table scoped to its parent: the
 * same sorting, selection and row actions. The overview shows the declared
 * number of rows and the full view pages through the rest.
 */
export const RunChildrenSection: DetailSlotComponent<"run"> = ({
  record,
  place,
}) => <ChildRuns key={record.id} parentId={record.id} place={place} />;

function ChildRuns({
  parentId,
  place,
}: {
  parentId: string;
  place: CustomSectionPlace;
}) {
  const overviewLimit = place.rows;
  const pageSize =
    overviewLimit === null ? FULL_PAGE_SIZE : overviewReadSize(overviewLimit);
  const queryClient = useQueryClient();
  useEntityMetadata("run");
  const scope = useMemo(
    (): ChildRunFilters => ({ parentRunId: [parentId] }),
    [parentId],
  );
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<RunRow>((add) => {
        createEntityDisplayColumns<RunRow>(
          queryClient,
          "run",
          helper,
          undefined,
          { only: CHILD_COLUMNS },
        ).visit(add);
      }),
    [queryClient],
  );
  // The opening size only: a table keeps its sort and selection when the
  // page moves between the overview and the full view.
  const [tableStateOptions] = useState(() => ({
    initialSort: "startedAt",
    initialSortDesc: true,
    initialPagination: { pageIndex: 0, pageSize },
    urlSync: false,
    readUrlState: false,
    syncPaginationToUrl: false,
  }));
  const list = useEntityList<RunRow, ChildRunFilters>({
    entity: "run",
    queryOptions: listRuns,
    scopeFilters: scope,
    columns,
    tableStateOptions,
    hiddenFilterColumns: ["parentRunId"],
    // Room for the name beside its kind tag.
    nameClassName: "min-w-72",
    initialColumnVisibility: { dataQuality: false, machineryStage: false },
    overviewRowsOf: (known) => overviewRows(overviewLimit, known),
    preview: { responsiveInspector: true, mobileBehavior: "sheet" },
  });
  const { table, error, isLoading, infiniteScroll, refreshControls } =
    list.workbench;
  const currentPageSize = table.state.pagination.pageSize;
  const { setPageSize } = table;
  useEffect(() => {
    if (currentPageSize !== pageSize) setPageSize(pageSize);
  }, [currentPageSize, pageSize, setPageSize]);

  // The section is the run's children; a member's column filter narrows the
  // table for this visit without changing what the section says it holds.
  const filtered = table.state.columnFilters.length > 0;
  const [total, setTotal] = useState(list.totalCount);
  if (!filtered && list.totalCount !== undefined && total !== list.totalCount)
    setTotal(list.totalCount);
  const loaded = list.data.length;
  const { hasNextPage } = infiniteScroll;
  const retry = () => void refreshControls.onRefresh();

  useReportSectionLoad(
    place,
    total === undefined && loaded === 0
      ? error
        ? { state: "error", error, retry }
        : { state: "pending" }
      : total === 0 && !error
        ? { state: "empty", count: 0 }
        : {
            state: "ready",
            count: total ?? loaded,
            hasMore:
              total === undefined
                ? hasNextPage
                : overviewLimit === null
                  ? total > pageSize
                  : overviewRows(overviewLimit, total) !== null,
            error: error ?? undefined,
            retry: error ? retry : undefined,
          },
  );

  if (loaded === 0 && !filtered) {
    // The section's frame shows the failure and its Retry.
    if (error) return null;
    if (isLoading) return <LoadingLine label="Loading child runs…" />;
    return (
      <p className="text-sm text-muted-foreground">
        No child runs were started by this run.
      </p>
    );
  }

  const { preview, floatingInspector, closePreview, ...inspection } =
    list.inspection;
  const remaining = Math.max((list.totalCount ?? loaded) - loaded, 0);
  return (
    <div className="grid min-w-0 gap-2">
      <ListWorkbench<RunRow>
        // The button below is the one way to the next page, so a keyboard
        // reaches every child without scrolling the table.
        model={{ ...list.workbench, infiniteScroll: undefined }}
        mode="embedded"
        ariaLabel="Child runs"
        heldRows={
          list.heldRows && {
            note: <HeldRows {...list.heldRows} />,
            total: list.heldRows.total,
          }
        }
        toolbarMode={overviewLimit === null ? "internal" : "none"}
        showColumnMenu={overviewLimit === null}
        onRowClick={inspection.onRowClick}
        onRowHover={inspection.onRowHover}
        onRowHoverEnd={inspection.onRowHoverEnd}
        currentRowId={preview?.rowKey ?? preview?.id}
        inspector={{
          title: preview?.name ?? "Child run",
          content: floatingInspector,
          onClose: closePreview,
        }}
      />
      {/* The table draws its bulk bar with its toolbar, which the overview omits. */}
      {overviewLimit === null ? null : list.workbench.bulkActionBar}
      {overviewLimit === null && hasNextPage ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="justify-self-start"
          disabled={infiniteScroll.isFetchingNextPage}
          onClick={() => infiniteScroll.fetchNextPage()}
        >
          {infiniteScroll.isFetchingNextPage
            ? "Loading…"
            : remaining > 0
              ? `Load more (${formatCount(remaining)} remaining)`
              : "Load more"}
        </Button>
      ) : null}
    </div>
  );
}
