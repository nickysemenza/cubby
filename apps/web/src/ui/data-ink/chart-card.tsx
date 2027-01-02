import { cn } from "cn";
import { type CSSProperties, type ReactNode, useId, useState } from "react";

import type { SunroomPattern } from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import type { ValuePolarity } from "~/ui/data-ink/spark-options";
import { Button } from "~/ui/primitives/button";
import { Panel } from "~/ui/surfaces/panel";

/** One line of a chart's exact tabular breakdown. */
export type ChartRowsDatum = {
  key: string;
  label: ReactNode;
  value: number | null;
  /** Optional per-row formatter for mixed-unit charts. */
  formatValue?: (value: number | null) => string;
  /** The series hue; the swatch and the CSS bar take it. */
  color?: string;
  /** A projected, committed or unreconciled amount draws hatched. */
  pattern?: SunroomPattern;
  /** A quiet second line: a count, a share, a date. */
  detail?: ReactNode;
  /** The same action a click on the chart mark runs. */
  onSelect?: () => void;
};

/** A swatch or bar fill: solid, or the hatch/dot texture the chart draws. */
export function patternFill(
  color: string,
  pattern?: SunroomPattern,
): CSSProperties {
  if (pattern === "hatch") {
    return {
      backgroundColor: "var(--card)",
      backgroundImage: `repeating-linear-gradient(-45deg, ${color} 0 2px, transparent 2px 5px)`,
      boxShadow: `inset 0 0 0 1px ${color}`,
    };
  }
  if (pattern === "dots") {
    return {
      backgroundColor: "var(--card)",
      backgroundImage: `radial-gradient(${color} 1px, transparent 1.4px)`,
      backgroundSize: "4px 4px",
      boxShadow: `inset 0 0 0 1px ${color}`,
    };
  }
  return { backgroundColor: color };
}

/** The chart mark a legend key stands for: a filled area, or a line series. */
type ChartSwatchMark = "fill" | "line" | "dashed-line";

/** A legend key drawn like its series: a filled square, or a short line. */
export function ChartSwatch({
  color,
  mark = "fill",
  pattern,
  className,
}: {
  color: string;
  mark?: ChartSwatchMark;
  /** The texture of a filled mark. */
  pattern?: SunroomPattern;
  className?: string;
}) {
  if (mark === "fill")
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-block size-2.5 shrink-0 rounded-[3px]",
          className,
        )}
        style={patternFill(color, pattern)}
      />
    );
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block h-0 w-3.5 shrink-0 border-t-2", className)}
      style={{
        borderTopColor: color,
        borderTopStyle: mark === "dashed-line" ? "dashed" : "solid",
      }}
    />
  );
}

export interface ChartInlineLegendItem {
  key: string;
  label: ReactNode;
  value?: ReactNode;
  color: string;
  mark?: ChartSwatchMark;
  pattern?: SunroomPattern;
}

/** Compact inline swatch + muted label + regular tabular value legend strip. */
export function ChartInlineLegend({
  items,
  className,
}: {
  items: readonly ChartInlineLegendItem[];
  className?: string;
}) {
  if (items.length === 0) return null;
  return (
    <ul
      data-slot="chart-inline-legend"
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-2 text-xs",
        className,
      )}
    >
      {items.map((item) => (
        <li key={item.key} className="inline-flex items-center gap-1.5">
          <ChartSwatch
            color={item.color}
            mark={item.mark}
            pattern={item.pattern}
          />
          <span className="text-muted-foreground">{item.label}</span>
          {item.value != null ? (
            <span className="font-mono font-normal text-foreground-strong tabular-nums">
              {item.value}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** Ink for a negative figure under a polarity: a credit reads green, an outflow crimson. */
export function negativeChartColor(polarity: ValuePolarity): string {
  return polarity === "cashflow" ? "var(--destructive)" : "var(--positive)";
}

/**
 * The exact breakdown behind a chart: label, a pure-CSS bar scaled to the
 * largest absolute value, the formatted figure, and a total line. Semantic
 * list rows rather than a table, so a long label wraps beside its bar. When
 * the rows carry both signs, every bar hangs off one shared zero line.
 */
export function ChartRows({
  rows,
  label,
  formatValue = (value) => formatCurrency(value),
  total = null,
  totalLabel = "Total",
  polarity = "expense",
}: {
  rows: readonly ChartRowsDatum[];
  label: string;
  formatValue?: (value: number) => string;
  total?: number | null;
  totalLabel?: string;
  polarity?: ValuePolarity;
}) {
  let mostPositive = 0;
  let mostNegative = 0;
  for (const { value } of rows) {
    if (value === null || !Number.isFinite(value)) continue;
    mostPositive = Math.max(mostPositive, value);
    mostNegative = Math.max(mostNegative, -value);
  }
  const maximum = Math.max(1, mostPositive, mostNegative);
  const mixed = mostPositive > 0 && mostNegative > 0;
  const zero = mixed ? (mostNegative / (mostNegative + mostPositive)) * 100 : 0;
  const span = mixed ? mostNegative + mostPositive : maximum;
  const grid =
    "grid min-h-9 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-3 @min-[20rem]/rows:grid-cols-[minmax(0,1.6fr)_minmax(3rem,1fr)_6.5rem]";
  if (rows.length === 0) {
    return (
      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
        Nothing to break down.
      </p>
    );
  }
  return (
    <div className="@container/rows min-w-0">
      <ul aria-label={label} className="min-w-0">
        {rows.map((row) => {
          const val = row.value;
          const isNull = val === null || !Number.isFinite(val);
          const negative = !isNull && val < 0;
          const color =
            row.color ??
            (negative ? negativeChartColor(polarity) : "var(--chart-1)");
          const share = isNull ? 0 : (Math.abs(val) / span) * 100;
          const width = `${share}%`;
          const formatted = row.formatValue
            ? row.formatValue(val)
            : isNull
              ? "—"
              : formatValue(val);
          const contents = (
            <>
              <span className="flex min-w-0 items-start gap-2 text-left">
                <ChartSwatch
                  color={color}
                  pattern={row.pattern}
                  className="mt-1"
                />
                <span className="min-w-0">
                  <span className="block leading-snug break-words">
                    {row.label}
                  </span>
                  {row.detail != null ? (
                    <span className="block text-2xs text-muted-foreground">
                      {row.detail}
                    </span>
                  ) : null}
                </span>
              </span>
              {mixed ? (
                <span
                  aria-hidden="true"
                  className="relative hidden h-2 min-w-0 overflow-hidden rounded-full bg-well @min-[20rem]/rows:block"
                >
                  <span
                    className="absolute inset-y-0 block"
                    style={{
                      ...(negative
                        ? { right: `${100 - zero}%` }
                        : { left: `${zero}%` }),
                      width,
                      ...patternFill(color, row.pattern),
                    }}
                  />
                  <span
                    data-slot="chart-rows-zero"
                    className="absolute -inset-y-px w-px bg-hairline-strong"
                    style={{ left: `${zero}%` }}
                  />
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className={cn(
                    "hidden h-2 min-w-0 overflow-hidden rounded-full bg-well @min-[20rem]/rows:flex",
                    negative && "justify-end",
                  )}
                >
                  <span
                    className="block h-full rounded-full"
                    style={{ width, ...patternFill(color, row.pattern) }}
                  />
                </span>
              )}
              <span
                className={cn(
                  "text-right font-mono text-sm whitespace-nowrap tabular-nums",
                  isNull || val === 0
                    ? "text-muted-foreground"
                    : negative
                      ? polarity === "cashflow"
                        ? "text-destructive"
                        : "text-positive"
                      : "text-foreground",
                )}
              >
                {formatted}
              </span>
            </>
          );
          return (
            <li
              key={row.key}
              className="border-b border-hairline-soft last:border-b-0"
            >
              {row.onSelect ? (
                <button
                  type="button"
                  onClick={row.onSelect}
                  className={cn(
                    grid,
                    "w-full rounded-well py-1.5 text-sm transition-colors hover:bg-well focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
                  )}
                >
                  {contents}
                </button>
              ) : (
                <div className={cn(grid, "py-1.5 text-sm")}>{contents}</div>
              )}
            </li>
          );
        })}
      </ul>
      {total !== null ? (
        <p
          className={cn(
            grid,
            "mt-1 rounded-well bg-well py-1.5 text-sm font-semibold",
          )}
        >
          <span>{totalLabel}</span>
          <span aria-hidden="true" className="hidden @min-[20rem]/rows:block" />
          <span className="text-right font-mono font-normal tabular-nums">
            {formatValue(total)}
          </span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * Orchard chart card: a sheet with a header (title, meta, controls) and the
 * universal Rows/Chart flip, which swaps the chart for its exact tabular
 * breakdown with a total. The chart stays the default; the rows view is the
 * accessible, copyable twin, not a summary.
 */
export function ChartCard({
  eyebrow,
  hero,
  title,
  meta,
  readout,
  controls,
  rows,
  rowsLabel,
  formatValue = (value) => formatCurrency(value),
  total,
  totalLabel = "Total",
  legend,
  polarity = "expense",
  initialView = "chart",
  hideRowsToggle = false,
  bare = false,
  footer,
  children,
  className,
}: {
  /** Quiet timeframe or descriptor line stacked directly above `hero`. */
  eyebrow?: ReactNode;
  /** Prominent tabular KPI figure paired with `eyebrow` (e.g. `"$3,842"`). */
  hero?: ReactNode;
  title?: ReactNode;
  meta?: ReactNode;
  /** Live scrubbing readout rendered in the header without nesting inside `<h3>`. */
  readout?: ReactNode;
  /** Segmented pickers, filters, or overflow menu beside the Rows flip. */
  controls?: ReactNode;
  rows: readonly ChartRowsDatum[];
  /** Accessible name of the rows list, such as "Net spend by vendor". */
  rowsLabel: string;
  formatValue?: (value: number) => string;
  /** Defaults to the sum of the rows; null hides the total line. */
  total?: number | null;
  totalLabel?: string;
  /** A swatch legend under the chart; the rows view carries its own swatches. */
  legend?: ReactNode;
  /** How a negative row reads: a credit (`expense`, default) or an outflow (`cashflow`). */
  polarity?: ValuePolarity;
  /** Initial panel view (e.g. `"rows"` on narrow containers for Sankey). */
  initialView?: "chart" | "rows";
  /** Omit the Rows/Chart flip when the card displays an empty state. */
  hideRowsToggle?: boolean;
  /** Render without an outer Panel surface when already embedded inside a card/band. */
  bare?: boolean;
  /** Optional footer slot (e.g. collapsible disclosure for excluded paths). */
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const [view, setView] = useState<"chart" | "rows">(initialView);
  const panelId = useId();
  const shownTotal =
    total === undefined
      ? rows.reduce<number | null>(
          (sum, row) =>
            row.value !== null && Number.isFinite(row.value)
              ? (sum ?? 0) + row.value
              : sum,
          null,
        )
      : total;
  const content = (
    <>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        {eyebrow != null ||
        hero != null ||
        title != null ||
        meta != null ||
        readout != null ? (
          <div className="min-w-[10rem] flex-1 basis-40">
            {eyebrow != null ? (
              <div className="text-xs font-medium text-muted-foreground">
                {eyebrow}
              </div>
            ) : null}
            {hero != null ? (
              <div className="mt-0.5 font-mono text-xl font-normal tracking-[-0.03em] text-foreground-strong tabular-nums">
                {hero}
              </div>
            ) : null}
            {title != null ? (
              <h3 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
                {title}
              </h3>
            ) : null}
            {readout}
            {meta != null ? (
              <div className="text-xs text-muted-foreground">{meta}</div>
            ) : null}
          </div>
        ) : (
          <span aria-hidden="true" />
        )}
        {controls != null || !hideRowsToggle ? (
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {controls}
            {!hideRowsToggle ? (
              /* The button names the view it switches to. */
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-controls={panelId}
                onClick={() => setView(view === "chart" ? "rows" : "chart")}
                className="rounded-full px-3 font-sans"
                title={
                  view === "chart"
                    ? "Show the exact rows behind this chart"
                    : "Show the chart"
                }
              >
                {view === "chart" ? "Rows" : "Chart"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div id={panelId} className="min-w-0">
        {view === "chart" ? (
          <>
            {children}
            {legend}
          </>
        ) : (
          <ChartRows
            rows={rows}
            label={rowsLabel}
            formatValue={formatValue}
            total={shownTotal}
            totalLabel={totalLabel}
            polarity={polarity}
          />
        )}
      </div>
      {footer}
    </>
  );
  if (bare) {
    return (
      <div
        data-slot="chart-card"
        data-view={view}
        className={cn("flex min-w-0 flex-col gap-3", className)}
      >
        {content}
      </div>
    );
  }
  return (
    <Panel
      tone="default"
      flush
      data-slot="chart-card"
      data-view={view}
      className={cn("flex min-w-0 flex-col gap-3 p-4", className)}
    >
      {content}
    </Panel>
  );
}
