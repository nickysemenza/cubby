import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  PLOT_METRIC_BY_ID,
  type PlotBucket,
  type PlotDrillTarget,
  type PlotExpenseRowsInput,
  type PlotExpenseRowsMode,
  type PlotExpenseRowsOutput,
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
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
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
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { SortableHead, type SortState } from "~/ui/primitives/sortable-head";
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
  type ClippedSleepEvidenceRow,
  type EvidencePageSummary,
  type EvidenceScopeChip,
  type PlotEvidencePlan,
  type RawHealthReadingSample,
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
import { useEvidencePaging, useEvidenceSort } from "./use-evidence-paging";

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
/** What one plotted mark or row covers, within the window its data was read for. */
export function buildPlotEvidenceSelection(
  target: PlotInspectTarget,
  plotted: PlotEvidencePlottedInput,
  options?: PlotEvidenceInspectOptions,
): PlotEvidenceSelection {
  const windowRange = { start: plotted.dateFrom, end: plotted.dateTo };
  return {
    series: target.series,
    bucket: target.bucket,
    bucketIndex: target.bucketIndex,
    value: target.value,
    range: clampBucket(target.bucket, windowRange),
    windowRange,
    granularity: plotted.granularity,
    siblingSeries: plotted.series?.filter(
      (candidate) => candidate.requestId === target.series.requestId,
    ),
    requestFilters:
      options?.requestFilters ??
      findRequestFiltersForSeries(options?.requests, target.series.requestId),
  };
}

export function usePlotEvidence() {
  const [selection, setSelection] = useState<PlotEvidenceSelection | null>(
    null,
  );
  const inspect = useCallback(
    (
      target: PlotInspectTarget,
      plotted: PlotEvidencePlottedInput,
      options?: PlotEvidenceInspectOptions,
    ) => setSelection(buildPlotEvidenceSelection(target, plotted, options)),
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

interface EvidenceHostProps {
  selection: PlotEvidenceSelection;
  onClose: () => void;
  actions?: ReactNode;
  requests?: readonly PlotSeriesRequest[];
  scopeLabel?: string;
}

/** The plan, heading and period one selection shows, wherever it is hosted. */
function useSelectionEvidence(
  { selection, requests }: Pick<EvidenceHostProps, "selection" | "requests">,
  cumulativeLabel: string,
) {
  const tokens = useChartTokens();
  const { series, bucket, range } = selection;
  const style = resolvePlotSeriesStyle(series, tokens);

  const plan = useMemo(
    () =>
      resolvePlotEvidencePlan({
        series,
        bucket,
        range,
        windowRange: selection.windowRange,
        granularity: selection.granularity,
        siblingSeries: selection.siblingSeries,
        requestFilters:
          selection.requestFilters ??
          findRequestFiltersForSeries(requests, series.requestId),
      }),
    [
      bucket,
      range,
      requests,
      selection.granularity,
      selection.requestFilters,
      selection.siblingSeries,
      selection.windowRange,
      series,
    ],
  );

  const periodText =
    plan.kind === "expense_rows" &&
    plan.input.metric === "expense.spending_cumulative"
      ? `${formatHumanDateRange(plan.effectiveRange.start, plan.effectiveRange.end)} (${cumulativeLabel} ${formatCalendarDay(plan.effectiveRange.end, "dateShort")})`
      : bucket
        ? `${bucket.label}${bucket.isPartial ? " (so far)" : ""}`
        : formatHumanDateRange(range.start, range.end);

  const title = (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <ChartSwatch color={style.color} pattern={style.pattern ?? undefined} />
      <span className="truncate">{seriesDisplayLabel(series)}</span>
    </span>
  );

  return { plan, periodText, title };
}

function Fact({
  label,
  className,
  children,
}: {
  label: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={className}>{children}</dd>
    </>
  );
}

function PlotEvidencePanel({
  selection,
  onClose,
  actions,
  requests,
  scopeLabel,
}: EvidenceHostProps) {
  const { series, bucket, value } = selection;
  const { plan, periodText, title } = useSelectionEvidence(
    { selection, requests },
    "cumulative through",
  );
  const metric = PLOT_METRIC_BY_ID.get(series.metric);

  const bucketIndex = selection.bucketIndex ?? -1;
  const bucketSampleCount = series.meta?.sampleCounts?.[bucketIndex];
  const bucketEligibleCount = series.meta?.eligibleCounts?.[bucketIndex];
  const bucketQuality = series.meta?.quality?.[bucketIndex];
  const sampleCount =
    bucketSampleCount ??
    (bucket ? null : (series.meta?.sampleCount ?? series.count));
  const unknownCount = bucket
    ? series.meta?.unknownCounts?.[bucketIndex]
    : series.meta?.unknownCount;
  const compareUnknownCount = bucket
    ? series.meta?.compareUnknownCounts?.[bucketIndex]
    : series.meta?.compareUnknownCount;

  return (
    <SidePanel
      label="Chart evidence"
      eyebrow={metric?.shortLabel ?? "Evidence"}
      title={title}
      onClose={onClose}
    >
      <div className="space-y-2 px-4 py-3 text-sm">
        <PlotSeriesRoleBadge series={series} />
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          <Fact label="Period" className="font-mono text-xs tabular-nums">
            {periodText}
          </Fact>
          <Fact label="Time basis" className="text-xs text-foreground">
            <span>{plan.timeBasis.label}</span>
            {plan.timeBasis.detail ? (
              <span className="block text-2xs text-muted-foreground">
                {plan.timeBasis.detail}
              </span>
            ) : null}
          </Fact>
          <Fact
            label={
              series.aggregation === "sum" || series.aggregation === "count"
                ? "Value"
                : humanize(series.aggregation)
            }
            className="font-mono text-xs text-foreground-strong tabular-nums"
          >
            {formatPlotValue(value, series.unit)}
          </Fact>
          {sampleCount !== null ? (
            <Fact label="Samples" className="font-mono text-xs tabular-nums">
              {formatSeriesSampleCount(series, sampleCount)}
              {bucketSampleCount !== undefined &&
              bucketEligibleCount !== undefined &&
              bucketEligibleCount !== bucketSampleCount
                ? ` (${formatCount(bucketEligibleCount)} eligible)`
                : ""}
            </Fact>
          ) : null}
          {bucketQuality && bucketQuality !== "observed" ? (
            <Fact label="Coverage" className="text-xs text-muted-foreground">
              {humanize(bucketQuality)}
            </Fact>
          ) : null}
          {unknownCount !== undefined ? (
            <Fact
              label="Unknown weights"
              className="font-mono text-xs tabular-nums"
            >
              {formatCount(unknownCount)}
              {compareUnknownCount !== undefined
                ? ` (${formatCount(compareUnknownCount)} in comparison)`
                : ""}
            </Fact>
          ) : null}
        </dl>
        {series.role === "unresolved" ? (
          <p className="text-xs text-muted-foreground">
            These records are missing the field this chart groups by.
            {plan.kind !== "unavailable"
              ? " Inspect the rows below to resolve them."
              : ""}
          </p>
        ) : null}
      </div>

      {plan.kind === "unavailable" ? (
        <SidePanelSection title="Records">
          <p className="px-4 pb-3 text-xs text-muted-foreground">
            {plan.reason}
          </p>
          {actions ? (
            <div className="flex flex-wrap gap-2 px-4 pb-3">{actions}</div>
          ) : null}
        </SidePanelSection>
      ) : (
        <PlanEvidence
          plan={plan}
          series={series}
          scopeLabel={scopeLabel}
          actions={actions}
        />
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
}: EvidenceHostProps & { className?: string }) {
  const { series, value } = selection;
  const { plan, periodText, title } = useSelectionEvidence(
    { selection, requests },
    "through",
  );

  return (
    <MatrixSlicePanel
      className={className}
      title={title}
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
        {plan.kind === "unavailable" ? (
          <p className="px-4 pb-4 text-xs text-muted-foreground">
            {plan.reason}
          </p>
        ) : (
          <PlanEvidence
            plan={plan}
            series={series}
            scopeLabel={scopeLabel}
            actions={actions}
          />
        )}
      </div>
    </MatrixSlicePanel>
  );
}

type PlanOf<Kind extends PlotEvidencePlan["kind"]> = Extract<
  PlotEvidencePlan,
  { kind: Kind }
>;

interface EvidenceScope {
  scopeChips: readonly EvidenceScopeChip[];
  scopeLabel?: string;
}

interface EvidenceProps<Plan> extends EvidenceScope {
  plan: Plan;
  series: PlotSeriesOut;
  actions?: ReactNode;
}

function PlanEvidence({
  plan,
  ...host
}: Omit<
  EvidenceProps<Exclude<PlotEvidencePlan, { kind: "unavailable" }>>,
  "scopeChips"
>) {
  const { series, actions } = host;
  const scopeChips = useMemo(
    () => describeActiveScopeChips(series, plan),
    [plan, series],
  );
  const shared = { ...host, scopeChips };
  switch (plan.kind) {
    case "expense_rows":
      return <ExpenseRowsEvidence plan={plan} {...shared} />;
    case "shipment_rows":
      return <ShipmentRowsEvidence plan={plan} {...shared} />;
    case "health_readings":
      return isSleepReadingsPlan(plan) ? (
        <SleepReadingsEvidence plan={plan} {...shared} />
      ) : (
        <StandardHealthReadingsEvidence plan={plan} {...shared} />
      );
    case "coaching_days":
      return <CoachingDaysEvidence plan={plan} {...shared} />;
    case "entity_drill":
      return (
        <PlotDrillEvidence
          drill={plan.drill}
          range={plan.effectiveRange}
          countNoun={series.countNoun}
          actions={actions}
        />
      );
  }
}

function EvidencePaginationBar({
  pageSummary,
  totalCount,
  noun,
  onPrev,
  onNext,
  canOpen,
}: {
  pageSummary: EvidencePageSummary;
  totalCount: number | null;
  noun: readonly [string, string];
  onPrev: () => void;
  onNext: () => void;
  canOpen: boolean;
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
        ↑/↓ rows{canOpen ? " · Enter open" : ""}
        {pageSummary.hasPrev || pageSummary.hasNext ? " · [/] page" : ""}
      </p>
    </>
  );
}

function ScopeChip({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <li className="inline-flex min-h-6 items-center gap-1 rounded-chip border border-hairline bg-well px-1.5 text-xs">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </li>
  );
}

function ActiveScopeChipList({ scopeChips, scopeLabel }: EvidenceScope) {
  if (scopeChips.length === 0 && !scopeLabel) {
    return (
      <p className="px-4 pb-3 text-xs text-muted-foreground">
        Full household window
      </p>
    );
  }
  return (
    <ul className="flex flex-wrap gap-1.5 px-4 pb-3">
      {scopeLabel ? (
        <ScopeChip label="Scope">
          <span className="text-foreground-strong">{scopeLabel}</span>
        </ScopeChip>
      ) : null}
      {scopeChips.map((chip) => (
        <ScopeChip key={chip.key} label={chip.label}>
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
        </ScopeChip>
      ))}
    </ul>
  );
}

/** The active scope, then the titled section its records sit in. */
function ScopedSection({
  title,
  scopeChips,
  scopeLabel,
  children,
}: EvidenceScope & { title: string; children: ReactNode }) {
  return (
    <>
      <SidePanelSection title="Active scope">
        <ActiveScopeChipList scopeChips={scopeChips} scopeLabel={scopeLabel} />
      </SidePanelSection>

      <SidePanelSection title={title}>
        <div className="space-y-2.5 px-4 pb-3">{children}</div>
      </SidePanelSection>
    </>
  );
}

function ActionRow({ children }: { children: ReactNode }) {
  return children ? (
    <div className="flex flex-wrap gap-2">{children}</div>
  ) : null;
}

function SummaryFigure({
  label,
  note,
  children,
}: {
  label: ReactNode;
  note: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="text-2xs text-muted-foreground">{label}</div>
      <div className="font-mono font-medium text-foreground-strong tabular-nums">
        {children}
      </div>
      {note ? (
        <div className="text-2xs text-muted-foreground tabular-nums">
          {note}
        </div>
      ) : null}
    </div>
  );
}

const Dash = () => <span className="text-muted-foreground/60">—</span>;

/** A linked record, else the name the row printed, else a dash. */
function NamedRef({
  entity,
  id,
  name,
}: {
  entity: Entity;
  id: string | null;
  name: string | null;
}) {
  return id ? (
    <EntityRefLink entity={entity} id={id} name={name} />
  ) : (
    name || <Dash />
  );
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Unknown error";

interface EvidenceColumn<Row, Field extends string = string> {
  /** Set when labels can repeat. */
  key?: string;
  label: string;
  /** The server sort this heading toggles. */
  sortBy?: Field;
  right?: boolean;
  headClassName?: string;
  className?: string | ((row: Row) => string);
  tooltip?: (row: Row) => string;
  cell: (row: Row) => ReactNode;
}

interface EvidenceTableProps<Row, Field extends string> {
  view: ReturnType<ReturnType<typeof useEvidencePaging>["view"]>;
  rows: readonly Row[];
  rowKey: (row: Row, index: number) => string;
  columns: readonly EvidenceColumn<Row, Field>[];
  noun: readonly [string, string];
  /**
   * Rows that open a record: selectable, under fixed headings and beside a
   * fixed first column. Readings, which have no record, leave this out.
   */
  records?: {
    label: string;
    stale: boolean;
    sort: SortState<Field> | null;
    onSort: (field: Field) => void;
  };
  failure?: ReactNode;
  loading?: boolean;
  /** Replaces the table when its rows cannot be shown exactly. */
  notice?: ReactNode;
  empty?: ReactNode;
}

function EvidenceTable<Row, Field extends string>({
  view,
  rows,
  rowKey,
  columns,
  noun,
  records,
  failure,
  loading,
  notice,
  empty,
}: EvidenceTableProps<Row, Field>) {
  if (failure) {
    return (
      <p
        className="text-xs text-destructive"
        role={records ? undefined : "alert"}
      >
        {failure}
      </p>
    );
  }
  if (loading) {
    return records ? (
      <Skeleton className="h-[180px]" />
    ) : (
      <div className="space-y-1.5">
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-full" />
      </div>
    );
  }
  if (notice) {
    return (
      <output className="block text-xs text-muted-foreground">{notice}</output>
    );
  }
  if (rows.length === 0 && empty) {
    return <p className="text-xs text-muted-foreground">{empty}</p>;
  }

  return (
    <>
      <div
        className={cn(
          "overflow-auto rounded-well border border-hairline",
          records ? "max-h-[340px] bg-card" : "max-h-72",
          records?.stale && "opacity-70 transition-opacity",
        )}
      >
        <Table aria-label={records?.label} onKeyDown={view.onKeyDown}>
          <TableHeader
            className={records ? "sticky top-0 z-10 bg-card" : undefined}
          >
            <TableRow className={records ? "hover:bg-transparent" : undefined}>
              {columns.map((column, index) => {
                const key = column.key ?? column.label;
                const className = cn(
                  "bg-card",
                  records &&
                    index === 0 &&
                    "sticky top-0 left-0 z-20 border-r border-hairline",
                  column.right && "text-right",
                  column.headClassName,
                );
                return records && column.sortBy ? (
                  <SortableHead
                    key={key}
                    column={column.sortBy}
                    label={column.label}
                    sort={records.sort}
                    onSort={records.onSort}
                    className={className}
                  />
                ) : (
                  <TableHead key={key} className={className}>
                    {column.label}
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, rowIndex) => (
              <TableRow
                key={rowKey(row, rowIndex)}
                {...(records
                  ? view.recordRow(rowIndex)
                  : view.readingRow(rowIndex))}
              >
                {columns.map((column, index) => (
                  <TableCell
                    key={column.key ?? column.label}
                    title={column.tooltip?.(row)}
                    className={cn(
                      records &&
                        index === 0 &&
                        "sticky left-0 z-10 max-w-[180px] border-r border-hairline bg-card group-hover/row:bg-muted/60",
                      records &&
                        index === 0 &&
                        view.isActive(rowIndex) &&
                        "bg-[var(--row-selected)]",
                      column.right && "text-right",
                      typeof column.className === "function"
                        ? column.className(row)
                        : column.className,
                    )}
                  >
                    {column.cell(row)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <EvidencePaginationBar
        {...view.pagination}
        noun={noun}
        canOpen={Boolean(records)}
      />
    </>
  );
}

/** One member's readings: they link nowhere, so host actions follow the table. */
function ReadingsEvidence<Row>({
  title,
  evidence: { series, actions, scopeChips, scopeLabel },
  ...table
}: {
  title: string;
  evidence: Omit<EvidenceProps<unknown>, "plan">;
} & Omit<EvidenceTableProps<Row, string>, "noun" | "records">) {
  return (
    <ScopedSection
      title={title}
      scopeChips={scopeChips}
      scopeLabel={scopeLabel}
    >
      <EvidenceTable {...table} noun={series.countNoun} />
      <ActionRow>{actions}</ActionRow>
    </ScopedSection>
  );
}

const HEALTH_READINGS_FAILURE =
  "Could not load synced health readings. Verify health access for this member.";

const noHealthReadings = (plan: PlanOf<"health_readings">) =>
  plan.metric === "health.lean_body_mass"
    ? "No direct lean body mass reading in this period — plotted values are derived from weight × (1 − body fat %)."
    : `No synced ${plan.typeLabel.toLowerCase()} readings match this period.`;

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

type SleepReadingsPlan = PlanOf<"health_readings"> & {
  metric: "health.sleep_duration" | "health.sleep_stages";
  sleepWindow: SleepEvidenceWindow;
};

const isSleepReadingsPlan = (
  plan: PlanOf<"health_readings">,
): plan is SleepReadingsPlan =>
  plan.sleepWindow !== null &&
  (plan.metric === "health.sleep_duration" ||
    plan.metric === "health.sleep_stages");

type SleepEvidenceRow = ClippedSleepEvidenceRow<RawHealthReadingSample>;

/** How a sleep interval differs from the sample it came from, if it does. */
function sleepIntervalNote(row: SleepEvidenceRow): string | null {
  if (row.isMergedOverlap) {
    return `Unioned ${formatCount(row.samples.length)} overlapping intervals`;
  }
  if (!row.isClipped && !row.isOverlapTrimmed) return null;
  const change = !row.isClipped
    ? "Resolved"
    : row.isOverlapTrimmed
      ? "Clipped & resolved"
      : "Clipped";
  return `${change} from ${formatInstant(row.sample.start, "clock")}–${formatInstant(row.sample.end, "clock")}`;
}

const sleepSources = (row: SleepEvidenceRow) =>
  row.sources.length > 0 ? row.sources.join(", ") : "HealthKit";

const SLEEP_COLUMNS: readonly EvidenceColumn<SleepEvidenceRow>[] = [
  {
    label: "Interval",
    className: "font-mono text-2xs tabular-nums",
    cell: (row) => {
      const note = sleepIntervalNote(row);
      return (
        <>
          <span>{formatInstant(row.clippedStart, "monthDayTime")}</span>
          <span className="block text-muted-foreground">
            → {formatInstant(row.clippedEnd, "clock")}
          </span>
          {note ? (
            <span className="block text-2xs text-muted-foreground">{note}</span>
          ) : null}
        </>
      );
    },
  },
  {
    label: "Stage & duration",
    right: true,
    className: "font-mono tabular-nums",
    cell: (row) => (
      <>
        <span className="text-foreground-strong">
          {formatSleepIntervalDuration(row.clippedStart, row.clippedEnd)}
        </span>
        <span className="block text-2xs text-muted-foreground">
          {humanize(row.stage)}
          {!row.isMergedOverlap && (row.isClipped || row.isOverlapTrimmed)
            ? ` · of ${formatSleepIntervalDuration(row.sample.start, row.sample.end)}`
            : ""}
        </span>
      </>
    ),
  },
  {
    label: "Source",
    className: "max-w-[140px] truncate text-2xs text-muted-foreground",
    tooltip: sleepSources,
    cell: sleepSources,
  },
];

function SleepReadingsEvidence({
  plan,
  ...evidence
}: EvidenceProps<SleepReadingsPlan>) {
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
  const { pageIndex, view } = useEvidencePaging(planKey);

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

  const pageStart = pageIndex * EVIDENCE_PAGE_SIZE;
  const visibleSleepRows = resolvedSleepRows.slice(
    pageStart,
    pageStart + EVIDENCE_PAGE_SIZE,
  );

  return (
    <ReadingsEvidence
      title="Health readings"
      evidence={evidence}
      failure={firstError && HEALTH_READINGS_FAILURE}
      loading={isLoading}
      notice={
        hasRepeatedCursor
          ? "The health read repeated a page cursor, so overlapping sleep stages cannot be reconciled exactly. Try a smaller date range or a single bucket."
          : isTruncated &&
            `This period exceeds the ${formatCount(SLEEP_EVIDENCE_MAX_PAGES * plan.input.limit)}-interval evidence limit, so overlapping sleep stages cannot be reconciled exactly. Narrow the date range or select a single bucket to inspect exact sleep intervals.`
      }
      empty={noHealthReadings(plan)}
      view={view({
        itemCount: visibleSleepRows.length,
        totalCount: resolvedSleepRows.length,
      })}
      rows={visibleSleepRows}
      rowKey={(row) => row.key}
      columns={SLEEP_COLUMNS}
    />
  );
}

function StandardHealthReadingsEvidence({
  plan,
  ...evidence
}: EvidenceProps<PlanOf<"health_readings">>) {
  const planKey = JSON.stringify({
    input: plan.input,
  });
  const [cursorState, setCursorState] = useState<{
    planKey: string;
    cursors: Array<string | undefined>;
  }>(() => ({ planKey, cursors: [undefined] }));
  const cursorStack =
    cursorState.planKey === planKey ? cursorState.cursors : [undefined];
  const { pageIndex, view } = useEvidencePaging(planKey);

  const currentCursor = cursorStack[pageIndex];
  const query = useQuery({
    ...health.browse.queryOptions({
      ...plan.input,
      ...(currentCursor ? { cursor: currentCursor } : {}),
    }),
  });

  const rawSamples = query.data?.samples ?? [];
  const nextCursor = query.data?.nextCursor ?? null;
  const totalCount = nextCursor
    ? null
    : pageIndex * plan.input.limit + rawSamples.length;

  return (
    <ReadingsEvidence
      title="Health readings"
      evidence={evidence}
      failure={query.error && HEALTH_READINGS_FAILURE}
      loading={!query.data}
      empty={noHealthReadings(plan)}
      view={view({
        itemCount: rawSamples.length,
        totalCount,
        pageSize: plan.input.limit,
        nextCursor,
        onNextCursor: (cursor, fromPage) =>
          setCursorState({
            planKey,
            cursors: [...cursorStack.slice(0, fromPage + 1), cursor],
          }),
      })}
      rows={rawSamples}
      rowKey={(sample) => sample.uuid}
      columns={[
        {
          label: "Recorded",
          className: "font-mono text-2xs tabular-nums",
          cell: (sample) => formatInstant(sample.start, "dateShortTime"),
        },
        {
          label: "Reading",
          right: true,
          className: "font-mono tabular-nums",
          cell: (sample) =>
            sample.value !== null ? (
              <span className="text-foreground-strong">
                {formatCount(sample.value, 2)}
                {sample.unit ? ` ${sample.unit}` : ""}
              </span>
            ) : (
              "—"
            ),
        },
        {
          label: "Source",
          className: "max-w-[140px] truncate text-2xs text-muted-foreground",
          cell: (sample) => sample.source || "HealthKit",
        },
      ]}
    />
  );
}

function CoachingDaysEvidence({
  plan,
  ...evidence
}: EvidenceProps<PlanOf<"coaching_days">>) {
  const planKey = `${JSON.stringify(plan.input)}:${plan.effectiveRange.start}:${plan.effectiveRange.end}`;
  const { pageIndex, view } = useEvidencePaging(planKey);

  const query = useQuery({
    ...coaching.getOverview.queryOptions(plan.input),
  });

  const rows = useMemo(() => {
    const all = query.data?.series ?? [];
    return all
      .filter(
        (day) =>
          day.date >= plan.effectiveRange.start &&
          day.date <= plan.effectiveRange.end,
      )
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((day) => ({
        date: day.date,
        ...extractCoachingEvidenceObservation(plan.metric, day),
      }));
  }, [
    plan.effectiveRange.end,
    plan.effectiveRange.start,
    plan.metric,
    query.data?.series,
  ]);

  const pageStart = pageIndex * EVIDENCE_PAGE_SIZE;
  const pageRows = rows.slice(pageStart, pageStart + EVIDENCE_PAGE_SIZE);

  return (
    <ReadingsEvidence
      title="Coaching observations"
      evidence={evidence}
      failure={
        query.error &&
        "Could not load coaching daily observations. Verify health access for this member."
      }
      loading={!query.data}
      empty={
        rows.length === 0 && "No coaching observations recorded in this period."
      }
      view={view({ itemCount: pageRows.length, totalCount: rows.length })}
      rows={pageRows}
      rowKey={(day) => day.date}
      columns={[
        {
          label: "Day",
          className: "font-mono text-2xs tabular-nums",
          cell: (day) => formatCalendarDay(day.date, "dateShort"),
        },
        {
          label: "Observed",
          right: true,
          className: "font-mono tabular-nums",
          cell: (day) => (
            <span className="text-foreground-strong">
              {day.value !== null
                ? formatPlotValue(day.value, evidence.series.unit)
                : "—"}
            </span>
          ),
        },
        {
          label: "Source",
          className: "text-2xs text-muted-foreground",
          cell: (day) => (
            <>
              <span>{day.provenance}</span>
              {day.excludedReason ? (
                <span className="block text-warning-ink">
                  {day.excludedReason}
                </span>
              ) : null}
            </>
          ),
        },
      ]}
    />
  );
}

type ExpenseRow = PlotExpenseRowsOutput["rows"][number];

const formatCents = (cents: number) => formatPlotValue(cents, "currency_cents");

const expenseColumns = (
  mode: PlotExpenseRowsMode,
  showProject: boolean,
): readonly EvidenceColumn<ExpenseRow, PlotExpenseRowsSortBy>[] => [
  {
    label: "Expense",
    sortBy: "name",
    cell: (row) => {
      const shares = mode === "expenses" ? row.contributionCount : 1;
      return (
        <div className="flex flex-col gap-0.5">
          <EntityRefLink
            entity="expense"
            id={row.expenseShortcode}
            name={row.expenseName}
          />
          {row.future || row.incomplete || shares > 1 ? (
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
              {shares > 1 ? (
                <Badge variant="secondary" size="xs">
                  {formatCount(shares)} shares
                </Badge>
              ) : null}
            </div>
          ) : null}
        </div>
      );
    },
  },
  {
    label: "Date",
    sortBy: "date",
    className: "font-mono text-xs whitespace-nowrap tabular-nums",
    cell: (row) => (row.date ? formatCalendarDay(row.date, "dateShort") : "—"),
  },
  {
    label: "Allocated",
    sortBy: "allocatedCents",
    right: true,
    className: (row) =>
      cn(
        "font-mono text-xs whitespace-nowrap tabular-nums",
        row.allocatedCents < 0 ? "text-positive" : "text-foreground-strong",
      ),
    cell: (row) => formatCents(row.allocatedCents),
  },
  {
    label: "Receipt",
    sortBy: "receiptCents",
    right: true,
    className:
      "font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums",
    cell: (row) =>
      row.receiptCents !== null ? formatCents(row.receiptCents) : "Unpriced",
  },
  {
    label: "Category",
    className: "max-w-[150px] truncate text-xs",
    cell: (row) => (
      <>
        <NamedRef
          entity="spendingCategory"
          id={row.spendingCategoryShortcode}
          name={row.spendingCategoryName}
        />
        {row.suggested ? (
          <Badge variant="outline" size="xs" className="ml-1">
            {SUGGESTED_CATEGORY_LABEL}
          </Badge>
        ) : null}
      </>
    ),
  },
  {
    label: "Vendor",
    className: "max-w-[150px] truncate text-xs",
    cell: (row) => (
      <NamedRef
        entity="vendor"
        id={row.vendorShortcode}
        name={row.vendorName}
      />
    ),
  },
  ...(showProject
    ? [
        {
          label: "Project",
          className: "max-w-[150px] truncate text-xs",
          cell: (row: ExpenseRow) => (
            <NamedRef
              entity="project"
              id={row.projectShortcode}
              name={row.projectName}
            />
          ),
        },
      ]
    : []),
];

function ExpenseRowsEvidence({
  plan,
  scopeChips,
  scopeLabel,
  actions,
}: EvidenceProps<PlanOf<"expense_rows">>) {
  const [mode, setMode] = useState<PlotExpenseRowsMode>("contributions");
  const sliceKey = useMemo(() => JSON.stringify(plan.input), [plan.input]);
  const { pageIndex, reset, view } = useEvidencePaging(sliceKey);
  const { sort, onSort } = useEvidenceSort<PlotExpenseRowsSortBy>(sliceKey, {
    initial: "date",
    descFirst: (field) => field !== "name",
    onChange: reset,
  });

  const queryInput: PlotExpenseRowsInput = useMemo(
    () => ({
      ...plan.input,
      mode,
      page: pageIndex + 1,
      pageSize: EVIDENCE_PAGE_SIZE,
      sortBy: sort.key,
      sortDirection: sort.direction,
    }),
    [mode, pageIndex, plan.input, sort],
  );

  const query = useQuery({
    ...plot.expenseRows.queryOptions(queryInput),
  });

  const data = query.data;
  const rows = data?.rows;
  const rowList = rows ?? [];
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
      <ScopedSection
        title={"Exact contributing rows"}
        scopeChips={scopeChips}
        scopeLabel={scopeLabel}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Picker
            mode="segmented"
            compact
            label="Row granularity"
            value={mode}
            onValueChange={(next) => {
              if (next === "contributions" || next === "expenses") {
                setMode(next);
                reset();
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
            <SummaryFigure
              label={`Allocated (${
                plan.input.metric === "expense.spending_gross"
                  ? "gross"
                  : plan.input.metric === "expense.spending_credits"
                    ? "credits"
                    : "net"
              })`}
              note={
                data.summary.allocatedGrossCents > 0 &&
                data.summary.allocatedCreditsCents > 0
                  ? `Gross ${formatCents(data.summary.allocatedGrossCents)} · Credits −${formatCents(data.summary.allocatedCreditsCents)}`
                  : null
              }
            >
              {formatCents(
                data.summary.metricTotalCents ?? data.summary.allocatedNetCents,
              )}
            </SummaryFigure>
            <SummaryFigure
              label={`Full receipts (${formatCount(data.distinctExpenseCount)} ${data.distinctExpenseCount === 1 ? "parent" : "parents"})`}
              note={
                data.summary.unpricedExpenseCount > 0
                  ? `${formatCount(data.summary.unpricedExpenseCount)} unpriced`
                  : null
              }
            >
              {formatCents(data.summary.receiptTotalCents)}
            </SummaryFigure>
          </div>
        ) : null}

        {data?.explanation ? (
          <p className="text-xs text-muted-foreground">{data.explanation}</p>
        ) : null}

        <EvidenceTable
          failure={
            query.error &&
            `Could not load contributing expenses: ${errorText(query.error)}`
          }
          loading={!data}
          empty="No expense contributions match this slice."
          view={view({
            itemCount: rowList.length,
            totalCount: data?.totalRows ?? null,
          })}
          noun={countNoun}
          records={{
            label: "Contributing expense rows",
            stale: query.isPlaceholderData,
            sort,
            onSort,
          }}
          rows={rowList}
          rowKey={(row, index) =>
            `${row.expenseId}:${row.spendingCategoryShortcode ?? ""}:${row.projectShortcode ?? ""}:${row.basis ?? ""}:${index}`
          }
          columns={expenseColumns(mode, showProjectColumn)}
        />
      </ScopedSection>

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
            <ActionRow>{actions}</ActionRow>
          </>
        )}
      </div>
    </>
  );
}

type ShipmentSortBy = PlotShipmentRowsInput["sortBy"];
type ShipmentInclusion = PlotShipmentRowsInput["inclusion"];
type ShipmentExclusionReason = NonNullable<
  PlotShipmentRowsInput["exclusionReason"]
>;

function renderShipmentStartCell(
  row: PlotShipmentRow,
  basis: PlanOf<"shipment_rows">["basis"],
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

const shipmentColumns = (
  plan: PlanOf<"shipment_rows">,
  startColumnLabel: string,
): readonly EvidenceColumn<PlotShipmentRow, ShipmentSortBy>[] => [
  {
    label: "Shipment",
    headClassName: "min-w-[140px]",
    cell: (row) => (
      <EntityRefLink
        entity="shipment"
        id={row.shipmentId}
        name={row.shipmentName}
      />
    ),
  },
  {
    label: "Delivered",
    sortBy: "date",
    className: "font-mono text-xs whitespace-nowrap tabular-nums",
    cell: (row) => formatCalendarDay(row.cohortDate, "dateShort"),
  },
  {
    label: "Carrier",
    sortBy: "carrier",
    className: "max-w-[140px] truncate text-xs",
    cell: (row) =>
      row.carrierId ? (
        <EntityRefLink
          entity="vendor"
          id={row.carrierId}
          name={row.carrierName}
        />
      ) : (
        <span className="text-muted-foreground">{row.carrierName}</span>
      ),
  },
  {
    label: "Merchant",
    sortBy: "merchant",
    className: "max-w-[150px] truncate text-xs",
    cell: (row) =>
      row.merchantCount > 1 ? (
        <Badge variant="secondary" size="xs">
          Multiple merchants
        </Badge>
      ) : (
        <NamedRef entity="vendor" id={row.merchantId} name={row.merchantName} />
      ),
  },
  {
    label: "Status",
    sortBy: "status",
    className: "text-xs whitespace-nowrap",
    cell: (row) => humanize(row.status.replaceAll("_", " ")),
  },
  {
    key: "start",
    label: startColumnLabel,
    className:
      "font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums",
    cell: (row) => renderShipmentStartCell(row, plan.basis),
  },
  {
    label: "Elapsed",
    sortBy: "elapsed",
    right: true,
    className: "text-xs whitespace-nowrap",
    cell: (row) =>
      row.eligible && row.elapsed !== null ? (
        <span className="inline-flex items-center justify-end gap-1 font-mono text-foreground-strong tabular-nums">
          <span>{formatPlotValue(row.elapsed, plan.unit)}</span>
          {row.legacyTimeBasis ? (
            <Badge variant="secondary" size="xs">
              Legacy
            </Badge>
          ) : null}
        </span>
      ) : (
        <Badge variant="warning" size="xs">
          {formatShipmentExclusionReason(row.exclusionReason ?? "excluded")}
        </Badge>
      ),
  },
];

function ShipmentRowsEvidence({
  plan,
  scopeChips,
  scopeLabel,
  actions,
}: EvidenceProps<PlanOf<"shipment_rows">>) {
  const [inclusion, setInclusion] = useState<ShipmentInclusion>("all");
  const [exclusionReason, setExclusionReason] = useState<
    ShipmentExclusionReason | undefined
  >(undefined);
  const sliceKey = useMemo(() => JSON.stringify(plan.input), [plan.input]);
  const { pageIndex, reset, view } = useEvidencePaging(sliceKey);
  const { sort, onSort } = useEvidenceSort<ShipmentSortBy>(sliceKey, {
    initial: "date",
    descFirst: (field) => field === "date" || field === "elapsed",
    onChange: reset,
  });
  useEffect(() => {
    setInclusion("all");
    setExclusionReason(undefined);
  }, [sliceKey]);

  const queryInput: PlotShipmentRowsInput = useMemo(
    () => ({
      ...plan.input,
      inclusion,
      ...(exclusionReason ? { exclusionReason } : {}),
      sortBy: sort.key,
      sortDir: sort.direction,
      page: pageIndex + 1,
      pageSize: EVIDENCE_PAGE_SIZE,
    }),
    [exclusionReason, inclusion, pageIndex, plan.input, sort],
  );

  const query = useQuery({
    ...plot.shipmentRows.queryOptions(queryInput),
    placeholderData: keepPreviousData,
  });

  const data = query.data;
  const rows = data?.rows ?? [];
  const basisMeta = shipmentBasisDisplay(plan.basis);

  const coverageRatio =
    data && data.totalCohort > 0 ? data.eligibleCount / data.totalCohort : null;

  return (
    <>
      <ScopedSection
        title={`Contributing shipments · ${basisMeta.shortLabel}`}
        scopeChips={scopeChips}
        scopeLabel={scopeLabel}
      >
        {data ? (
          <div className="grid grid-cols-2 gap-2 rounded-well border border-hairline bg-well/60 px-3 py-2 text-xs">
            <SummaryFigure
              label="Delivery cohort coverage"
              note={`${
                coverageRatio !== null
                  ? `${formatPercent(coverageRatio, { maximumFractionDigits: 1 })} eligible`
                  : "No delivered packages"
              }${
                data.excludedCount > 0
                  ? ` · ${formatCount(data.excludedCount)} excluded`
                  : ""
              }`}
            >
              {formatCount(data.eligibleCount)} /{" "}
              {formatCount(data.totalCohort)} measured
            </SummaryFigure>
            <SummaryFigure
              label={basisMeta.title}
              note={
                data.legacyTimeBasisCount > 0
                  ? `${formatCount(data.legacyTimeBasisCount)} legacy time basis`
                  : null
              }
            >
              p50 {formatPlotValue(data.p50, plan.unit)} · p90{" "}
              {formatPlotValue(data.p90, plan.unit)}
            </SummaryFigure>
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
                reset();
              }
            }}
            options={[
              {
                value: "all",
                label: data ? `All (${formatCount(data.totalCohort)})` : "All",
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
                      reset();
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

        <EvidenceTable
          failure={
            query.error &&
            `Could not load contributing shipments: ${errorText(query.error)}`
          }
          loading={!data}
          empty="No shipments match the active timing filter in this window."
          view={view({
            itemCount: rows.length,
            totalCount: data?.filteredTotal ?? null,
            stale: query.isPlaceholderData,
          })}
          noun={["shipment", "shipments"]}
          records={{
            label: "Contributing shipment rows",
            stale: query.isPlaceholderData,
            sort,
            onSort,
          }}
          rows={rows}
          rowKey={(row) => row.shipmentId}
          columns={shipmentColumns(plan, basisMeta.startColumnLabel)}
        />
      </ScopedSection>

      <div className="space-y-2 border-t border-border px-4 py-3">
        <p className="text-xs text-muted-foreground">
          {plan.listUnavailableReason}
        </p>
        <ActionRow>{actions}</ActionRow>
      </div>
    </>
  );
}

/** Offers the generic list and pivot links once the entity's metadata has loaded. */
function useDrillLinks(drill: PlotDrillTarget, range: PlotDrillRange) {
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

  return { queryClient, metadata, links };
}

function DrillLink({
  to,
  variant,
  children,
}: {
  to: string | null | undefined;
  variant: "outline" | "ghost";
  children: ReactNode;
}) {
  return to ? (
    <Link
      to={to}
      className={cn(buttonVariants({ size: "sm", variant }), "gap-1.5")}
    >
      {children}
      <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
    </Link>
  ) : null;
}

function DrillLinks({
  links,
}: {
  links: ReturnType<typeof useDrillLinks>["links"];
}) {
  return (
    <>
      <DrillLink to={links?.list} variant="outline">
        Open matching list
      </DrillLink>
      <DrillLink to={links?.pivot} variant="ghost">
        Open as Pivot
      </DrillLink>
    </>
  );
}

function DrillActionLinks({
  drill,
  range,
  actions,
}: {
  drill: PlotDrillTarget;
  range: PlotDrillRange;
  actions?: ReactNode;
}) {
  const { links } = useDrillLinks(drill, range);
  return (
    <div className="flex flex-wrap gap-2">
      <DrillLinks links={links} />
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
  const { queryClient, metadata, links } = useDrillLinks(drill, range);

  return (
    <>
      <SidePanelSection title="Filters">
        {metadata.data ? (
          <DrillFilterChips
            queryClient={queryClient}
            drill={drill}
            range={range}
          />
        ) : metadata.isError ? (
          <div className="px-4 pb-3">
            <QueryError query={metadata} title="list filter details" />
          </div>
        ) : (
          <Skeleton className="mx-4 mb-3 h-5 w-40" />
        )}
      </SidePanelSection>

      <SidePanelSection title="Matching records">
        {metadata.error ? (
          <p className="px-4 pb-3 text-xs text-destructive">
            Could not load list details: {errorText(metadata.error)}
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
        <DrillLinks links={links} />
        {actions}
      </div>
    </>
  );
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
  const [sort, setSort] = useState<SortState<string> | null>(null);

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
  const { pageIndex, reset, view } = useEvidencePaging(sliceKey);
  useEffect(() => setSort(null), [sliceKey]);

  const compiledFilters = useMemo(
    () => drillListFilters(drill, range),
    [drill, range],
  );
  const activeFilterIds = useMemo(
    () => new Set(compiledFilters.map((filter) => filter.id)),
    [compiledFilters],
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
      filters: compiledFilters,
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
      ...(sort
        ? { sort: [{ orderBy: sort.key, direction: sort.direction }] }
        : {}),
    };
  }, [compiledFilters, entity, pageIndex, queryClient, sort]);

  const query = useQuery({
    ...entityListFor(entity).queryOptions(input),
    placeholderData: keepPreviousData,
  });

  const items = (query.data?.items ?? []) as ReadonlyArray<
    Record<string, unknown> & { id: string; name?: string | null }
  >;
  const toggleColumnSort = (key: string) => {
    reset();
    setSort((prev) =>
      prev?.key !== key
        ? { key, direction: "desc" }
        : prev.direction === "desc"
          ? { key, direction: "asc" }
          : null,
    );
  };

  if (query.error) {
    return (
      <p className="px-4 pb-3 text-xs text-destructive">
        Could not load matching records: {errorText(query.error)}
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
      <EvidenceTable
        view={view({
          itemCount: items.length,
          totalCount: query.data.meta.totalCount ?? null,
          stale: query.isPlaceholderData,
        })}
        noun={countNoun}
        records={{
          label: "Matching records",
          stale: query.isPlaceholderData,
          sort,
          onSort: toggleColumnSort,
        }}
        rows={items}
        rowKey={(row) => row.id}
        columns={[
          {
            label: "Record",
            headClassName: "min-w-[140px]",
            cell: (row) => (
              <EntityRefLink entity={entity} id={row.id} name={row.name} />
            ),
          },
          ...columns.map((field): EvidenceColumn<(typeof items)[number]> => {
            const sortKey = field.display.columnId ?? field.key;
            const right = isRightAlignedEvidenceField(field);
            return {
              key: field.key,
              label: field.label,
              sortBy: sortableFields.has(sortKey) ? sortKey : undefined,
              right,
              className: cn(
                "max-w-[160px] truncate text-xs",
                right && "font-mono tabular-nums",
              ),
              cell: (row) =>
                renderCompactFieldValue(queryClient, entity, row, field, {
                  singleLine: true,
                }) ?? <Dash />,
            };
          }),
        ]}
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
          <ScopeChip
            key={filter.id}
            label={(spec?.label ?? humanize(filter.id)).replace(/\s+Id$/i, "")}
          >
            {values.map((value) => (
              <span key={value} className="text-foreground-strong">
                {describeFilterValue(spec, value)}
              </span>
            ))}
          </ScopeChip>
        );
      })}
    </ul>
  );
}
