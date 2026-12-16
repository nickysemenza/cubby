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
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useCallback, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { entityListSearch } from "~/entity/entity-list-href";
import { type FilterSpec, getEntityFilters } from "~/entity/filter-manifest";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { type ListEntity, listEntities } from "~/entity/model/list-contracts";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { SidePanel, SidePanelSection } from "~/ui/surfaces/side-panel";

import type { PlotInspectTarget } from "./plot-canvas";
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

const EVIDENCE_PAGE_SIZE = 12;

/** One inspected selection: a series, optionally narrowed to one bucket. */
export interface PlotEvidenceSelection {
  series: PlotSeriesOut;
  bucket: PlotBucket | null;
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
 * PlotCanvas target plus the query window so whole-series selections still
 * scope their records to the plotted dates.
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
 * bar, slice, lane point, or legend row opens the app-wide floating inspector
 * with the matching records, filter chips, and links to the filtered list or
 * Pivot.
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
  const { series, bucket, value, range } = selection;
  const style = resolvePlotSeriesStyle(series, tokens);
  const metric = PLOT_METRIC_BY_ID.get(series.metric);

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
          {!bucket && series.count !== null ? (
            <>
              <dt className="text-muted-foreground">Samples</dt>
              <dd className="font-mono text-xs tabular-nums">
                {formatSeriesSampleCount(series, series.count)}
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
          <Skeleton className="mx-4 mb-3 h-[120px]" />
        ) : links?.error ? (
          <p className="px-4 pb-3 text-xs text-destructive">
            The list cannot show this slice: {links.error}
          </p>
        ) : isListEntity(drill.entity) &&
          isBrowserRoutedEntity(drill.entity) ? (
          <DrillRecordList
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

function DrillRecordList({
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
  const input = useMemo(() => {
    const search = entityListSearch(queryClient, entity, {
      filters: drillListFilters(drill, range),
    });
    return compileEntityListInput(queryClient, entity, search, {
      pageSize: EVIDENCE_PAGE_SIZE,
      includeCount: true,
    });
  }, [drill, entity, queryClient, range]);
  const query = useQuery(entityListFor(entity).queryOptions(input));

  if (query.error) {
    return (
      <p className="px-4 pb-3 text-xs text-destructive">
        Could not load matching records:{" "}
        {query.error instanceof Error ? query.error.message : "Unknown error"}
      </p>
    );
  }
  if (!query.data) {
    return <Skeleton className="mx-4 mb-3 h-[120px]" />;
  }
  const items = query.data.items as ReadonlyArray<{
    id: string;
    name?: string | null;
  }>;
  const total = query.data.meta.totalCount ?? null;
  if (items.length === 0) {
    return (
      <p className="px-4 pb-3 text-xs text-muted-foreground">
        No {countNoun[1]} match this slice directly.
      </p>
    );
  }
  return (
    <div className="space-y-2 px-4 pb-3">
      <ul className="flex flex-col gap-1">
        {items.map((row) => (
          <li key={row.id} className="min-w-0">
            <EntityRefLink entity={entity} id={row.id} name={row.name} />
          </li>
        ))}
      </ul>
      <p className="text-2xs text-muted-foreground">
        Showing {formatCount(items.length)}
        {total !== null
          ? ` of ${formatCount(total)} ${total === 1 ? countNoun[0] : countNoun[1]}`
          : ` ${countNoun[1]}`}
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
