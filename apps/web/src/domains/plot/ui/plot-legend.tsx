import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import type { ReactNode } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  ChartSwatch,
  LineSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { Badge } from "~/ui/primitives/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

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

/** Second line under a summary row: sample count in the series' own noun. */
function seriesDetail(s: PlotSeriesOut): string | undefined {
  if (s.count !== null) return formatSeriesSampleCount(s, s.count);
  if (s.role === "other") return "Everything outside the top series";
  return undefined;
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
  footnote?: ReactNode;
  /** Legend rows are buttons when the host can inspect a series. */
  onSelectSeries?: (series: PlotSeriesOut) => void;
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
  footnote,
  onSelectSeries,
}: PlotLegendProps) {
  return (
    <div className="space-y-1.5 pt-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        {series.map((s) => {
          const style = styles.get(s.id);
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
            </>
          );
          return onSelectSeries ? (
            <button
              key={s.id}
              type="button"
              onClick={() => onSelectSeries(s)}
              title={
                s.count !== null
                  ? formatSeriesSampleCount(s, s.count)
                  : undefined
              }
              className="inline-flex cursor-pointer items-center gap-1.5 text-left hover:text-foreground-strong focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {content}
            </button>
          ) : (
            <span key={s.id} className="inline-flex items-center gap-1.5">
              {content}
            </span>
          );
        })}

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
      layoutNote ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
          {layoutNote ? <span>{layoutNote}</span> : null}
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
  return (
    <div className="max-h-[420px] overflow-auto rounded-well border border-hairline">
      <Table>
        <TableHeader className="sticky top-0 z-10 bg-card">
          <TableRow>
            <TableHead className="sticky top-0 left-0 z-20 bg-card">
              Bucket
            </TableHead>
            {series.map((s) => {
              const style = styles.get(s.id);
              return (
                <TableHead key={s.id} className="bg-card text-right">
                  <span className="inline-flex items-center gap-1.5">
                    <ChartSwatch
                      color={style?.color ?? "var(--muted-foreground)"}
                      pattern={style?.pattern ?? undefined}
                    />
                    <span>{s.label}</span>
                  </span>
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.buckets.map((bucket, bi) => (
            <TableRow key={bucket.key}>
              <TableCell className="sticky left-0 bg-card font-mono text-xs whitespace-nowrap">
                {bucket.label}
                {bucket.isPartial ? " *" : ""}
              </TableCell>
              {series.map((s) => (
                <TableCell
                  key={s.id}
                  className="text-right font-mono text-xs tabular-nums"
                >
                  {formatPlotValue(s.values[bi], s.unit)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
