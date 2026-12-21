import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import type { ReactNode } from "react";

import {
  suggestedNoteText,
  SuggestedSpendNote,
} from "~/domains/expense/ui/suggested-spend";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  ChartSwatch,
  LineSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Badge } from "~/ui/primitives/badge";

import { formatPlotValue } from "./plot-format";
import {
  formatSeriesSampleCount,
  hasCurrentGapData,
  type EffectivePlotLayout,
} from "./plot-layout";
import type { BreakdownDisplayMode, PlotSeriesStyle } from "./plot-options";
import type { PlotTrendlineMode } from "./plot-trendline";

/** Quiet badge naming a non-named series' role: unresolved gap or remainder. */
export function PlotSeriesRoleBadge({
  series,
}: {
  series: Pick<PlotSeriesOut, "role">;
}) {
  if (series.role === "unresolved") {
    return (
      <Badge variant="warning" size="xs">
        Needs review
      </Badge>
    );
  }
  if (series.role === "other") {
    return (
      <Badge variant="secondary" size="xs">
        Other
      </Badge>
    );
  }
  return null;
}

export function seriesDisplayLabel(
  s: Pick<PlotSeriesOut, "emoji" | "label">,
): string {
  return s.emoji ? `${s.emoji} ${s.label}` : s.label;
}

/** The part of a category series' window total that rests on AI suggestions. */
export function seriesSuggestedText(
  s: Pick<PlotSeriesOut, "meta" | "unit">,
): string | null {
  const cents = s.meta?.suggestedCents;
  return suggestedNoteText(
    s.unit === "currency_cents" ? "currentAmount" : "current",
    { amount: cents === undefined ? null : cents / 100 },
  );
}

/** For a category's change: either period may rest on AI suggestions. */
export function seriesCompareSuggestedText({
  meta,
}: Pick<PlotSeriesOut, "meta">): string | null {
  return suggestedNoteText("comparison", {
    amount: meta?.suggestedCents,
    previous: meta?.compareSuggested,
  });
}

/** `seriesCompareSuggestedText` under a change across one or more series. */
export function SeriesCompareNote({
  series,
}: {
  series: readonly Pick<PlotSeriesOut, "meta">[];
}) {
  const noted = series.find(seriesCompareSuggestedText);
  return noted ? (
    <SuggestedSpendNote
      basis="comparison"
      amount={noted.meta?.suggestedCents}
      previous={noted.meta?.compareSuggested}
    />
  ) : null;
}

/** Second line under a summary row: sample count in the series' own noun. */
function seriesDetail(s: PlotSeriesOut): string | undefined {
  const base =
    s.count !== null
      ? formatSeriesSampleCount(s, s.count)
      : s.role === "other"
        ? "Everything outside the top series"
        : null;
  return (
    [base, seriesSuggestedText(s)].filter(Boolean).join(" · ") || undefined
  );
}

/** ChartCard `Rows` view: one row per drawn series, clickable when inspectable. */
export function buildPlotSummaryRows(opts: {
  series: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  singleUnit: boolean;
  onSelect?: (series: PlotSeriesOut) => void;
}): ChartRowsDatum[] {
  return opts.series.map((s) => {
    const style = opts.styles.get(s.id);
    return {
      key: s.id,
      label: (
        <span className="inline-flex items-center gap-1.5">
          <span>{seriesDisplayLabel(s)}</span>
          <PlotSeriesRoleBadge series={s} />
        </span>
      ),
      value: s.total,
      formatValue: opts.singleUnit
        ? undefined
        : (v) => formatPlotValue(v, s.unit),
      color: style?.color,
      pattern: style?.pattern ?? undefined,
      detail: seriesDetail(s),
      onSelect: opts.onSelect ? () => opts.onSelect?.(s) : undefined,
    };
  });
}

export interface PlotLegendProps {
  series: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
  layout: EffectivePlotLayout;
  breakdownMode: BreakdownDisplayMode;
  trendline: PlotTrendlineMode;
  rollingLabel: string;
  showNetTotal: boolean;
  showCompareTotal: boolean;
  compareMode: PlotQueryOutput["compare"];
  scatterR: number | null;
  partialBucket: PlotQueryOutput["buckets"][number] | null;
  dateTo: string;
  omittedDonutNegativeSum: number;
  primaryUnit: PlotSeriesOut["unit"];
  /** Why the requested layout was swapped (e.g. Donut on averages). */
  layoutNote?: string | null;
  /** Explicit index=100 base note when in normalized layout. */
  indexBaseNote?: string | null;
  /** Disclosure when single-bucket gap connectors are drawn. */
  gapBridgeNote?: string | null;
  /** Linear time-trend slope and R² summary. */
  trendNote?: string | null;
  /** Scale fallback explanation (e.g. log unavailable with zero/negatives). */
  scaleNote?: string | null;
  footnote?: ReactNode;
  /** Legend rows are buttons when the host can inspect a series. */
  onSelectSeries?: (series: PlotSeriesOut) => void;
  /** Active isolated series id, dimming sibling series in overlay/trends views. */
  isolatedSeriesId?: string | null;
  /** Toggle isolation on a series (pass null to restore all). */
  onIsolateSeries?: (seriesId: string | null) => void;
}

/** Legend under single-canvas charts: swatch, label, role, total, and overlays. */
export function PlotLegend({
  series,
  styles,
  layout,
  breakdownMode,
  trendline,
  rollingLabel,
  showNetTotal,
  showCompareTotal,
  compareMode,
  scatterR,
  partialBucket,
  dateTo,
  omittedDonutNegativeSum,
  primaryUnit,
  layoutNote,
  indexBaseNote,
  gapBridgeNote,
  trendNote,
  scaleNote,
  footnote,
  onSelectSeries,
  isolatedSeriesId,
  onIsolateSeries,
}: PlotLegendProps) {
  const canIsolate = Boolean(onIsolateSeries && series.length > 1);
  return (
    <div className="space-y-1.5 pt-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        {series.map((s) => {
          const style = styles.get(s.id);
          const suggested = seriesSuggestedText(s);
          const isIsolated = isolatedSeriesId === s.id;
          const isDimmed = Boolean(isolatedSeriesId && !isIsolated);
          const showRole =
            s.role === "other" ||
            (s.role === "unresolved" && hasCurrentGapData(s));
          const content = (
            <>
              <ChartSwatch
                color={style?.color ?? "var(--muted-foreground)"}
                pattern={style?.pattern ?? undefined}
              />
              <span>{seriesDisplayLabel(s)}</span>
              {showRole ? <PlotSeriesRoleBadge series={s} /> : null}
              <span className="font-mono text-foreground tabular-nums">
                {formatPlotValue(s.total, s.unit, true)}
              </span>
              {suggested ? <span className="text-2xs">{suggested}</span> : null}
            </>
          );
          const interactiveAction = onSelectSeries || canIsolate;
          return interactiveAction ? (
            <button
              key={s.id}
              type="button"
              onClick={(event) => {
                if (canIsolate && (event.altKey || !onSelectSeries)) {
                  onIsolateSeries?.(isIsolated ? null : s.id);
                  return;
                }
                onSelectSeries?.(s);
              }}
              aria-pressed={canIsolate ? isIsolated : undefined}
              title={
                [
                  s.count !== null ? formatSeriesSampleCount(s, s.count) : null,
                  canIsolate
                    ? isIsolated
                      ? "Click to show all series"
                      : onSelectSeries
                        ? "Option-click to isolate"
                        : "Click to isolate"
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
              className={`inline-flex cursor-pointer items-center gap-1.5 text-left hover:text-foreground-strong focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${isDimmed ? "opacity-45" : ""}`}
            >
              {content}
            </button>
          ) : (
            <span
              key={s.id}
              className={`inline-flex items-center gap-1.5 ${isDimmed ? "opacity-45" : ""}`}
            >
              {content}
            </span>
          );
        })}

        {canIsolate && isolatedSeriesId ? (
          <button
            type="button"
            onClick={() => onIsolateSeries?.(null)}
            className="cursor-pointer font-medium text-link hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            Show all
          </button>
        ) : null}

        {layout === "breakdown" &&
        breakdownMode === "amount" &&
        showNetTotal ? (
          <span className="inline-flex items-center gap-1.5">
            <LineSwatch color="var(--foreground-strong)" />
            <span>Net total</span>
          </span>
        ) : null}

        {layout === "breakdown" &&
        breakdownMode === "amount" &&
        showCompareTotal ? (
          <span className="inline-flex items-center gap-1.5">
            <LineSwatch color="var(--muted-foreground)" dashed />
            <span>
              {compareMode === "prior_year"
                ? "Prior year total"
                : "Prior period total"}
            </span>
          </span>
        ) : null}

        {layout === "overlay" && compareMode !== "none" ? (
          <span className="inline-flex items-center gap-1.5">
            <LineSwatch color="var(--muted-foreground)" dashed />
            <span>
              {compareMode === "prior_year" ? "Prior year" : "Prior period"}
            </span>
          </span>
        ) : null}

        {layout === "overlay" && trendline !== "none" ? (
          <span className="inline-flex items-center gap-1.5">
            <LineSwatch
              color="var(--foreground-secondary)"
              dashed={trendline === "linear"}
            />
            <span>
              {trendline === "linear" ? "Linear trend" : rollingLabel}
            </span>
          </span>
        ) : null}

        {scatterR !== null ? (
          <span className="ml-auto font-mono text-xs text-foreground">
            Pearson r = {formatCount(scatterR, 2)}
          </span>
        ) : null}
      </div>

      {partialBucket ||
      omittedDonutNegativeSum < 0 ||
      footnote ||
      layoutNote ||
      indexBaseNote ||
      gapBridgeNote ||
      trendNote ||
      scaleNote ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
          {layoutNote ? <span>{layoutNote}</span> : null}
          {scaleNote ? <span>{scaleNote}</span> : null}
          {indexBaseNote ? <span>{indexBaseNote}</span> : null}
          {trendNote ? (
            <span className="font-mono tabular-nums">{trendNote}</span>
          ) : null}
          {gapBridgeNote ? <span>{gapBridgeNote}</span> : null}
          {partialBucket ? (
            <span>
              * {partialBucket.label} so far (through{" "}
              {formatCalendarDay(dateTo, "monthDay")})
            </span>
          ) : null}
          {omittedDonutNegativeSum < 0 ? (
            <span>
              Excludes{" "}
              {formatPlotValue(
                Math.abs(omittedDonutNegativeSum),
                primaryUnit,
                true,
              )}{" "}
              in credits
            </span>
          ) : null}
          {footnote ? <span>{footnote}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Exact bucket-by-series data table (pivot twin of the visual chart). */
export function PlotPivotTable({
  data,
  series,
  styles,
}: {
  data: PlotQueryOutput;
  series: readonly PlotSeriesOut[];
  styles: ReadonlyMap<string, PlotSeriesStyle>;
}) {
  const columns: StaticTableColumn<{
    bucket: PlotQueryOutput["buckets"][number];
    bi: number;
  }>[] = [
    {
      id: "bucket",
      header: "Bucket",
      rowHeader: true,
      cellClassName: "font-mono text-xs whitespace-nowrap",
      cell: ({ bucket }) => (
        <>
          {bucket.label}
          {bucket.isPartial ? " *" : ""}
        </>
      ),
    },
    ...series.map(
      (
        s,
      ): StaticTableColumn<{
        bucket: PlotQueryOutput["buckets"][number];
        bi: number;
      }> => {
        const style = styles.get(s.id);
        return {
          id: s.id,
          header: (
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch
                color={style?.color ?? "var(--muted-foreground)"}
                pattern={style?.pattern ?? undefined}
              />
              <span>{s.label}</span>
            </span>
          ),
          align: "right",
          numeric: true,
          cellClassName: "text-xs",
          cell: ({ bi }) => formatPlotValue(s.values[bi], s.unit),
        };
      },
    ),
  ];

  const rows = data.buckets.map((bucket, bi) => ({ bucket, bi }));

  return (
    <div className="rounded-well border border-hairline">
      <StaticTable
        rows={rows}
        columns={columns}
        rowKey={({ bucket }) => bucket.key}
        stickyFirstColumn
        maxHeightClassName="max-h-[420px]"
        headClassName="bg-card"
      />
    </div>
  );
}
