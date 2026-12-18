import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  PLOT_METRIC_BY_ID,
  type PlotBucket,
  type PlotDrillTarget,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";
import { humanize } from "@cubby/schemas/values/text-case";
import {
  keepPreviousData,
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { renderCompactFieldValue } from "~/entity/display/entity-display";
import { getSortableFields, isBrowserRoutedEntity } from "~/entity/entities";
import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { entityListSearch } from "~/entity/entity-list-href";
import { type FilterSpec, getEntityFilters } from "~/entity/filter-manifest";
import { entityMetadata, entityMetadataQueryOptions } from "~/entity/metadata";
import { type ListEntity, listEntities } from "~/entity/model/list-contracts";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { SidePanel, SidePanelSection } from "~/ui/surfaces/side-panel";

import type { PlotInspectTarget } from "./plot-canvas";
import {
  computeEvidencePageSummary,
  EVIDENCE_PAGE_SIZE,
  isRightAlignedEvidenceField,
  selectEvidenceColumns,
  stepEvidenceRowIndex,
} from "./plot-evidence-inspector-model";
import {
  buildDrillListLink,
  buildDrillPivotLink,
  drillListFilters,
  formatHumanDateRange,
  formatPlotValue,
  type PlotDrillRange,
} from "./plot-format";
import { formatSeriesSampleCount } from "./plot-layout";
import { PlotSeriesRoleBadge, seriesDisplayLabel } from "./plot-legend";

/** One inspected selection: a series, optionally narrowed to one bucket. */
export interface PlotEvidenceSelection {
  series: PlotSeriesOut;
  bucket: PlotBucket | null;
  bucketIndex?: number | null;
  value: number | null;
  /** The civil span the drill covers: the bucket clamped to the window, or the window. */
  range: PlotDrillRange;
}

function clampBucket(
  bucket: PlotBucket | null,
  span: PlotDrillRange,
): PlotDrillRange {
  if (!bucket) return span;
  const start = bucket.start > span.start ? bucket.start : span.start;
  const end = bucket.end < span.end ? bucket.end : span.end;
  return { start, end: end >= start ? end : start };
}

/**
 * Selection state for a `PlotEvidenceInspector` host. `inspect` takes a
 * PlotCanvas or PlotLedger target plus the query window so whole-series
 * selections still scope their records to the plotted dates.
 */
export function usePlotEvidence() {
  const [selection, setSelection] = useState<PlotEvidenceSelection | null>(
    null,
  );
  const inspect = useCallback(
    (
      target: PlotInspectTarget,
      plotted: { dateFrom: string; dateTo: string },
    ) => {
      const span = { start: plotted.dateFrom, end: plotted.dateTo };
      setSelection({
        series: target.series,
        bucket: target.bucket,
        bucketIndex: target.bucketIndex,
        value: target.value,
        range: clampBucket(target.bucket, span),
      });
    },
    [],
  );
  const close = useCallback(() => setSelection(null), []);
  return { selection, inspect, close };
}

const isListEntity = (entity: Entity): entity is ListEntity =>
  listEntities.some((candidate) => candidate === entity);

function selectionTitle(selection: PlotEvidenceSelection): string {
  const label = seriesDisplayLabel(selection.series);
  return selection.bucket ? `${label} · ${selection.bucket.label}` : label;
}

/**
 * Hosts a plot and its evidence: content keeps full width while a selected
 * bar, slice, lane point, ledger cell, or legend row opens the app-wide
 * floating inspector with a paged typed record table, filter chips, and links
 * to the filtered list or Pivot.
 */
export function PlotEvidenceInspector({
  selection,
  onClose,
  actions,
  children,
}: {
  selection: PlotEvidenceSelection | null;
  onClose: () => void;
  /** Host-specific verbs (e.g. Spending's "Drill into subcategories"). */
  actions?: (selection: PlotEvidenceSelection) => ReactNode;
  children: ReactNode;
}) {
  return (
    <FloatingInspectorLayout
      title={selection ? selectionTitle(selection) : "Evidence"}
      onClose={onClose}
      panel={
        selection ? (
          <PlotEvidencePanel
            selection={selection}
            onClose={onClose}
            actions={actions?.(selection)}
          />
        ) : null
      }
    >
      {children}
    </FloatingInspectorLayout>
  );
}

function PlotEvidencePanel({
  selection,
  onClose,
  actions,
}: {
  selection: PlotEvidenceSelection;
  onClose: () => void;
  actions?: ReactNode;
}) {
  const tokens = useChartTokens();
  const { series, bucket, bucketIndex, value, range } = selection;
  const style = resolvePlotSeriesStyle(series, tokens);
  const metric = PLOT_METRIC_BY_ID.get(series.metric);

  const bucketSampleCount =
    bucketIndex !== null && bucketIndex !== undefined
      ? series.meta?.sampleCounts?.[bucketIndex]
      : undefined;
  const bucketEligibleCount =
    bucketIndex !== null && bucketIndex !== undefined
      ? series.meta?.eligibleCounts?.[bucketIndex]
      : undefined;
  const bucketQuality =
    bucketIndex !== null && bucketIndex !== undefined
      ? series.meta?.quality?.[bucketIndex]
      : undefined;

  return (
    <SidePanel
      label="Chart evidence"
      eyebrow={metric?.shortLabel ?? "Evidence"}
      title={
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <ChartSwatch
            color={style.color}
            pattern={style.pattern ?? undefined}
          />
          <span className="truncate">{seriesDisplayLabel(series)}</span>
        </span>
      }
      onClose={onClose}
    >
      <div className="space-y-2 px-4 py-3 text-sm">
        <PlotSeriesRoleBadge series={series} />
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          <dt className="text-muted-foreground">Period</dt>
          <dd className="font-mono text-xs tabular-nums">
            {bucket
              ? `${bucket.label}${bucket.isPartial ? " (so far)" : ""}`
              : formatHumanDateRange(range.start, range.end)}
          </dd>
          <dt className="text-muted-foreground">
            {series.aggregation === "sum" || series.aggregation === "count"
              ? "Value"
              : humanize(series.aggregation)}
          </dt>
          <dd className="font-mono text-xs text-foreground-strong tabular-nums">
            {formatPlotValue(value, series.unit)}
          </dd>
          {bucketSampleCount !== undefined ? (
            <>
              <dt className="text-muted-foreground">Samples</dt>
              <dd className="font-mono text-xs tabular-nums">
                {formatSeriesSampleCount(series, bucketSampleCount)}
                {bucketEligibleCount !== undefined &&
                bucketEligibleCount !== bucketSampleCount
                  ? ` (${formatCount(bucketEligibleCount)} eligible)`
                  : ""}
              </dd>
            </>
          ) : !bucket && series.count !== null ? (
            <>
              <dt className="text-muted-foreground">Samples</dt>
              <dd className="font-mono text-xs tabular-nums">
                {formatSeriesSampleCount(series, series.count)}
              </dd>
            </>
          ) : null}
          {bucketQuality && bucketQuality !== "observed" ? (
            <>
              <dt className="text-muted-foreground">Coverage</dt>
              <dd className="text-xs text-muted-foreground">
                {humanize(bucketQuality)}
              </dd>
            </>
          ) : null}
        </dl>
        {series.role === "unresolved" ? (
          <p className="text-xs text-muted-foreground">
            These records are missing the field this chart groups by. Open the
            list to resolve them.
          </p>
        ) : null}
      </div>

      {series.drill ? (
        <PlotDrillEvidence
          drill={series.drill}
          range={range}
          countNoun={series.countNoun}
          actions={actions}
        />
      ) : (
        <SidePanelSection title="Records">
          <p className="px-4 pb-3 text-xs text-muted-foreground">
            This measure is computed from synced readings, so there is no record
            list behind it.
          </p>
          {actions ? (
            <div className="flex flex-wrap gap-2 px-4 pb-3">{actions}</div>
          ) : null}
        </SidePanelSection>
      )}
    </SidePanel>
  );
}

/** Loads the drill entity's filter metadata, then its matching records. */
function PlotDrillEvidence({
  drill,
  range,
  countNoun,
  actions,
}: {
  drill: PlotDrillTarget;
  range: PlotDrillRange;
  countNoun: readonly [string, string];
  actions?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const metadata = useQuery(entityMetadataQueryOptions(drill.entity));

  const links = useMemo(() => {
    if (!metadata.data) return null;
    try {
      return {
        list: buildDrillListLink(queryClient, drill, range),
        pivot: buildDrillPivotLink(queryClient, drill, range),
        error: null,
      };
    } catch (error) {
      return {
        list: null,
        pivot: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, [drill, metadata.data, queryClient, range]);

  return (
    <>
      <SidePanelSection title="Filters">
        {metadata.data ? (
          <DrillFilterChips
            queryClient={queryClient}
            drill={drill}
            range={range}
          />
        ) : (
          <Skeleton className="mx-4 mb-3 h-5 w-40" />
        )}
      </SidePanelSection>

      <SidePanelSection title="Matching records">
        {metadata.error ? (
          <p className="px-4 pb-3 text-xs text-destructive">
            Could not load list details:{" "}
            {metadata.error instanceof Error
              ? metadata.error.message
              : "Unknown error"}
          </p>
        ) : !metadata.data ? (
          <Skeleton className="mx-4 mb-3 h-[160px]" />
        ) : links?.error ? (
          <p className="px-4 pb-3 text-xs text-destructive">
            The list cannot show this slice: {links.error}
          </p>
        ) : isListEntity(drill.entity) &&
          isBrowserRoutedEntity(drill.entity) ? (
          <DrillRecordTable
            entity={drill.entity}
            drill={drill}
            range={range}
            countNoun={countNoun}
          />
        ) : null}
      </SidePanelSection>

      <div className="flex flex-wrap gap-2 border-t border-border px-4 py-3">
        {links?.list ? (
          <Link
            to={links.list}
            className={cn(
              buttonVariants({ size: "sm", variant: "outline" }),
              "gap-1.5",
            )}
          >
            Open matching list
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
          </Link>
        ) : null}
        {links?.pivot ? (
          <Link
            to={links.pivot}
            className={cn(
              buttonVariants({ size: "sm", variant: "ghost" }),
              "gap-1.5",
            )}
          >
            Open as Pivot
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
          </Link>
        ) : null}
        {actions}
      </div>
    </>
  );
}

interface EvidenceSort {
  orderBy: string;
  direction: "asc" | "desc";
}

function DrillRecordTable({
  entity,
  drill,
  range,
  countNoun,
}: {
  entity: ListEntity & BrowserRoutedEntity;
  drill: PlotDrillTarget;
  range: PlotDrillRange;
  countNoun: readonly [string, string];
}) {
  const queryClient = useQueryClient();
  const [pageIndex, setPageIndex] = useState(0);
  const [sort, setSort] = useState<EvidenceSort | null>(null);
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);

  // Reset pagination and sort when the inspected slice changes.
  const sliceKey = useMemo(
    () =>
      JSON.stringify([
        entity,
        drill.dateFilterId ?? null,
        drill.filters,
        range.start,
        range.end,
      ]),
    [drill.dateFilterId, drill.filters, entity, range.end, range.start],
  );
  useEffect(() => {
    setPageIndex(0);
    setSort(null);
    setActiveRowIndex(null);
  }, [sliceKey]);

  const activeFilterIds = useMemo(
    () => new Set(drillListFilters(drill, range).map((filter) => filter.id)),
    [drill, range],
  );

  const columns = useMemo(() => {
    const meta = entityMetadata(queryClient, entity);
    return selectEvidenceColumns(meta.fields.fields, { activeFilterIds });
  }, [activeFilterIds, entity, queryClient]);

  const sortableFields = useMemo(
    () => new Set(getSortableFields(queryClient, entity)),
    [entity, queryClient],
  );

  const input = useMemo(() => {
    const search = entityListSearch(queryClient, entity, {
      filters: drillListFilters(drill, range),
    });
    const compiled = compileEntityListInput(queryClient, entity, search, {
      pageSize: EVIDENCE_PAGE_SIZE,
      includeCount: true,
    });
    return {
      ...compiled,
      pagination: {
        pageIndex,
        pageSize: EVIDENCE_PAGE_SIZE,
      },
      ...(sort ? { sort: [sort] } : {}),
    };
  }, [drill, entity, pageIndex, queryClient, range, sort]);

  const query = useQuery({
    ...entityListFor(entity).queryOptions(input),
    placeholderData: keepPreviousData,
  });

  const items = (query.data?.items ?? []) as ReadonlyArray<
    Record<string, unknown> & { id: string; name?: string | null }
  >;
  const totalCount = query.data?.meta.totalCount ?? null;

  const pageSummary = useMemo(
    () =>
      computeEvidencePageSummary({
        pageIndex,
        pageSize: EVIDENCE_PAGE_SIZE,
        itemCount: items.length,
        totalCount,
      }),
    [items.length, pageIndex, totalCount],
  );

  const toggleColumnSort = useCallback((fieldKey: string) => {
    setPageIndex(0);
    setSort((prev) => {
      if (!prev || prev.orderBy !== fieldKey) {
        return { orderBy: fieldKey, direction: "desc" };
      }
      if (prev.direction === "desc") {
        return { orderBy: fieldKey, direction: "asc" };
      }
      return null;
    });
  }, []);

  const handleTableKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTableElement>) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable
      ) {
        return;
      }

      if (event.key === "ArrowDown" || event.key === "j") {
        event.preventDefault();
        const next = stepEvidenceRowIndex(activeRowIndex, 1, items.length);
        setActiveRowIndex(next);
        if (next !== null) rowRefs.current[next]?.focus();
      } else if (event.key === "ArrowUp" || event.key === "k") {
        event.preventDefault();
        const next = stepEvidenceRowIndex(activeRowIndex, -1, items.length);
        setActiveRowIndex(next);
        if (next !== null) rowRefs.current[next]?.focus();
      } else if (event.key === "Enter" && activeRowIndex !== null) {
        const rowEl = rowRefs.current[activeRowIndex];
        const link = rowEl?.querySelector<HTMLAnchorElement>("a[href]");
        if (link && event.target === rowEl) {
          event.preventDefault();
          link.click();
        }
      } else if (
        (event.key === "[" || event.key === "PageUp") &&
        pageSummary.hasPrev
      ) {
        event.preventDefault();
        setPageIndex((p) => Math.max(0, p - 1));
        setActiveRowIndex(0);
      } else if (
        (event.key === "]" || event.key === "PageDown") &&
        pageSummary.hasNext
      ) {
        event.preventDefault();
        setPageIndex((p) => p + 1);
        setActiveRowIndex(0);
      }
    },
    [activeRowIndex, items.length, pageSummary.hasNext, pageSummary.hasPrev],
  );

  if (query.error) {
    return (
      <p className="px-4 pb-3 text-xs text-destructive">
        Could not load matching records:{" "}
        {query.error instanceof Error ? query.error.message : "Unknown error"}
      </p>
    );
  }
  if (!query.data) {
    return <Skeleton className="mx-4 mb-3 h-[160px]" />;
  }
  if (items.length === 0) {
    return (
      <p className="px-4 pb-3 text-xs text-muted-foreground">
        No {countNoun[1]} match this slice directly.
      </p>
    );
  }

  return (
    <div className="space-y-2 px-4 pb-3">
      <div
        className={cn(
          "max-h-[340px] overflow-auto rounded-well border border-hairline bg-card",
          query.isPlaceholderData && "opacity-70 transition-opacity",
        )}
      >
        <Table aria-label="Matching records" onKeyDown={handleTableKeyDown}>
          <TableHeader className="sticky top-0 z-10 bg-card">
            <TableRow className="hover:bg-transparent">
              <TableHead className="sticky top-0 left-0 z-20 min-w-[140px] border-r border-hairline bg-card">
                Record
              </TableHead>
              {columns.map((field) => {
                const sortKey = field.display.columnId ?? field.key;
                const canSort = sortableFields.has(sortKey);
                const right = isRightAlignedEvidenceField(field);
                const active = sort?.orderBy === sortKey;
                return (
                  <TableHead
                    key={field.key}
                    aria-sort={
                      active
                        ? sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                    className={cn("bg-card", right && "text-right")}
                  >
                    {canSort ? (
                      <button
                        type="button"
                        onClick={() => toggleColumnSort(sortKey)}
                        className={cn(
                          "inline-flex items-center gap-1 font-medium hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                          right && "justify-end",
                        )}
                      >
                        <span>{field.label}</span>
                        {!active ? (
                          <SortIcon
                            aria-hidden="true"
                            className="size-3 text-muted-foreground/50"
                          />
                        ) : sort.direction === "asc" ? (
                          <SortAscendingIcon
                            aria-hidden="true"
                            className="size-3 text-foreground"
                          />
                        ) : (
                          <SortDescendingIcon
                            aria-hidden="true"
                            className="size-3 text-foreground"
                          />
                        )}
                      </button>
                    ) : (
                      field.label
                    )}
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>

          <TableBody>
            {items.map((row, idx) => {
              const isSelected = activeRowIndex === idx;
              return (
                <TableRow
                  key={row.id}
                  ref={(el) => {
                    rowRefs.current[idx] = el;
                  }}
                  tabIndex={0}
                  data-state={isSelected ? "selected" : undefined}
                  onFocus={() => setActiveRowIndex(idx)}
                  onClick={() => setActiveRowIndex(idx)}
                  className="focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                >
                  <TableCell
                    className={cn(
                      "sticky left-0 z-10 max-w-[180px] border-r border-hairline bg-card group-hover/row:bg-muted/60",
                      isSelected && "bg-[var(--row-selected)]",
                    )}
                  >
                    <EntityRefLink
                      entity={entity}
                      id={row.id}
                      name={row.name}
                    />
                  </TableCell>
                  {columns.map((field) => {
                    const right = isRightAlignedEvidenceField(field);
                    const rendered = renderCompactFieldValue(
                      queryClient,
                      entity,
                      row,
                      field,
                      { singleLine: true },
                    );
                    return (
                      <TableCell
                        key={field.key}
                        className={cn(
                          "max-w-[160px] truncate text-xs",
                          right && "text-right font-mono tabular-nums",
                        )}
                      >
                        {rendered ?? (
                          <span className="text-muted-foreground/60">—</span>
                        )}
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {/* Pagination & keyboard hint */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
        <span>
          Showing {formatCount(pageSummary.start)}–
          {formatCount(pageSummary.end)}
          {totalCount !== null
            ? ` of ${formatCount(totalCount)} ${totalCount === 1 ? countNoun[0] : countNoun[1]}`
            : ` ${countNoun[1]}`}
        </span>

        {pageSummary.hasPrev || pageSummary.hasNext ? (
          <nav
            aria-label="Evidence records pagination"
            className="flex items-center gap-1.5"
          >
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!pageSummary.hasPrev}
              onClick={() => {
                setPageIndex((p) => Math.max(0, p - 1));
                setActiveRowIndex(null);
              }}
              aria-label="Previous records page"
            >
              <ChevronLeftIcon aria-hidden="true" className="size-3" />
              Prev
            </Button>
            <span>
              {pageSummary.pageIndex + 1} / {pageSummary.pageCount}
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!pageSummary.hasNext}
              onClick={() => {
                setPageIndex((p) => p + 1);
                setActiveRowIndex(null);
              }}
              aria-label="Next records page"
            >
              Next
              <ChevronRightIcon aria-hidden="true" className="size-3" />
            </Button>
          </nav>
        ) : null}
      </div>

      <p className="text-2xs text-muted-foreground/80">
        ↑/↓ rows · Enter open · [/] page
      </p>
    </div>
  );
}

function describeFilterValue(
  spec: FilterSpec | undefined,
  value: string,
): ReactNode {
  if (value === FILTER_NONE) return "None";
  if (spec?.referenceEntity) {
    return <EntityRefLink entity={spec.referenceEntity} id={value} />;
  }
  if (spec?.kind === "boolean") return value === "true" ? "Yes" : "No";
  if (spec?.kind === "range") {
    const [from, to] = value.split("..");
    if (from && to && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
      return formatHumanDateRange(from, to);
    }
  }
  return (
    spec?.options?.find((option) => option.value === value)?.label ?? value
  );
}

/** Active drill filters as quiet chips: label plus resolved value or pill. */
function DrillFilterChips({
  queryClient,
  drill,
  range,
}: {
  queryClient: QueryClient;
  drill: PlotDrillTarget;
  range: PlotDrillRange;
}) {
  const specs = getEntityFilters(queryClient, drill.entity);
  const byId = new Map(specs.map((spec) => [spec.columnId, spec]));
  const filters = drillListFilters(drill, range);
  if (filters.length === 0) {
    return (
      <p className="px-4 pb-3 text-xs text-muted-foreground">No filters</p>
    );
  }
  return (
    <ul className="flex flex-wrap gap-1.5 px-4 pb-3">
      {filters.map((filter) => {
        const spec = byId.get(filter.id);
        const values = Array.isArray(filter.value)
          ? filter.value
          : [filter.value];
        return (
          <li
            key={filter.id}
            className="inline-flex min-h-6 items-center gap-1 rounded-chip border border-hairline bg-well px-1.5 text-xs"
          >
            <span className="text-muted-foreground">
              {(spec?.label ?? humanize(filter.id)).replace(/\s+Id$/i, "")}
            </span>
            {values.map((value) => (
              <span key={value} className="text-foreground-strong">
                {describeFilterValue(spec, value)}
              </span>
            ))}
          </li>
        );
      })}
    </ul>
  );
}
