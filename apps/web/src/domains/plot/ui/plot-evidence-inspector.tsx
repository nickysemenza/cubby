import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  PLOT_METRIC_BY_ID,
  type PlotBucket,
  type PlotDrillTarget,
  type PlotExpenseRowsInput,
  type PlotExpenseRowsMode,
  type PlotExpenseRowsSortBy,
  type PlotGranularity,
  type PlotSeriesOut,
  type PlotSeriesRequest,
  type PlotShipmentRow,
  type PlotShipmentRowsInput,
} from "@cubby/schemas/plot";
import { SUGGESTED_CATEGORY_LABEL } from "@cubby/schemas/spending-classification";
import { humanize } from "@cubby/schemas/values/text-case";
import {
  keepPreviousData,
  type QueryClient,
  useQueries,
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
import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { MatrixSlicePanel } from "~/ui/data-ink/matrix/matrix-slice-panel";
import { Picker } from "~/ui/forms/picker";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- keyboard arrow-navigable rows with rowRefs and sortable headers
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
  clipSleepEvidenceSamples,
  computeEvidencePageSummary,
  describeActiveScopeChips,
  EVIDENCE_PAGE_SIZE,
  extractCoachingEvidenceObservation,
  findRequestFiltersForSeries,
  formatShipmentExclusionReason,
  isRightAlignedEvidenceField,
  resolvePlotEvidencePlan,
  selectEvidenceColumns,
  shipmentBasisDisplay,
  SLEEP_EVIDENCE_MAX_PAGES,
  stepEvidenceRowIndex,
  type EvidencePageSummary,
  type EvidenceScopeChip,
  type PlotEvidencePlan,
  type ResolvedSeriesRequestFilters,
  type SleepEvidenceWindow,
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
  /** Full plotted window (used for cumulative-through-date and server bucket resolution). */
  windowRange?: PlotDrillRange;
  /** Plotted query granularity (used when narrowing `plot.expenseRows` by `bucketKey`). */
  granularity?: PlotGranularity;
  /** Sibling series from the same `PlotQueryOutput` request (proves reproducible `Other`). */
  siblingSeries?: readonly PlotSeriesOut[];
  /** Explicit request filters from the originating `PlotSeriesRequest`, when supplied. */
  requestFilters?: ResolvedSeriesRequestFilters;
}

/** Query output shape accepted by `usePlotEvidence().inspect`. */
export interface PlotEvidencePlottedInput {
  dateFrom: string;
  dateTo: string;
  granularity?: PlotGranularity;
  series?: readonly PlotSeriesOut[];
}

export interface PlotEvidenceInspectOptions {
  requestFilters?: ResolvedSeriesRequestFilters;
  requests?: readonly PlotSeriesRequest[];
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
 * PlotCanvas or PlotLedger target plus the plotted query output so whole-series,
 * cumulative, and reproducible `Other` drills retain full window and sibling context.
 */
export function usePlotEvidence() {
  const [selection, setSelection] = useState<PlotEvidenceSelection | null>(
    null,
  );
  const inspect = useCallback(
    (
      target: PlotInspectTarget,
      plotted: PlotEvidencePlottedInput,
      options?: PlotEvidenceInspectOptions,
    ) => {
      const windowRange = { start: plotted.dateFrom, end: plotted.dateTo };
      const siblingSeries = plotted.series?.filter(
        (candidate) => candidate.requestId === target.series.requestId,
      );
      const requestFilters =
        options?.requestFilters ??
        findRequestFiltersForSeries(options?.requests, target.series.requestId);
      setSelection({
        series: target.series,
        bucket: target.bucket,
        bucketIndex: target.bucketIndex,
        value: target.value,
        range: clampBucket(target.bucket, windowRange),
        windowRange,
        granularity: plotted.granularity,
        siblingSeries,
        requestFilters,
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
 * floating inspector with exact paged contributing rows (`plot.expenseRows`,
 * `plot.shipmentRows`, or typed entity drills), active scope, and provenance.
 */
export function PlotEvidenceInspector({
  selection,
  onClose,
  actions,
  requests,
  scopeLabel,
  children,
}: {
  selection: PlotEvidenceSelection | null;
  onClose: () => void;
  /** Host-specific verbs (e.g. Spending's "Drill into subcategories"). */
  actions?: (selection: PlotEvidenceSelection) => ReactNode;
  /** Optional originating `PlotSeriesRequest` list for exact request-filter scope propagation. */
  requests?: readonly PlotSeriesRequest[];
  /** Optional host-level scope annotation shown alongside active filter chips. */
  scopeLabel?: string;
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
            requests={requests}
            scopeLabel={scopeLabel}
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
  requests,
  scopeLabel,
}: {
  selection: PlotEvidenceSelection;
  onClose: () => void;
  actions?: ReactNode;
  requests?: readonly PlotSeriesRequest[];
  scopeLabel?: string;
}) {
  const tokens = useChartTokens();
  const { series, bucket, bucketIndex, value, range } = selection;
  const style = resolvePlotSeriesStyle(series, tokens);
  const metric = PLOT_METRIC_BY_ID.get(series.metric);

  const resolvedRequestFilters = useMemo(
    () =>
      selection.requestFilters ??
      findRequestFiltersForSeries(requests, series.requestId),
    [requests, selection.requestFilters, series.requestId],
  );

  const plan = useMemo(
    () =>
      resolvePlotEvidencePlan({
        series,
        bucket,
        range,
        windowRange: selection.windowRange,
        granularity: selection.granularity,
        siblingSeries: selection.siblingSeries,
        requestFilters: resolvedRequestFilters,
      }),
    [
      bucket,
      range,
      resolvedRequestFilters,
      selection.granularity,
      selection.siblingSeries,
      selection.windowRange,
      series,
    ],
  );

  const scopeChips = useMemo(
    () => describeActiveScopeChips(series, plan),
    [plan, series],
  );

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

  const periodText =
    plan.kind === "expense_rows" && plan.isCumulative && plan.cumulativeThrough
      ? `${formatHumanDateRange(plan.effectiveRange.start, plan.effectiveRange.end)} (cumulative through ${formatCalendarDay(plan.cumulativeThrough, "dateShort")})`
      : bucket
        ? `${bucket.label}${bucket.isPartial ? " (so far)" : ""}`
        : formatHumanDateRange(range.start, range.end);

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
          <dd className="font-mono text-xs tabular-nums">{periodText}</dd>
          <dt className="text-muted-foreground">Time basis</dt>
          <dd className="text-xs text-foreground">
            <span>{plan.timeBasis.label}</span>
            {plan.timeBasis.detail ? (
              <span className="block text-2xs text-muted-foreground">
                {plan.timeBasis.detail}
              </span>
            ) : null}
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
            These records are missing the field this chart groups by. Inspect
            the rows below to resolve them.
          </p>
        ) : null}
      </div>

      {plan.kind === "expense_rows" ? (
        <ExpenseRowsEvidence
          plan={plan}
          scopeChips={scopeChips}
          scopeLabel={scopeLabel}
          actions={actions}
        />
      ) : plan.kind === "shipment_rows" ? (
        <ShipmentRowsEvidence
          plan={plan}
          scopeChips={scopeChips}
          scopeLabel={scopeLabel}
          actions={actions}
        />
      ) : plan.kind === "health_readings" ? (
        <HealthReadingsEvidence
          plan={plan}
          series={series}
          scopeChips={scopeChips}
          scopeLabel={scopeLabel}
          actions={actions}
        />
      ) : plan.kind === "coaching_days" ? (
        <CoachingDaysEvidence
          plan={plan}
          series={series}
          scopeChips={scopeChips}
          scopeLabel={scopeLabel}
          actions={actions}
        />
      ) : plan.kind === "entity_drill" ? (
        <PlotDrillEvidence
          drill={plan.drill}
          range={plan.effectiveRange}
          countNoun={series.countNoun}
          actions={actions}
        />
      ) : (
        <SidePanelSection title="Records">
          <p className="px-4 pb-3 text-xs text-muted-foreground">
            {plan.reason}
          </p>
          {actions ? (
            <div className="flex flex-wrap gap-2 px-4 pb-3">{actions}</div>
          ) : null}
        </SidePanelSection>
      )}
    </SidePanel>
  );
}

/**
 * Inline bottom-docked variant of `PlotEvidenceInspector` built on the shared
 * `MatrixSlicePanel` primitive — pairs with any 2D matrix so clicking a cell
 * shows its underlying records directly below the grid.
 */
export function PlotEvidenceSlice({
  selection,
  onClose,
  actions,
  requests,
  scopeLabel,
  className,
}: {
  selection: PlotEvidenceSelection;
  onClose: () => void;
  actions?: ReactNode;
  requests?: readonly PlotSeriesRequest[];
  scopeLabel?: string;
  className?: string;
}) {
  const tokens = useChartTokens();
  const { series, bucket, value, range } = selection;
  const style = resolvePlotSeriesStyle(series, tokens);

  const resolvedRequestFilters = useMemo(
    () =>
      selection.requestFilters ??
      findRequestFiltersForSeries(requests, series.requestId),
    [requests, selection.requestFilters, series.requestId],
  );

  const plan = useMemo(
    () =>
      resolvePlotEvidencePlan({
        series,
        bucket,
        range,
        windowRange: selection.windowRange,
        granularity: selection.granularity,
        siblingSeries: selection.siblingSeries,
        requestFilters: resolvedRequestFilters,
      }),
    [
      bucket,
      range,
      resolvedRequestFilters,
      selection.granularity,
      selection.siblingSeries,
      selection.windowRange,
      series,
    ],
  );

  const scopeChips = useMemo(
    () => describeActiveScopeChips(series, plan),
    [plan, series],
  );

  const periodText =
    plan.kind === "expense_rows" && plan.isCumulative && plan.cumulativeThrough
      ? `${formatHumanDateRange(plan.effectiveRange.start, plan.effectiveRange.end)} (through ${formatCalendarDay(plan.cumulativeThrough, "dateShort")})`
      : bucket
        ? `${bucket.label}${bucket.isPartial ? " (so far)" : ""}`
        : formatHumanDateRange(range.start, range.end);

  return (
    <MatrixSlicePanel
      className={className}
      title={
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <ChartSwatch
            color={style.color}
            pattern={style.pattern ?? undefined}
          />
          <span className="truncate">{seriesDisplayLabel(series)}</span>
        </span>
      }
      badges={
        <>
          <Badge
            variant="secondary"
            size="sm"
            className="font-mono tabular-nums"
          >
            {formatPlotValue(value, series.unit)}
          </Badge>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {periodText}
          </span>
          <PlotSeriesRoleBadge series={series} />
        </>
      }
      onClose={onClose}
    >
      <div className="-mx-4 -mb-4">
        {plan.kind === "expense_rows" ? (
          <ExpenseRowsEvidence
            plan={plan}
            scopeChips={scopeChips}
            scopeLabel={scopeLabel}
            actions={actions}
          />
        ) : plan.kind === "shipment_rows" ? (
          <ShipmentRowsEvidence
            plan={plan}
            scopeChips={scopeChips}
            scopeLabel={scopeLabel}
            actions={actions}
          />
        ) : plan.kind === "health_readings" ? (
          <HealthReadingsEvidence
            plan={plan}
            series={series}
            scopeChips={scopeChips}
            scopeLabel={scopeLabel}
            actions={actions}
          />
        ) : plan.kind === "coaching_days" ? (
          <CoachingDaysEvidence
            plan={plan}
            series={series}
            scopeChips={scopeChips}
            scopeLabel={scopeLabel}
            actions={actions}
          />
        ) : plan.kind === "entity_drill" ? (
          <PlotDrillEvidence
            drill={plan.drill}
            range={plan.effectiveRange}
            countNoun={series.countNoun}
            actions={actions}
          />
        ) : (
          <p className="px-4 pb-4 text-xs text-muted-foreground">
            {plan.reason}
          </p>
        )}
      </div>
    </MatrixSlicePanel>
  );
}

/** Shared keyboard handler for evidence tables: ↑/↓/j/k rows, Enter open, [/]/PgUp/PgDn page. */
function useEvidenceTableKeyboard({
  itemCount,
  hasPrev,
  hasNext,
  activeRowIndex,
  setActiveRowIndex,
  onPrevPage,
  onNextPage,
}: {
  itemCount: number;
  hasPrev: boolean;
  hasNext: boolean;
  activeRowIndex: number | null;
  setActiveRowIndex: (index: number | null) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}) {
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);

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
        const next = stepEvidenceRowIndex(activeRowIndex, 1, itemCount);
        setActiveRowIndex(next);
        if (next !== null) rowRefs.current[next]?.focus();
      } else if (event.key === "ArrowUp" || event.key === "k") {
        event.preventDefault();
        const next = stepEvidenceRowIndex(activeRowIndex, -1, itemCount);
        setActiveRowIndex(next);
        if (next !== null) rowRefs.current[next]?.focus();
      } else if (event.key === "Enter" && activeRowIndex !== null) {
        const rowEl = rowRefs.current[activeRowIndex];
        const link = rowEl?.querySelector<HTMLAnchorElement>("a[href]");
        if (link && event.target === rowEl) {
          event.preventDefault();
          link.click();
        }
      } else if ((event.key === "[" || event.key === "PageUp") && hasPrev) {
        event.preventDefault();
        onPrevPage();
        setActiveRowIndex(0);
      } else if ((event.key === "]" || event.key === "PageDown") && hasNext) {
        event.preventDefault();
        onNextPage();
        setActiveRowIndex(0);
      }
    },
    [
      activeRowIndex,
      hasNext,
      hasPrev,
      itemCount,
      onNextPage,
      onPrevPage,
      setActiveRowIndex,
    ],
  );

  return { rowRefs, handleTableKeyDown };
}

function SortableColumnHead({
  label,
  active,
  direction,
  right,
  stickyLeft,
  onToggle,
}: {
  label: string;
  active: boolean;
  direction: "asc" | "desc";
  right?: boolean;
  stickyLeft?: boolean;
  onToggle: () => void;
}) {
  return (
    <TableHead
      aria-sort={
        active ? (direction === "asc" ? "ascending" : "descending") : "none"
      }
      className={cn(
        "bg-card",
        right && "text-right",
        stickyLeft && "sticky top-0 left-0 z-20 border-r border-hairline",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        className={cn(
          "inline-flex items-center gap-1 font-medium hover:text-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          right && "justify-end",
        )}
      >
        <span>{label}</span>
        {!active ? (
          <SortIcon
            aria-hidden="true"
            className="size-3 text-muted-foreground/50"
          />
        ) : direction === "asc" ? (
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
    </TableHead>
  );
}

function EvidencePaginationBar({
  pageSummary,
  totalCount,
  noun,
  onPrev,
  onNext,
}: {
  pageSummary: EvidencePageSummary;
  totalCount: number | null;
  noun: readonly [string, string];
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
        <span>
          Showing {formatCount(pageSummary.start)}–
          {formatCount(pageSummary.end)}
          {totalCount !== null
            ? ` of ${formatCount(totalCount)} ${totalCount === 1 ? noun[0] : noun[1]}`
            : ` ${noun[1]}`}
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
              onClick={onPrev}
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
              onClick={onNext}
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
    </>
  );
}

function ActiveScopeChipList({
  chips,
  scopeLabel,
}: {
  chips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
}) {
  if (chips.length === 0 && !scopeLabel) {
    return (
      <p className="px-4 pb-3 text-xs text-muted-foreground">
        Full household window
      </p>
    );
  }
  return (
    <ul className="flex flex-wrap gap-1.5 px-4 pb-3">
      {scopeLabel ? (
        <li className="inline-flex min-h-6 items-center gap-1 rounded-chip border border-hairline bg-well px-1.5 text-xs">
          <span className="text-muted-foreground">Scope</span>
          <span className="text-foreground-strong">{scopeLabel}</span>
        </li>
      ) : null}
      {chips.map((chip) => (
        <li
          key={chip.key}
          className="inline-flex min-h-6 items-center gap-1 rounded-chip border border-hairline bg-well px-1.5 text-xs"
        >
          <span className="text-muted-foreground">{chip.label}</span>
          <span className="text-foreground-strong">
            {chip.entityRef ? (
              <EntityRefLink
                entity={chip.entityRef.entity}
                id={chip.entityRef.id}
                name={chip.value !== chip.entityRef.id ? chip.value : undefined}
              />
            ) : (
              chip.value
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

type HealthReadingsPlan = Extract<
  PlotEvidencePlan,
  { kind: "health_readings" }
>;
type CoachingDaysPlan = Extract<PlotEvidencePlan, { kind: "coaching_days" }>;

function formatSleepIntervalDuration(startIso: string, endIso: string): string {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return "—";
  }
  const totalMinutes = Math.round((endMs - startMs) / 60_000);
  if (endMs > startMs && totalMinutes === 0) {
    return "< 1 min";
  }
  if (totalMinutes < 60) {
    return `${formatCount(totalMinutes)} min`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins === 0
    ? `${formatCount(hours)}h`
    : `${formatCount(hours)}h ${formatCount(mins)}m`;
}

type SleepReadingsPlan = HealthReadingsPlan & {
  metric: "health.sleep_duration" | "health.sleep_stages";
  sleepWindow: SleepEvidenceWindow;
};

function SleepReadingsEvidence({
  plan,
  series,
  scopeChips,
  scopeLabel,
  actions,
}: {
  plan: SleepReadingsPlan;
  series: PlotSeriesOut;
  scopeChips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
  actions?: ReactNode;
}) {
  const planKey = JSON.stringify({
    input: plan.input,
    sleepWindow: plan.sleepWindow,
    sleepStageKey: plan.sleepStageKey,
  });
  const [cursorState, setCursorState] = useState<{
    planKey: string;
    cursors: Array<string | undefined>;
  }>(() => ({ planKey, cursors: [undefined] }));
  const cursors =
    cursorState.planKey === planKey ? cursorState.cursors : [undefined];
  const [localPageIndex, setLocalPageIndex] = useState(0);
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);

  useEffect(() => {
    setLocalPageIndex(0);
    setActiveRowIndex(null);
  }, [planKey]);

  const pageQueries = useQueries({
    queries: cursors.map((cursor) =>
      health.browse.queryOptions({
        ...plan.input,
        ...(cursor ? { cursor } : {}),
      }),
    ),
  });

  const firstError = pageQueries.find((q) => q.error)?.error ?? null;
  const lastQuery = pageQueries.at(-1);
  const lastNextCursor = lastQuery?.data?.nextCursor ?? null;
  const hasRepeatedCursor =
    lastNextCursor !== null && cursors.includes(lastNextCursor);
  const isTruncated =
    lastNextCursor !== null &&
    (cursors.length >= SLEEP_EVIDENCE_MAX_PAGES || hasRepeatedCursor);
  const needsNextPage = !firstError && lastNextCursor !== null && !isTruncated;
  const isLoading =
    !firstError &&
    !isTruncated &&
    (pageQueries.some((q) => q.isPending && !q.data) || needsNextPage);

  useEffect(() => {
    if (!needsNextPage || !lastNextCursor) return;
    setCursorState((prev) => {
      const current = prev.planKey === planKey ? prev.cursors : [undefined];
      if (
        current.length >= SLEEP_EVIDENCE_MAX_PAGES ||
        current.includes(lastNextCursor)
      ) {
        return prev;
      }
      return { planKey, cursors: [...current, lastNextCursor] };
    });
  }, [lastNextCursor, needsNextPage, planKey]);

  const resolvedSleepRows = useMemo(() => {
    if (isLoading || firstError || isTruncated) return [];
    const allSamples = pageQueries.flatMap((q) => q.data?.samples ?? []);
    return clipSleepEvidenceSamples(allSamples, {
      window: plan.sleepWindow,
      metric: plan.metric,
      sleepStageKey: plan.sleepStageKey,
    });
  }, [
    firstError,
    isLoading,
    isTruncated,
    pageQueries,
    plan.metric,
    plan.sleepStageKey,
    plan.sleepWindow,
  ]);

  const sleepPageStart = localPageIndex * EVIDENCE_PAGE_SIZE;
  const visibleSleepRows = resolvedSleepRows.slice(
    sleepPageStart,
    sleepPageStart + EVIDENCE_PAGE_SIZE,
  );
  const totalCount = resolvedSleepRows.length;
  const pageSummary: EvidencePageSummary = computeEvidencePageSummary({
    pageIndex: localPageIndex,
    pageSize: EVIDENCE_PAGE_SIZE,
    itemCount: visibleSleepRows.length,
    totalCount,
  });

  const handlePrev = () => {
    setLocalPageIndex((prev) => Math.max(0, prev - 1));
  };

  const handleNext = () => {
    if (!pageSummary.hasNext) return;
    setLocalPageIndex((prev) => prev + 1);
  };

  const { rowRefs, handleTableKeyDown } = useEvidenceTableKeyboard({
    itemCount: visibleSleepRows.length,
    hasPrev: pageSummary.hasPrev,
    hasNext: pageSummary.hasNext,
    activeRowIndex,
    setActiveRowIndex,
    onPrevPage: handlePrev,
    onNextPage: handleNext,
  });

  return (
    <>
      <SidePanelSection title="Active scope">
        <ActiveScopeChipList chips={scopeChips} scopeLabel={scopeLabel} />
      </SidePanelSection>

      <SidePanelSection title="Health readings">
        <div className="space-y-2.5 px-4 pb-3">
          {isLoading ? (
            <div className="space-y-1.5">
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
            </div>
          ) : firstError ? (
            <p className="text-xs text-destructive" role="alert">
              Could not load synced health readings. Verify health access for
              this member.
            </p>
          ) : isTruncated ? (
            <output className="block text-xs text-muted-foreground">
              This period exceeds the{" "}
              {formatCount(SLEEP_EVIDENCE_MAX_PAGES * plan.input.limit)}
              -interval evidence limit, so overlapping sleep stages cannot be
              reconciled exactly. Narrow the date range or select a single
              bucket to inspect exact sleep intervals.
            </output>
          ) : visibleSleepRows.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No synced {plan.typeLabel.toLowerCase()} readings match this
              period.
            </p>
          ) : (
            <>
              <div className="max-h-72 overflow-auto rounded-well border border-hairline">
                <Table onKeyDown={handleTableKeyDown}>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="bg-card">Interval</TableHead>
                      <TableHead className="bg-card text-right">
                        Stage & duration
                      </TableHead>
                      <TableHead className="bg-card">Source</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleSleepRows.map((row, rowIdx) => {
                      const isActive = activeRowIndex === rowIdx;
                      const sourceLabel =
                        row.sources.length > 0
                          ? row.sources.join(", ")
                          : "HealthKit";
                      return (
                        <TableRow
                          key={row.key}
                          ref={(el) => {
                            rowRefs.current[rowIdx] = el;
                          }}
                          tabIndex={0}
                          onFocus={() => setActiveRowIndex(rowIdx)}
                          className={cn(
                            "text-xs focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
                            isActive && "bg-well/70",
                          )}
                        >
                          <TableCell className="font-mono text-2xs tabular-nums">
                            <span>
                              {formatInstant(row.clippedStart, "monthDayTime")}
                            </span>
                            <span className="block text-muted-foreground">
                              → {formatInstant(row.clippedEnd, "clock")}
                            </span>
                            {row.isMergedOverlap ? (
                              <span className="block text-2xs text-muted-foreground">
                                Unioned {formatCount(row.samples.length)}{" "}
                                overlapping intervals
                              </span>
                            ) : row.isClipped && row.isOverlapTrimmed ? (
                              <span className="block text-2xs text-muted-foreground">
                                Clipped & resolved from{" "}
                                {formatInstant(row.sample.start, "clock")}–
                                {formatInstant(row.sample.end, "clock")}
                              </span>
                            ) : row.isClipped ? (
                              <span className="block text-2xs text-muted-foreground">
                                Clipped from{" "}
                                {formatInstant(row.sample.start, "clock")}–
                                {formatInstant(row.sample.end, "clock")}
                              </span>
                            ) : row.isOverlapTrimmed ? (
                              <span className="block text-2xs text-muted-foreground">
                                Resolved from{" "}
                                {formatInstant(row.sample.start, "clock")}–
                                {formatInstant(row.sample.end, "clock")}
                              </span>
                            ) : null}
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums">
                            <span className="text-foreground-strong">
                              {formatSleepIntervalDuration(
                                row.clippedStart,
                                row.clippedEnd,
                              )}
                            </span>
                            <span className="block text-2xs text-muted-foreground">
                              {humanize(row.stage)}
                              {!row.isMergedOverlap &&
                              (row.isClipped || row.isOverlapTrimmed)
                                ? ` · of ${formatSleepIntervalDuration(row.sample.start, row.sample.end)}`
                                : ""}
                            </span>
                          </TableCell>
                          <TableCell
                            className="max-w-[140px] truncate text-2xs text-muted-foreground"
                            title={sourceLabel}
                          >
                            {sourceLabel}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
              <EvidencePaginationBar
                pageSummary={pageSummary}
                totalCount={totalCount}
                noun={series.countNoun}
                onPrev={handlePrev}
                onNext={handleNext}
              />
            </>
          )}
          {actions ? (
            <div className="flex flex-wrap gap-2">{actions}</div>
          ) : null}
        </div>
      </SidePanelSection>
    </>
  );
}

function StandardHealthReadingsEvidence({
  plan,
  series,
  scopeChips,
  scopeLabel,
  actions,
}: {
  plan: HealthReadingsPlan;
  series: PlotSeriesOut;
  scopeChips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
  actions?: ReactNode;
}) {
  const planKey = JSON.stringify({
    input: plan.input,
  });
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([
    undefined,
  ]);
  const [pageIndex, setPageIndex] = useState(0);
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);

  useEffect(() => {
    setCursorStack([undefined]);
    setPageIndex(0);
    setActiveRowIndex(null);
  }, [planKey]);

  const currentCursor = cursorStack[pageIndex];
  const query = useQuery({
    ...health.browse.queryOptions({
      ...plan.input,
      ...(currentCursor ? { cursor: currentCursor } : {}),
    }),
    placeholderData: keepPreviousData,
  });

  const rawSamples = query.data?.samples ?? [];
  const nextCursor = query.data?.nextCursor ?? null;
  const totalCount = nextCursor
    ? null
    : pageIndex * plan.input.limit + rawSamples.length;

  const pageSummary: EvidencePageSummary = computeEvidencePageSummary({
    pageIndex,
    pageSize: plan.input.limit,
    itemCount: rawSamples.length,
    totalCount,
  });
  const hasPrev = pageSummary.hasPrev;
  const hasNext = Boolean(nextCursor);

  const handlePrev = useCallback(() => {
    setPageIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const handleNext = useCallback(() => {
    if (!nextCursor) return;
    setCursorStack((prev) => {
      const next = prev.slice(0, pageIndex + 1);
      next.push(nextCursor);
      return next;
    });
    setPageIndex((prev) => prev + 1);
  }, [nextCursor, pageIndex]);

  const { rowRefs, handleTableKeyDown } = useEvidenceTableKeyboard({
    itemCount: rawSamples.length,
    hasPrev,
    hasNext,
    activeRowIndex,
    setActiveRowIndex,
    onPrevPage: handlePrev,
    onNextPage: handleNext,
  });

  return (
    <>
      <SidePanelSection title="Active scope">
        <ActiveScopeChipList chips={scopeChips} scopeLabel={scopeLabel} />
      </SidePanelSection>

      <SidePanelSection title="Health readings">
        <div className="space-y-2.5 px-4 pb-3">
          {query.isPending && !query.data ? (
            <div className="space-y-1.5">
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
            </div>
          ) : query.error ? (
            <p className="text-xs text-destructive" role="alert">
              Could not load synced health readings. Verify health access for
              this member.
            </p>
          ) : rawSamples.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No synced {plan.typeLabel.toLowerCase()} readings match this
              period.
            </p>
          ) : (
            <>
              <div className="max-h-72 overflow-auto rounded-well border border-hairline">
                <Table onKeyDown={handleTableKeyDown}>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="bg-card">Recorded</TableHead>
                      <TableHead className="bg-card text-right">
                        Reading
                      </TableHead>
                      <TableHead className="bg-card">Source</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rawSamples.map((sample, rowIdx) => {
                      const isActive = activeRowIndex === rowIdx;
                      return (
                        <TableRow
                          key={sample.uuid}
                          ref={(el) => {
                            rowRefs.current[rowIdx] = el;
                          }}
                          tabIndex={0}
                          onFocus={() => setActiveRowIndex(rowIdx)}
                          className={cn(
                            "text-xs focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
                            isActive && "bg-well/70",
                          )}
                        >
                          <TableCell className="font-mono text-2xs tabular-nums">
                            {formatInstant(sample.start, "dateShortTime")}
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums">
                            {sample.value !== null ? (
                              <span className="text-foreground-strong">
                                {formatCount(sample.value, 2)}
                                {sample.unit ? ` ${sample.unit}` : ""}
                              </span>
                            ) : (
                              "—"
                            )}
                          </TableCell>
                          <TableCell className="max-w-[140px] truncate text-2xs text-muted-foreground">
                            {sample.source || "HealthKit"}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
              <EvidencePaginationBar
                pageSummary={{
                  ...pageSummary,
                  hasPrev,
                  hasNext,
                }}
                totalCount={totalCount}
                noun={series.countNoun}
                onPrev={handlePrev}
                onNext={handleNext}
              />
            </>
          )}
          {actions ? (
            <div className="flex flex-wrap gap-2">{actions}</div>
          ) : null}
        </div>
      </SidePanelSection>
    </>
  );
}

function HealthReadingsEvidence({
  plan,
  series,
  scopeChips,
  scopeLabel,
  actions,
}: {
  plan: HealthReadingsPlan;
  series: PlotSeriesOut;
  scopeChips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
  actions?: ReactNode;
}) {
  if (
    plan.sleepWindow !== null &&
    (plan.metric === "health.sleep_duration" ||
      plan.metric === "health.sleep_stages")
  ) {
    return (
      <SleepReadingsEvidence
        plan={plan as SleepReadingsPlan}
        series={series}
        scopeChips={scopeChips}
        scopeLabel={scopeLabel}
        actions={actions}
      />
    );
  }
  return (
    <StandardHealthReadingsEvidence
      plan={plan}
      series={series}
      scopeChips={scopeChips}
      scopeLabel={scopeLabel}
      actions={actions}
    />
  );
}

function CoachingDaysEvidence({
  plan,
  series,
  scopeChips,
  scopeLabel,
  actions,
}: {
  plan: CoachingDaysPlan;
  series: PlotSeriesOut;
  scopeChips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
  actions?: ReactNode;
}) {
  const planKey = `${JSON.stringify(plan.input)}:${plan.effectiveRange.start}:${plan.effectiveRange.end}`;
  const [pageIndex, setPageIndex] = useState(0);
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);

  useEffect(() => {
    setPageIndex(0);
    setActiveRowIndex(null);
  }, [planKey]);

  const query = useQuery({
    ...coaching.getOverview.queryOptions(plan.input),
    placeholderData: keepPreviousData,
  });

  const rows = useMemo(() => {
    const all = query.data?.series ?? [];
    return all
      .filter(
        (day) =>
          day.date >= plan.effectiveRange.start &&
          day.date <= plan.effectiveRange.end,
      )
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [plan.effectiveRange.end, plan.effectiveRange.start, query.data?.series]);

  const pageStart = pageIndex * EVIDENCE_PAGE_SIZE;
  const pageRows = rows.slice(pageStart, pageStart + EVIDENCE_PAGE_SIZE);
  const pageSummary = computeEvidencePageSummary({
    pageIndex,
    pageSize: EVIDENCE_PAGE_SIZE,
    itemCount: pageRows.length,
    totalCount: rows.length,
  });

  const handlePrev = useCallback(() => {
    setPageIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const handleNext = useCallback(() => {
    setPageIndex((prev) =>
      (prev + 1) * EVIDENCE_PAGE_SIZE < rows.length ? prev + 1 : prev,
    );
  }, [rows.length]);

  const { rowRefs, handleTableKeyDown } = useEvidenceTableKeyboard({
    itemCount: pageRows.length,
    hasPrev: pageSummary.hasPrev,
    hasNext: pageSummary.hasNext,
    activeRowIndex,
    setActiveRowIndex,
    onPrevPage: handlePrev,
    onNextPage: handleNext,
  });

  return (
    <>
      <SidePanelSection title="Active scope">
        <ActiveScopeChipList chips={scopeChips} scopeLabel={scopeLabel} />
      </SidePanelSection>

      <SidePanelSection title="Coaching observations">
        <div className="space-y-2.5 px-4 pb-3">
          {query.isPending && !query.data ? (
            <div className="space-y-1.5">
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-full" />
            </div>
          ) : query.error ? (
            <p className="text-xs text-destructive" role="alert">
              Could not load coaching daily observations. Verify health access
              for this member.
            </p>
          ) : rows.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No coaching observations recorded in this period.
            </p>
          ) : (
            <>
              <div className="max-h-72 overflow-auto rounded-well border border-hairline">
                <Table onKeyDown={handleTableKeyDown}>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="bg-card">Day</TableHead>
                      <TableHead className="bg-card text-right">
                        Observed
                      </TableHead>
                      <TableHead className="bg-card">Source</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pageRows.map((day, rowIdx) => {
                      const obs = extractCoachingEvidenceObservation(
                        plan.metric,
                        day,
                      );
                      const isActive = activeRowIndex === rowIdx;
                      return (
                        <TableRow
                          key={day.date}
                          ref={(el) => {
                            rowRefs.current[rowIdx] = el;
                          }}
                          tabIndex={0}
                          onFocus={() => setActiveRowIndex(rowIdx)}
                          className={cn(
                            "text-xs focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
                            isActive && "bg-well/70",
                          )}
                        >
                          <TableCell className="font-mono text-2xs tabular-nums">
                            {formatCalendarDay(day.date, "dateShort")}
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums">
                            <span className="text-foreground-strong">
                              {obs.value !== null
                                ? formatPlotValue(obs.value, series.unit)
                                : "—"}
                            </span>
                          </TableCell>
                          <TableCell className="text-2xs text-muted-foreground">
                            <span>{obs.provenance}</span>
                            {obs.excludedReason ? (
                              <span className="block text-warning-ink">
                                {obs.excludedReason}
                              </span>
                            ) : null}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
              <EvidencePaginationBar
                pageSummary={pageSummary}
                totalCount={rows.length}
                noun={series.countNoun}
                onPrev={handlePrev}
                onNext={handleNext}
              />
            </>
          )}
          {actions ? (
            <div className="flex flex-wrap gap-2">{actions}</div>
          ) : null}
        </div>
      </SidePanelSection>
    </>
  );
}

type ExpenseRowsPlan = Extract<PlotEvidencePlan, { kind: "expense_rows" }>;

function ExpenseRowsEvidence({
  plan,
  scopeChips,
  scopeLabel,
  actions,
}: {
  plan: ExpenseRowsPlan;
  scopeChips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
  actions?: ReactNode;
}) {
  const [mode, setMode] = useState<PlotExpenseRowsMode>("contributions");
  const [page, setPage] = useState(1);
  const [sortBy, setSortBy] = useState<PlotExpenseRowsSortBy>("date");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);

  const sliceKey = useMemo(() => JSON.stringify(plan.input), [plan.input]);
  useEffect(() => {
    setPage(1);
    setSortBy("date");
    setSortDirection("desc");
    setActiveRowIndex(null);
  }, [sliceKey]);

  const queryInput: PlotExpenseRowsInput = useMemo(
    () => ({
      ...plan.input,
      mode,
      page,
      pageSize: EVIDENCE_PAGE_SIZE,
      sortBy,
      sortDirection,
    }),
    [mode, page, plan.input, sortBy, sortDirection],
  );

  const query = useQuery({
    ...plot.expenseRows.queryOptions(queryInput),
    placeholderData: keepPreviousData,
  });

  const data = query.data;
  const rows = data?.rows;
  const rowList = rows ?? [];
  const totalRows = data?.totalRows ?? null;
  const pageSummary = useMemo(
    () =>
      computeEvidencePageSummary({
        pageIndex: page - 1,
        pageSize: EVIDENCE_PAGE_SIZE,
        itemCount: rows?.length ?? 0,
        totalCount: totalRows,
      }),
    [page, rows?.length, totalRows],
  );

  const toggleSort = useCallback((field: PlotExpenseRowsSortBy) => {
    setPage(1);
    setActiveRowIndex(null);
    setSortBy((prev) => {
      if (prev === field) {
        setSortDirection((dir) => (dir === "desc" ? "asc" : "desc"));
        return prev;
      }
      setSortDirection(field === "name" ? "asc" : "desc");
      return field;
    });
  }, []);

  const handlePrevPage = useCallback(() => {
    setPage((p) => Math.max(1, p - 1));
    setActiveRowIndex(null);
  }, []);
  const handleNextPage = useCallback(() => {
    setPage((p) => p + 1);
    setActiveRowIndex(null);
  }, []);

  const { rowRefs, handleTableKeyDown } = useEvidenceTableKeyboard({
    itemCount: rowList.length,
    hasPrev: pageSummary.hasPrev,
    hasNext: pageSummary.hasNext,
    activeRowIndex,
    setActiveRowIndex,
    onPrevPage: handlePrevPage,
    onNextPage: handleNextPage,
  });

  const showProjectColumn = useMemo(
    () =>
      Boolean(plan.scopeFilters?.project) ||
      (plan.input.path?.some((seg) => seg.dimension === "project") ?? false) ||
      (rows?.some((row) => Boolean(row.projectShortcode || row.projectName)) ??
        false),
    [plan.input.path, plan.scopeFilters?.project, rows],
  );

  const countNoun: readonly [string, string] =
    mode === "contributions"
      ? ["contribution", "contributions"]
      : ["expense", "expenses"];

  return (
    <>
      <SidePanelSection title="Active scope">
        <ActiveScopeChipList chips={scopeChips} scopeLabel={scopeLabel} />
      </SidePanelSection>

      <SidePanelSection title="Exact contributing rows">
        <div className="space-y-2.5 px-4 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Picker
              mode="segmented"
              compact
              label="Row granularity"
              value={mode}
              onValueChange={(next) => {
                if (next === "contributions" || next === "expenses") {
                  setMode(next);
                  setPage(1);
                  setActiveRowIndex(null);
                }
              }}
              options={[
                {
                  value: "contributions",
                  label: data
                    ? `Contributions (${formatCount(data.contributingRowCount)})`
                    : "Contributions",
                },
                {
                  value: "expenses",
                  label: data
                    ? `Distinct expenses (${formatCount(data.distinctExpenseCount)})`
                    : "Distinct expenses",
                },
              ]}
            />
          </div>

          {data ? (
            <div className="grid grid-cols-2 gap-2 rounded-well border border-hairline bg-well/60 px-3 py-2 text-xs">
              <div>
                <div className="text-2xs text-muted-foreground">
                  Allocated (
                  {plan.input.metric === "expense.spending_gross"
                    ? "gross"
                    : plan.input.metric === "expense.spending_credits"
                      ? "credits"
                      : "net"}
                  )
                </div>
                <div className="font-mono font-medium text-foreground-strong tabular-nums">
                  {formatPlotValue(
                    data.summary.metricTotalCents ??
                      data.summary.allocatedNetCents,
                    "currency_cents",
                  )}
                </div>
                {data.summary.allocatedGrossCents > 0 &&
                data.summary.allocatedCreditsCents > 0 ? (
                  <div className="text-2xs text-muted-foreground tabular-nums">
                    Gross{" "}
                    {formatPlotValue(
                      data.summary.allocatedGrossCents,
                      "currency_cents",
                    )}{" "}
                    · Credits −
                    {formatPlotValue(
                      data.summary.allocatedCreditsCents,
                      "currency_cents",
                    )}
                  </div>
                ) : null}
              </div>
              <div>
                <div className="text-2xs text-muted-foreground">
                  Full receipts ({formatCount(data.distinctExpenseCount)}{" "}
                  {data.distinctExpenseCount === 1 ? "parent" : "parents"})
                </div>
                <div className="font-mono font-medium text-foreground-strong tabular-nums">
                  {formatPlotValue(
                    data.summary.receiptTotalCents,
                    "currency_cents",
                  )}
                </div>
                {data.summary.unpricedExpenseCount > 0 ? (
                  <div className="text-2xs text-muted-foreground tabular-nums">
                    {formatCount(data.summary.unpricedExpenseCount)} unpriced
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {data?.explanation ? (
            <p className="text-xs text-muted-foreground">{data.explanation}</p>
          ) : null}

          {query.error ? (
            <p className="text-xs text-destructive">
              Could not load contributing expenses:{" "}
              {query.error instanceof Error
                ? query.error.message
                : "Unknown error"}
            </p>
          ) : !data ? (
            <Skeleton className="h-[180px]" />
          ) : rowList.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No expense contributions match this slice.
            </p>
          ) : (
            <>
              <div
                className={cn(
                  "max-h-[340px] overflow-auto rounded-well border border-hairline bg-card",
                  query.isPlaceholderData && "opacity-70 transition-opacity",
                )}
              >
                <Table
                  aria-label="Contributing expense rows"
                  onKeyDown={handleTableKeyDown}
                >
                  <TableHeader className="sticky top-0 z-10 bg-card">
                    <TableRow className="hover:bg-transparent">
                      <SortableColumnHead
                        label="Expense"
                        active={sortBy === "name"}
                        direction={sortDirection}
                        stickyLeft
                        onToggle={() => toggleSort("name")}
                      />
                      <SortableColumnHead
                        label="Date"
                        active={sortBy === "date"}
                        direction={sortDirection}
                        onToggle={() => toggleSort("date")}
                      />
                      <SortableColumnHead
                        label="Allocated"
                        active={sortBy === "allocatedCents"}
                        direction={sortDirection}
                        right
                        onToggle={() => toggleSort("allocatedCents")}
                      />
                      <SortableColumnHead
                        label="Receipt"
                        active={sortBy === "receiptCents"}
                        direction={sortDirection}
                        right
                        onToggle={() => toggleSort("receiptCents")}
                      />
                      <TableHead className="bg-card">Category</TableHead>
                      <TableHead className="bg-card">Vendor</TableHead>
                      {showProjectColumn ? (
                        <TableHead className="bg-card">Project</TableHead>
                      ) : null}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rowList.map((row, idx) => {
                      const isSelected = activeRowIndex === idx;
                      const rowKey = `${row.expenseId}:${row.spendingCategoryShortcode ?? ""}:${row.projectShortcode ?? ""}:${row.basis ?? ""}:${idx}`;
                      return (
                        <TableRow
                          key={rowKey}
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
                            <div className="flex flex-col gap-0.5">
                              <EntityRefLink
                                entity="expense"
                                id={row.expenseShortcode}
                                name={row.expenseName}
                              />
                              {row.future ||
                              row.incomplete ||
                              (mode === "expenses" &&
                                row.contributionCount > 1) ? (
                                <div className="flex flex-wrap gap-1">
                                  {row.future ? (
                                    <Badge variant="secondary" size="xs">
                                      Planned
                                    </Badge>
                                  ) : null}
                                  {row.incomplete ? (
                                    <Badge variant="warning" size="xs">
                                      Incomplete
                                    </Badge>
                                  ) : null}
                                  {mode === "expenses" &&
                                  row.contributionCount > 1 ? (
                                    <Badge variant="secondary" size="xs">
                                      {formatCount(row.contributionCount)}{" "}
                                      shares
                                    </Badge>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-xs whitespace-nowrap tabular-nums">
                            {row.date
                              ? formatCalendarDay(row.date, "dateShort")
                              : "—"}
                          </TableCell>
                          <TableCell
                            className={cn(
                              "text-right font-mono text-xs whitespace-nowrap tabular-nums",
                              row.allocatedCents < 0
                                ? "text-positive"
                                : "text-foreground-strong",
                            )}
                          >
                            {formatPlotValue(
                              row.allocatedCents,
                              "currency_cents",
                            )}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                            {row.receiptCents !== null
                              ? formatPlotValue(
                                  row.receiptCents,
                                  "currency_cents",
                                )
                              : "Unpriced"}
                          </TableCell>
                          <TableCell className="max-w-[150px] truncate text-xs">
                            {row.spendingCategoryShortcode ? (
                              <EntityRefLink
                                entity="spendingCategory"
                                id={row.spendingCategoryShortcode}
                                name={row.spendingCategoryName}
                              />
                            ) : row.spendingCategoryName ? (
                              row.spendingCategoryName
                            ) : (
                              <span className="text-muted-foreground/60">
                                —
                              </span>
                            )}
                            {row.suggested ? (
                              <Badge
                                variant="outline"
                                size="xs"
                                className="ml-1"
                              >
                                {SUGGESTED_CATEGORY_LABEL}
                              </Badge>
                            ) : null}
                          </TableCell>
                          <TableCell className="max-w-[150px] truncate text-xs">
                            {row.vendorShortcode ? (
                              <EntityRefLink
                                entity="vendor"
                                id={row.vendorShortcode}
                                name={row.vendorName}
                              />
                            ) : row.vendorName ? (
                              row.vendorName
                            ) : (
                              <span className="text-muted-foreground/60">
                                —
                              </span>
                            )}
                          </TableCell>
                          {showProjectColumn ? (
                            <TableCell className="max-w-[150px] truncate text-xs">
                              {row.projectShortcode ? (
                                <EntityRefLink
                                  entity="project"
                                  id={row.projectShortcode}
                                  name={row.projectName}
                                />
                              ) : row.projectName ? (
                                row.projectName
                              ) : (
                                <span className="text-muted-foreground/60">
                                  —
                                </span>
                              )}
                            </TableCell>
                          ) : null}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>

              <EvidencePaginationBar
                pageSummary={pageSummary}
                totalCount={totalRows}
                noun={countNoun}
                onPrev={handlePrevPage}
                onNext={handleNextPage}
              />
            </>
          )}
        </div>
      </SidePanelSection>

      <div className="space-y-2 border-t border-border px-4 py-3">
        {plan.drill ? (
          <DrillActionLinks
            drill={plan.drill}
            range={plan.effectiveRange}
            actions={actions}
          />
        ) : (
          <>
            {plan.listUnavailableReason && !data?.explanation ? (
              <p className="text-xs text-muted-foreground">
                {plan.listUnavailableReason}
              </p>
            ) : null}
            {actions ? (
              <div className="flex flex-wrap gap-2">{actions}</div>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}

type ShipmentRowsPlan = Extract<PlotEvidencePlan, { kind: "shipment_rows" }>;
type ShipmentSortBy = PlotShipmentRowsInput["sortBy"];
type ShipmentInclusion = PlotShipmentRowsInput["inclusion"];
type ShipmentExclusionReason = NonNullable<
  PlotShipmentRowsInput["exclusionReason"]
>;

function renderShipmentStartCell(
  row: PlotShipmentRow,
  basis: ShipmentRowsPlan["basis"],
): string {
  if (basis === "order") {
    return row.orderDate ? formatCalendarDay(row.orderDate, "dateShort") : "—";
  }
  if (basis === "notice") {
    if (!row.dispatchDate) return "—";
    const suffix =
      row.dispatchTimeBasis === "notification_received"
        ? " · notice"
        : row.dispatchSourceKind === "carrier_possession"
          ? " · scan"
          : "";
    return `${formatCalendarDay(row.dispatchDate, "dateShort")}${suffix}`;
  }
  return row.carrierScanDate
    ? formatCalendarDay(row.carrierScanDate, "dateShort")
    : "—";
}

function ShipmentRowsEvidence({
  plan,
  scopeChips,
  scopeLabel,
  actions,
}: {
  plan: ShipmentRowsPlan;
  scopeChips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
  actions?: ReactNode;
}) {
  const [inclusion, setInclusion] = useState<ShipmentInclusion>("all");
  const [exclusionReason, setExclusionReason] = useState<
    ShipmentExclusionReason | undefined
  >(undefined);
  const [sortBy, setSortBy] = useState<ShipmentSortBy>("date");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);

  const sliceKey = useMemo(() => JSON.stringify(plan.input), [plan.input]);
  useEffect(() => {
    setInclusion("all");
    setExclusionReason(undefined);
    setSortBy("date");
    setSortDir("desc");
    setPage(1);
    setActiveRowIndex(null);
  }, [sliceKey]);

  const queryInput: PlotShipmentRowsInput = useMemo(
    () => ({
      ...plan.input,
      inclusion,
      ...(exclusionReason ? { exclusionReason } : {}),
      sortBy,
      sortDir,
      page,
      pageSize: EVIDENCE_PAGE_SIZE,
    }),
    [exclusionReason, inclusion, page, plan.input, sortBy, sortDir],
  );

  const query = useQuery({
    ...plot.shipmentRows.queryOptions(queryInput),
    placeholderData: keepPreviousData,
  });

  const data = query.data;
  const rows = data?.rows ?? [];
  const totalCount = data?.filteredTotal ?? null;
  const basisMeta = shipmentBasisDisplay(plan.basis);

  const pageSummary = useMemo(
    () =>
      computeEvidencePageSummary({
        pageIndex: page - 1,
        pageSize: EVIDENCE_PAGE_SIZE,
        itemCount: rows.length,
        totalCount,
      }),
    [page, rows.length, totalCount],
  );

  const toggleSort = useCallback((field: ShipmentSortBy) => {
    setPage(1);
    setActiveRowIndex(null);
    setSortBy((prev) => {
      if (prev === field) {
        setSortDir((dir) => (dir === "desc" ? "asc" : "desc"));
        return prev;
      }
      setSortDir(field === "date" || field === "elapsed" ? "desc" : "asc");
      return field;
    });
  }, []);

  const handlePrevPage = useCallback(() => {
    setPage((p) => Math.max(1, p - 1));
    setActiveRowIndex(null);
  }, []);
  const handleNextPage = useCallback(() => {
    setPage((p) => p + 1);
    setActiveRowIndex(null);
  }, []);

  const { rowRefs, handleTableKeyDown } = useEvidenceTableKeyboard({
    itemCount: rows.length,
    hasPrev: pageSummary.hasPrev,
    hasNext: pageSummary.hasNext,
    activeRowIndex,
    setActiveRowIndex,
    onPrevPage: handlePrevPage,
    onNextPage: handleNextPage,
  });

  const coverageRatio =
    data && data.totalCohort > 0 ? data.eligibleCount / data.totalCohort : null;

  return (
    <>
      <SidePanelSection title="Active scope">
        <ActiveScopeChipList chips={scopeChips} scopeLabel={scopeLabel} />
      </SidePanelSection>

      <SidePanelSection
        title={`Contributing shipments · ${basisMeta.shortLabel}`}
      >
        <div className="space-y-2.5 px-4 pb-3">
          {data ? (
            <div className="grid grid-cols-2 gap-2 rounded-well border border-hairline bg-well/60 px-3 py-2 text-xs">
              <div>
                <div className="text-2xs text-muted-foreground">
                  Delivery cohort coverage
                </div>
                <div className="font-mono font-medium text-foreground-strong tabular-nums">
                  {formatCount(data.eligibleCount)} /{" "}
                  {formatCount(data.totalCohort)} measured
                </div>
                <div className="text-2xs text-muted-foreground tabular-nums">
                  {coverageRatio !== null
                    ? `${formatPercent(coverageRatio, { maximumFractionDigits: 1 })} eligible`
                    : "No delivered packages"}
                  {data.excludedCount > 0
                    ? ` · ${formatCount(data.excludedCount)} excluded`
                    : ""}
                </div>
              </div>
              <div>
                <div className="text-2xs text-muted-foreground">
                  {basisMeta.title}
                </div>
                <div className="font-mono font-medium text-foreground-strong tabular-nums">
                  p50 {formatPlotValue(data.p50, plan.unit)} · p90{" "}
                  {formatPlotValue(data.p90, plan.unit)}
                </div>
                {data.legacyTimeBasisCount > 0 ? (
                  <div className="text-2xs text-muted-foreground tabular-nums">
                    {formatCount(data.legacyTimeBasisCount)} legacy time basis
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Picker
              mode="segmented"
              compact
              label="Shipment inclusion"
              value={inclusion}
              onValueChange={(next) => {
                if (
                  next === "all" ||
                  next === "eligible" ||
                  next === "excluded"
                ) {
                  setInclusion(next);
                  setExclusionReason(undefined);
                  setPage(1);
                  setActiveRowIndex(null);
                }
              }}
              options={[
                {
                  value: "all",
                  label: data
                    ? `All (${formatCount(data.totalCohort)})`
                    : "All",
                },
                {
                  value: "eligible",
                  label: data
                    ? `Measured (${formatCount(data.eligibleCount)})`
                    : "Measured",
                },
                {
                  value: "excluded",
                  label: data
                    ? `Excluded (${formatCount(data.excludedCount)})`
                    : "Excluded",
                },
              ]}
            />
          </div>

          {data && data.exclusions.length > 0 ? (
            <div className="space-y-1">
              <div className="text-2xs font-medium text-muted-foreground">
                Exclusions (click to filter)
              </div>
              <div className="flex flex-wrap gap-1.5">
                {data.exclusions.map((item) => {
                  const active = exclusionReason === item.reason;
                  return (
                    <button
                      key={item.reason}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setPage(1);
                        setActiveRowIndex(null);
                        setExclusionReason((prev) =>
                          prev === item.reason ? undefined : item.reason,
                        );
                        if (!active) setInclusion("excluded");
                      }}
                      className={cn(
                        "inline-flex min-h-6 items-center gap-1 rounded-chip border px-2 text-2xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        active
                          ? "border-foreground/40 bg-accent font-medium text-foreground-strong"
                          : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span>{formatShipmentExclusionReason(item.reason)}</span>
                      <span className="font-mono tabular-nums">
                        {formatCount(item.count)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {query.error ? (
            <p className="text-xs text-destructive">
              Could not load contributing shipments:{" "}
              {query.error instanceof Error
                ? query.error.message
                : "Unknown error"}
            </p>
          ) : !data ? (
            <Skeleton className="h-[180px]" />
          ) : rows.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No shipments match the active timing filter in this window.
            </p>
          ) : (
            <>
              <div
                className={cn(
                  "max-h-[340px] overflow-auto rounded-well border border-hairline bg-card",
                  query.isPlaceholderData && "opacity-70 transition-opacity",
                )}
              >
                <Table
                  aria-label="Contributing shipment rows"
                  onKeyDown={handleTableKeyDown}
                >
                  <TableHeader className="sticky top-0 z-10 bg-card">
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="sticky top-0 left-0 z-20 min-w-[140px] border-r border-hairline bg-card">
                        Shipment
                      </TableHead>
                      <SortableColumnHead
                        label="Delivered"
                        active={sortBy === "date"}
                        direction={sortDir}
                        onToggle={() => toggleSort("date")}
                      />
                      <SortableColumnHead
                        label="Carrier"
                        active={sortBy === "carrier"}
                        direction={sortDir}
                        onToggle={() => toggleSort("carrier")}
                      />
                      <SortableColumnHead
                        label="Merchant"
                        active={sortBy === "merchant"}
                        direction={sortDir}
                        onToggle={() => toggleSort("merchant")}
                      />
                      <SortableColumnHead
                        label="Status"
                        active={sortBy === "status"}
                        direction={sortDir}
                        onToggle={() => toggleSort("status")}
                      />
                      <TableHead className="bg-card">
                        {basisMeta.startColumnLabel}
                      </TableHead>
                      <SortableColumnHead
                        label="Elapsed"
                        active={sortBy === "elapsed"}
                        direction={sortDir}
                        right
                        onToggle={() => toggleSort("elapsed")}
                      />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((row, idx) => {
                      const isSelected = activeRowIndex === idx;
                      return (
                        <TableRow
                          key={row.shipmentId}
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
                              entity="shipment"
                              id={row.shipmentId}
                              name={row.shipmentName}
                            />
                          </TableCell>
                          <TableCell className="font-mono text-xs whitespace-nowrap tabular-nums">
                            {formatCalendarDay(row.cohortDate, "dateShort")}
                          </TableCell>
                          <TableCell className="max-w-[140px] truncate text-xs">
                            {row.carrierId ? (
                              <EntityRefLink
                                entity="vendor"
                                id={row.carrierId}
                                name={row.carrierName}
                              />
                            ) : (
                              <span className="text-muted-foreground">
                                {row.carrierName}
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="max-w-[150px] truncate text-xs">
                            {row.merchantCount > 1 ? (
                              <Badge variant="secondary" size="xs">
                                Multiple merchants
                              </Badge>
                            ) : row.merchantId ? (
                              <EntityRefLink
                                entity="vendor"
                                id={row.merchantId}
                                name={row.merchantName}
                              />
                            ) : row.merchantName ? (
                              row.merchantName
                            ) : (
                              <span className="text-muted-foreground/60">
                                —
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs whitespace-nowrap">
                            {humanize(row.status.replaceAll("_", " "))}
                          </TableCell>
                          <TableCell className="font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                            {renderShipmentStartCell(row, plan.basis)}
                          </TableCell>
                          <TableCell className="text-right text-xs whitespace-nowrap">
                            {row.eligible && row.elapsed !== null ? (
                              <span className="inline-flex items-center justify-end gap-1 font-mono text-foreground-strong tabular-nums">
                                <span>
                                  {formatPlotValue(row.elapsed, plan.unit)}
                                </span>
                                {row.legacyTimeBasis ? (
                                  <Badge variant="secondary" size="xs">
                                    Legacy
                                  </Badge>
                                ) : null}
                              </span>
                            ) : (
                              <Badge variant="warning" size="xs">
                                {formatShipmentExclusionReason(
                                  row.exclusionReason ?? "excluded",
                                )}
                              </Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>

              <EvidencePaginationBar
                pageSummary={pageSummary}
                totalCount={totalCount}
                noun={["shipment", "shipments"]}
                onPrev={handlePrevPage}
                onNext={handleNextPage}
              />
            </>
          )}
        </div>
      </SidePanelSection>

      <div className="space-y-2 border-t border-border px-4 py-3">
        <p className="text-xs text-muted-foreground">
          {plan.listUnavailableReason}
        </p>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
    </>
  );
}

/** Lazily loads entity metadata only when a safe generic list/pivot link can be offered. */
function DrillActionLinks({
  drill,
  range,
  actions,
}: {
  drill: PlotDrillTarget;
  range: PlotDrillRange;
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
    <div className="flex flex-wrap gap-2">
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
      {links?.error ? (
        <p className="w-full text-xs text-muted-foreground">
          Generic list unavailable for this slice: {links.error}
        </p>
      ) : null}
      {actions}
    </div>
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

  const handlePrevPage = useCallback(() => {
    setPageIndex((p) => Math.max(0, p - 1));
    setActiveRowIndex(null);
  }, []);
  const handleNextPage = useCallback(() => {
    setPageIndex((p) => p + 1);
    setActiveRowIndex(null);
  }, []);

  const { rowRefs, handleTableKeyDown } = useEvidenceTableKeyboard({
    itemCount: items.length,
    hasPrev: pageSummary.hasPrev,
    hasNext: pageSummary.hasNext,
    activeRowIndex,
    setActiveRowIndex,
    onPrevPage: handlePrevPage,
    onNextPage: handleNextPage,
  });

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
                return canSort ? (
                  <SortableColumnHead
                    key={field.key}
                    label={field.label}
                    active={active}
                    direction={sort?.direction ?? "desc"}
                    right={right}
                    onToggle={() => toggleColumnSort(sortKey)}
                  />
                ) : (
                  <TableHead
                    key={field.key}
                    className={cn("bg-card", right && "text-right")}
                  >
                    {field.label}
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

      <EvidencePaginationBar
        pageSummary={pageSummary}
        totalCount={totalCount}
        noun={countNoun}
        onPrev={handlePrevPage}
        onNext={handleNextPage}
      />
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
