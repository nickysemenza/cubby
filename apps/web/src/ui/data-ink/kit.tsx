import type { BarDatum, ResponsiveBarSvgProps } from "@nivo/bar";
import type { Icon } from "@phosphor-icons/react/lib";
import { sumBy } from "es-toolkit";
import type { ComponentProps, ReactNode } from "react";
import { useMemo } from "react";

import {
  nivoBarChrome,
  nivoChartTheme,
  nivoCurrencyAxis,
  nivoMotion,
  type SunroomPattern,
  sunroomHatchDefs,
} from "~/lib/nivo-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartTooltip } from "~/ui/data-ink/chart-tooltip";
import {
  type ChartRowsDatum,
  ChartSwatch,
  NivoChartCard,
  negativeChartColor,
} from "~/ui/data-ink/nivo-chart-card";
import {
  ResponsiveBar,
  ResponsiveLine,
  ResponsivePie,
} from "~/ui/data-ink/nivo-responsive";
import type { ValuePolarity } from "~/ui/data-ink/spark-bars";
import { Visualization } from "~/ui/data-ink/visualization";
import { Button } from "~/ui/primitives/button";

// Shared building blocks behind Sunroom charts: a horizontal bar primitive, a
// "top-N by absolute value, signed color" bar breakdown, a center-labeled
// donut, and a currency line trend. Each chart sits in a `NivoChartCard`, so
// every one flips to its exact rows (the Rows/Chart toggle) and draws hatched series for
// amounts that are not settled fact. Each call site keeps only its genuinely
// custom bits (data prep, tick/label/tooltip renderers); sort/slice/color/
// chrome live here once instead of per-chart.

// ── HorizontalBarChart ───────────────────────────────────────────────────────

type HorizontalBarChartProps<D extends BarDatum> = Omit<
  ResponsiveBarSvgProps<D>,
  "layout"
> &
  Partial<
    Record<"height" | "minHeight" | "rowHeight" | "heightPadding", number>
  >;

export function HorizontalBarChart<D extends BarDatum>({
  data,
  height,
  minHeight = 220,
  rowHeight = 32,
  heightPadding = 60,
  ...props
}: HorizontalBarChartProps<D>) {
  const chartHeight =
    height ?? Math.max(minHeight, data.length * rowHeight + heightPadding);

  return (
    <div style={{ height: chartHeight }}>
      <ResponsiveBar
        data={data}
        layout="horizontal"
        theme={nivoChartTheme}
        {...props}
      />
    </div>
  );
}

// ── RankedBarBreakdown ───────────────────────────────────────────────────────

type AxisLeft<D extends BarDatum> = NonNullable<
  ResponsiveBarSvgProps<D>["axisLeft"]
>;

export interface RankedBarBreakdownProps<T extends BarDatum> {
  data: T[];
  /** Numeric field driving sort order, default color, and the value shown. */
  valueKey: keyof T & string;
  /** String field used as the tooltip identity and (unless `idKey` is given) `indexBy`. */
  labelKey: keyof T & string;
  /** `indexBy` field, when it must be a stable id distinct from `labelKey`. */
  idKey?: keyof T & string;
  /** Rows kept, ranked by `Math.abs(value)` desc, then reversed for nivo's bottom-up layout. */
  topN?: number;
  /** Fixed chart height for dense dashboards; otherwise height grows per row. */
  height?: number;
  minHeight?: number;
  /** Per-row chart height; count-based charts are intentionally denser. */
  rowHeight?: number;
  heightPadding?: number;
  margin?: { top: number; right: number; bottom: number; left: number };
  /** Bar color per row; defaults to `value < 0 ? polarity color : chart-1`. */
  color?: (row: T) => string;
  /** How a negative row reads: a credit (`expense`, default, green) or an outflow (`cashflow`, crimson). */
  polarity?: ValuePolarity;
  /** Hatch a row that is projected, committed or unreconciled rather than settled. */
  pattern?: (row: T) => SunroomPattern | undefined;
  /** Card heading and meta, when the chart is not already under a section title. */
  title?: ReactNode;
  meta?: ReactNode;
  /** Draw the value as an inline SVG label at the bar's end. Off by default. */
  showValueLabel?: boolean;
  labelSkipWidth?: number;
  /** Formats the value for the axis, inline label, and default tooltip. Defaults to whole-dollar currency. */
  formatValue?: (value: number) => string;
  /** Inline bar-label formatter when its compact form differs from the tooltip. */
  formatLabel?: (value: number) => string;
  /** `axisBottom.format` override; the axis otherwise uses `nivoCurrencyAxis`. */
  axisBottomFormat?: (value: number) => string;
  /** Custom `axisLeft` tick (e.g. an icon + name glyph in place of plain text). */
  renderTick?: AxisLeft<T>["renderTick"];
  /** Tooltip identity content; defaults to the plain `labelKey` string. */
  renderLabel?: (row: T) => ReactNode;
  /** Full tooltip override, for rows whose copy isn't "label — formatted value". */
  tooltip?: (row: T) => ReactNode;
  onClick?: (row: T) => void;
  /** Compact bars pair each label with its exact value and keyboard action. */
  layout?: "chart" | "compact";
  selectedKey?: string;
  /** Screen-reader summary for a chart whose SVG labels are not enough context. */
  summary?: string;
  emptyIcon?: Icon;
  emptyTitle: string;
}

export function RankedBarBreakdown<T extends BarDatum>({
  data,
  valueKey,
  labelKey,
  idKey,
  topN = 12,
  height,
  minHeight = 240,
  rowHeight,
  heightPadding,
  margin = { top: 10, right: 40, bottom: 40, left: 160 },
  color,
  polarity = "expense",
  pattern,
  title,
  meta,
  showValueLabel = false,
  labelSkipWidth = 40,
  formatValue = (v) => formatCurrency(v),
  formatLabel,
  axisBottomFormat,
  renderTick,
  renderLabel,
  tooltip,
  onClick,
  layout = "chart",
  selectedKey,
  summary,
  emptyIcon,
  emptyTitle,
}: RankedBarBreakdownProps<T>) {
  const rows = useMemo(
    () =>
      [...data]
        .sort(
          (a, b) =>
            Math.abs(Number(b[valueKey])) - Math.abs(Number(a[valueKey])),
        )
        .slice(0, topN)
        .reverse(),
    [data, valueKey, topN],
  );

  if (rows.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={emptyIcon}
        message={emptyTitle}
      />
    );
  }

  const colorFor =
    color ??
    ((row: T) =>
      Number(row[valueKey]) < 0
        ? negativeChartColor(polarity)
        : "var(--chart-1)");
  const indexBy = idKey ?? labelKey;

  if (layout === "compact") {
    const maximum = Math.max(1, Math.abs(Number(rows.at(-1)?.[valueKey] ?? 0)));
    const displayRows = rows
      .slice()
      .reverse()
      .map((row) => ({
        row,
        display: formatValue(Number(row[valueKey])),
      }));
    const valueWidth = Math.max(
      ...displayRows.map(({ display }) => display.length),
    );
    const columns = {
      gridTemplateColumns: `minmax(0, 2fr) minmax(0, 1fr) ${valueWidth}ch`,
    };
    return (
      <ul aria-label={summary}>
        {displayRows.map(({ row, display }) => {
          const key = String(row[indexBy]);
          const value = Number(row[valueKey]);
          const selected = key === selectedKey;
          const contents = (
            <>
              <span className="min-w-0 text-left leading-snug">
                {renderLabel ? renderLabel(row) : String(row[labelKey])}
              </span>
              <span aria-hidden="true" className="h-1.5 rounded-sm bg-muted">
                <span
                  className="block h-full rounded-sm"
                  style={{
                    backgroundColor: colorFor(row),
                    width: `${(Math.abs(value) / maximum) * 100}%`,
                  }}
                />
              </span>
              <span className="text-right font-mono tabular-nums">
                {display}
              </span>
            </>
          );
          return (
            <li key={key}>
              {onClick ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-pressed={selected}
                  onClick={() => onClick(row)}
                  className="grid h-auto min-h-(--control-height-sm) w-full gap-2 py-1 whitespace-normal aria-pressed:bg-muted"
                  style={columns}
                >
                  {contents}
                </Button>
              ) : (
                <div
                  className="grid items-center gap-2 px-2 py-1"
                  style={columns}
                >
                  {contents}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  const ranked = rows.slice().reverse();
  const chartRows: ChartRowsDatum[] = ranked.map((row) => ({
    key: String(row[indexBy]),
    label: renderLabel ? renderLabel(row) : String(row[labelKey]),
    value: Number(row[valueKey]),
    color: colorFor(row),
    pattern: pattern?.(row),
    onSelect: onClick ? () => onClick(row) : undefined,
  }));
  const patterned = sunroomHatchDefs(
    chartRows.flatMap((row, index) =>
      row.pattern
        ? [
            {
              key: `${indexBy}-${index}`,
              color: row.color ?? "var(--chart-1)",
              pattern: row.pattern,
              match: (datum: { indexValue?: string | number }) =>
                String(datum.indexValue) === row.key,
            },
          ]
        : [],
    ),
  );

  const chart = (
    <HorizontalBarChart
      data={rows}
      {...patterned}
      height={height}
      minHeight={minHeight}
      rowHeight={rowHeight}
      heightPadding={heightPadding}
      keys={[valueKey]}
      indexBy={indexBy}
      margin={margin}
      padding={0.25}
      // SAFETY: Nivo invokes this callback with the same row objects supplied in `data`.
      colors={({ data: d }) => colorFor(d as T)}
      {...nivoBarChrome}
      axisBottom={
        axisBottomFormat
          ? { ...nivoCurrencyAxis, format: axisBottomFormat }
          : nivoCurrencyAxis
      }
      axisLeft={{
        tickSize: 0,
        tickPadding: 8,
        renderTick,
        format: renderTick
          ? undefined
          : (value: string | number) => {
              const text = String(value);
              return text.length > 26 ? `${text.slice(0, 25)}…` : text;
            },
      }}
      enableLabel={showValueLabel}
      label={
        showValueLabel
          ? (d) =>
              d.value != null && Number(d.value) > 0
                ? (formatLabel ?? formatValue)(Number(d.value))
                : ""
          : undefined
      }
      labelSkipWidth={showValueLabel ? labelSkipWidth : undefined}
      labelTextColor={showValueLabel ? "var(--background)" : undefined}
      enableGridX
      enableGridY={false}
      // SAFETY: Nivo's bar datum is the original generic row from `data`.
      onClick={onClick ? (bar) => onClick(bar.data as T) : undefined}
      tooltip={({ data: d }) => {
        // SAFETY: Nivo's tooltip datum is the original generic row from `data`.
        const row = d as T;
        if (tooltip) return <>{tooltip(row)}</>;
        return (
          <ChartTooltip className="flex items-center gap-2">
            <ChartSwatch color={colorFor(row)} />
            <span className="font-medium">
              {renderLabel ? renderLabel(row) : String(row[labelKey])}
            </span>
            <strong className="ml-auto pl-2">
              {formatValue(Number(row[valueKey]))}
            </strong>
          </ChartTooltip>
        );
      }}
      theme={nivoChartTheme}
    />
  );

  return (
    <NivoChartCard
      title={title}
      meta={meta}
      rows={chartRows}
      rowsLabel={summary ?? "Breakdown rows"}
      formatValue={formatValue}
      polarity={polarity}
      totalLabel={
        data.length > rows.length
          ? `Top ${rows.length} of ${data.length}`
          : "Total"
      }
    >
      {summary ? (
        <figure aria-label={summary} className="m-0">
          <figcaption className="sr-only">{summary}.</figcaption>
          {chart}
        </figure>
      ) : (
        chart
      )}
    </NivoChartCard>
  );
}

// ── CategoryDonut ────────────────────────────────────────────────────────────

interface CategoryDonutDatum {
  id: string;
  label: string;
  value: number;
  color: string;
  /** A projected or unreconciled slice draws hatched. */
  pattern?: SunroomPattern;
}

export interface CategoryDonutProps {
  data: CategoryDonutDatum[];
  height?: number;
  /** Center number when nothing is selected (usually a true net, which may
   * exceed the sum of the positive-only arcs — see each caller). */
  centerValue: number;
  centerLabel: string;
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  /** Extra content appended under the value/percentage line in the tooltip. */
  renderTooltipExtra?: (id: string) => ReactNode;
  emptyIcon: Icon;
  emptyTitle: string;
  title?: ReactNode;
  meta?: ReactNode;
}

/** Categorical stops, in order, for slices that arrive without distinct hues. */
const DONUT_PALETTE = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
] as const;

/**
 * Keep caller hues when every slice has its own; otherwise (one color reused
 * across slices, or missing) fall back to the categorical palette by rank so
 * neighbouring slices never blur together.
 */
function distinctSliceColors(data: readonly CategoryDonutDatum[]): string[] {
  const given = data.map((d) => d.color);
  const distinct =
    given.every((color) => Boolean(color)) &&
    new Set(given).size === given.length;
  if (distinct) return given;
  return data.map(
    (_, index) =>
      DONUT_PALETTE[index % DONUT_PALETTE.length] ?? "var(--chart-1)",
  );
}

/** Positive-arcs / net-center donut: the ring can only draw positive slices,
 * so the center label carries the true net across every bucket including
 * negative ones (refunds/credits) — see each caller for its own caption.
 * A legend beside the ring states every slice's value and share, so the
 * donut reads without hover; the ring itself never pops a slice out. */
export function CategoryDonut({
  data: rawData,
  height = 220,
  centerValue,
  centerLabel,
  selectedId,
  onSelect,
  renderTooltipExtra,
  emptyIcon,
  emptyTitle,
  title,
  meta,
}: CategoryDonutProps) {
  const data = useMemo(() => {
    const colors = distinctSliceColors(rawData);
    return rawData.map((d, index) => ({
      ...d,
      color: colors[index] ?? d.color,
    }));
  }, [rawData]);
  const total = useMemo(() => sumBy(data, (d) => d.value), [data]);
  const patterned = useMemo(
    () =>
      sunroomHatchDefs(
        data.flatMap((d) =>
          d.pattern ? [{ key: d.id, color: d.color, pattern: d.pattern }] : [],
        ),
      ),
    [data],
  );

  if (data.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={emptyIcon}
        message={emptyTitle}
      />
    );
  }

  const selected =
    selectedId != null ? data.find((d) => d.id === selectedId) : undefined;
  const centerText = selected ? selected.label : centerLabel;
  const shownCenterValue = selected?.value ?? centerValue;
  const shareOf = (value: number) => (value / (total || 1)) * 100;
  const sliceFill = (id: string, color: string) =>
    selected && selected.id !== id
      ? `color-mix(in oklab, ${color} 30%, var(--card))`
      : color;

  const rows: ChartRowsDatum[] = data.map((d) => ({
    key: d.id,
    label: d.label,
    value: d.value,
    color: d.color,
    pattern: d.pattern,
    detail: `${shareOf(d.value).toFixed(1)}% of the ring`,
    onSelect: onSelect ? () => onSelect(d.id) : undefined,
  }));

  const legend = (
    <ul
      data-slot="donut-legend"
      aria-label={`${centerLabel} by slice`}
      className="flex min-w-0 flex-col gap-0.5 self-center"
    >
      {data.map((d) => {
        const contents = (
          <>
            <ChartSwatch color={d.color} pattern={d.pattern} />
            <span className="min-w-0 flex-1 truncate text-left">{d.label}</span>
            <span className="font-mono text-xs text-foreground tabular-nums">
              {formatCurrency(d.value)}
            </span>
            <span className="w-11 text-right font-mono text-2xs text-muted-foreground tabular-nums">
              {Math.round(shareOf(d.value))}%
            </span>
          </>
        );
        const dimmed = selected != null && selected.id !== d.id;
        return (
          <li key={d.id} className={dimmed ? "opacity-55" : undefined}>
            {onSelect ? (
              <button
                type="button"
                aria-pressed={selected?.id === d.id}
                onClick={() => onSelect(d.id)}
                className="flex min-h-7 w-full items-center gap-2 rounded-control px-1.5 text-sm transition-colors hover:bg-well focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-pressed:bg-well max-sm:min-h-11"
              >
                {contents}
              </button>
            ) : (
              <div className="flex min-h-7 items-center gap-2 px-1.5 text-sm">
                {contents}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );

  return (
    <NivoChartCard
      title={title}
      meta={meta}
      rows={rows}
      rowsLabel={centerLabel}
      total={centerValue}
      totalLabel={centerLabel}
    >
      <div className="grid min-w-0 items-center gap-3 sm:grid-cols-[minmax(10rem,15rem)_minmax(0,1fr)]">
        <div
          style={{ height }}
          className={onSelect ? "min-w-0 [&_path]:cursor-pointer" : "min-w-0"}
        >
          <ResponsivePie
            {...nivoMotion}
            {...patterned}
            theme={nivoChartTheme}
            data={data}
            colors={(d) => sliceFill(String(d.id), d.data.color)}
            onClick={onSelect ? (d) => onSelect(String(d.id)) : undefined}
            // Selection dims the other slices instead of popping one out, so
            // no arc ever stays exploded after the pointer leaves.
            activeOuterRadiusOffset={0}
            activeInnerRadiusOffset={0}
            margin={{ top: 12, right: 12, bottom: 12, left: 12 }}
            innerRadius={0.64}
            padAngle={1.2}
            cornerRadius={2}
            borderWidth={1}
            borderColor="var(--card)"
            enableArcLinkLabels={false}
            enableArcLabels={false}
            tooltip={({ datum }) => (
              <ChartTooltip>
                <div className="flex items-center gap-2">
                  <ChartSwatch color={datum.data.color} />
                  <span className="font-medium">{datum.label}</span>
                  <strong className="ml-auto pl-2">
                    {formatCurrency(datum.value)}
                  </strong>
                </div>
                <div className="text-muted-foreground">
                  {shareOf(datum.value).toFixed(1)}% of{" "}
                  {centerLabel.toLowerCase()}
                </div>
                {renderTooltipExtra?.(String(datum.id))}
              </ChartTooltip>
            )}
            layers={[
              "arcs",
              ({ centerX, centerY }) => (
                <text
                  x={centerX}
                  y={centerY}
                  textAnchor="middle"
                  dominantBaseline="central"
                  style={{ fill: "var(--foreground-strong)" }}
                >
                  <tspan
                    x={centerX}
                    dy="-0.45em"
                    className="font-mono text-lg tabular-nums"
                  >
                    {formatCurrency(shownCenterValue)}
                  </tspan>
                  <tspan
                    x={centerX}
                    dy="1.5em"
                    className="font-sans text-2xs"
                    style={{ fill: "var(--muted-foreground)" }}
                  >
                    {centerText}
                  </tspan>
                </text>
              ),
            ]}
          />
        </div>
        {legend}
      </div>
    </NivoChartCard>
  );
}

// ── SpendTrend ───────────────────────────────────────────────────────────────

type LineProps = ComponentProps<typeof ResponsiveLine>;

interface SpendTrendProps extends Pick<
  LineProps,
  | "data"
  | "margin"
  | "xScale"
  | "xFormat"
  | "yScale"
  | "axisBottom"
  | "colors"
  | "areaOpacity"
  | "legends"
  | "markers"
  | "pointColor"
  | "pointBorderColor"
> {
  /** Skip zero-value points in the per-series slice tooltip. */
  filterZeroValues?: boolean;
  seriesLabelClassName?: string;
  /** The exact breakdown the Rows/Chart toggle shows. */
  rows: ChartRowsDatum[];
  rowsLabel: string;
  /** Defaults to the sum of the rows; null for a running total. */
  total?: number | null;
  title?: ReactNode;
  meta?: ReactNode;
}

/** Shared Nivo line defaults and currency slice-tooltip for spend trends. */
export function SpendTrend({
  filterZeroValues = false,
  seriesLabelClassName,
  rows,
  rowsLabel,
  total,
  title,
  meta,
  ...props
}: SpendTrendProps) {
  return (
    <NivoChartCard
      title={title}
      meta={meta}
      rows={rows}
      rowsLabel={rowsLabel}
      total={total}
    >
      <div className="h-[300px]">
        <ResponsiveLine
          {...nivoMotion}
          axisLeft={{ format: (value: number) => formatCurrency(value, 0) }}
          enableArea
          areaOpacity={0.12}
          lineWidth={2}
          pointSize={5}
          pointColor="var(--card)"
          pointBorderWidth={2}
          pointBorderColor={{ from: "serieColor" }}
          useMesh
          enableSlices="x"
          sliceTooltip={({ slice }) => (
            <ChartTooltip>
              <div className="mb-1 font-medium">
                {slice.points[0]?.data.xFormatted}
              </div>
              {slice.points
                .filter(
                  (point) => !filterZeroValues || Number(point.data.y) > 0,
                )
                .map((point) => (
                  <div key={point.id} className="flex items-center gap-2">
                    <div
                      className="size-2.5 rounded-full"
                      style={{ backgroundColor: point.seriesColor }}
                    />
                    <span className={seriesLabelClassName}>
                      {point.seriesId}
                    </span>
                    <strong className="ml-auto pl-2">
                      {formatCurrency(Number(point.data.y))}
                    </strong>
                  </div>
                ))}
            </ChartTooltip>
          )}
          theme={nivoChartTheme}
          {...props}
        />
      </div>
    </NivoChartCard>
  );
}
