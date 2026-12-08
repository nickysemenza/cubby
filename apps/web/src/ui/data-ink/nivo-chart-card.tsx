import { cn } from "cn";
import { type CSSProperties, type ReactNode, useId, useState } from "react";

import type { SunroomPattern } from "~/lib/nivo-theme";
import { formatCurrency } from "~/lib/number-format";
import type { ValuePolarity } from "~/ui/data-ink/spark-bars";
import { Button } from "~/ui/primitives/button";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

/** One line of a chart's exact tabular breakdown. */
export type ChartRowsDatum = {
  key: string;
  label: ReactNode;
  value: number;
  /** The series hue; the swatch and the CSS bar take it. */
  color?: string;
  /** A projected, committed or unreconciled amount draws hatched. */
  pattern?: SunroomPattern;
  /** A quiet second line: a count, a share, a date. */
  detail?: ReactNode;
  /** The same action a click on the chart mark runs. */
  onSelect?: () => void;
};

/** A swatch or bar fill: solid, or the hatch/dot texture the chart's defs draw. */
function patternFill(color: string, pattern?: SunroomPattern): CSSProperties {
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

export function ChartSwatch({
  color,
  pattern,
  className,
}: {
  color: string;
  pattern?: SunroomPattern;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2.5 shrink-0 rounded-[3px]", className)}
      style={patternFill(color, pattern)}
    />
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
function ChartRows({
  rows,
  label,
  formatValue,
  total,
  totalLabel,
  polarity,
}: {
  rows: readonly ChartRowsDatum[];
  label: string;
  formatValue: (value: number) => string;
  total: number | null;
  totalLabel: string;
  polarity: ValuePolarity;
}) {
  const maximum = Math.max(1, ...rows.map((row) => Math.abs(row.value)));
  const mostPositive = Math.max(0, ...rows.map((row) => row.value));
  const mostNegative = Math.max(0, ...rows.map((row) => -row.value));
  const mixed = mostPositive > 0 && mostNegative > 0;
  // Zero line as a share of the track from the left, for mixed-sign rows.
  const zero = mixed ? (mostNegative / (mostNegative + mostPositive)) * 100 : 0;
  const span = mixed ? mostNegative + mostPositive : maximum;
  const grid =
    "grid min-h-9 grid-cols-[minmax(0,1.6fr)_minmax(3rem,1fr)_auto] items-center gap-x-3 px-2.5";
  if (rows.length === 0) {
    return (
      <p className="px-2.5 py-6 text-center text-sm text-muted-foreground">
        Nothing to break down.
      </p>
    );
  }
  return (
    <div className="min-w-0">
      <ul aria-label={label} className="min-w-0">
        {rows.map((row) => {
          const negative = row.value < 0;
          const color =
            row.color ??
            (negative ? negativeChartColor(polarity) : "var(--chart-1)");
          const share = (Math.abs(row.value) / span) * 100;
          const width = `${row.value === 0 ? 0 : Math.max(1.5, share)}%`;
          const contents = (
            <>
              <span className="flex min-w-0 items-start gap-2 text-left">
                <ChartSwatch
                  color={color}
                  pattern={row.pattern}
                  className="mt-[3px]"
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
                  className="relative block h-2 min-w-0 overflow-hidden rounded-full bg-well"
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
                    "flex h-2 min-w-0 overflow-hidden rounded-full bg-well",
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
                  "text-right font-mono text-sm tabular-nums",
                  negative
                    ? polarity === "cashflow"
                      ? "text-destructive"
                      : "text-positive"
                    : "text-foreground",
                )}
              >
                {formatValue(row.value)}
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
                    "w-full rounded-well py-1.5 text-sm transition-colors hover:bg-well focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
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
          <span aria-hidden="true" />
          <span className="text-right font-mono font-normal tabular-nums">
            {formatValue(total)}
          </span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * Sunroom chart card: a sheet with a header (title, meta, controls) and the
 * universal Rows/Chart flip, which swaps the nivo chart for its exact tabular
 * breakdown with a total. The chart stays the default; the rows view is the
 * accessible, copyable twin, not a summary.
 */
export function NivoChartCard({
  title,
  meta,
  controls,
  rows,
  rowsLabel,
  formatValue = (value) => formatCurrency(value),
  total,
  totalLabel = "Total",
  legend,
  polarity = "expense",
  children,
  className,
}: {
  title?: ReactNode;
  meta?: ReactNode;
  /** Segmented pickers or filters beside the flip. */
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
  children: ReactNode;
  className?: string;
}) {
  const [view, setView] = useState<"chart" | "rows">("chart");
  const panelId = useId();
  const shownTotal =
    total === undefined ? rows.reduce((sum, row) => sum + row.value, 0) : total;
  return (
    <SunroomSheet
      data-slot="nivo-chart-card"
      data-view={view}
      className={cn("flex min-w-0 flex-col gap-2 p-3", className)}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        {title != null || meta != null ? (
          <div className="min-w-0">
            {title != null ? (
              <h3 className="text-sm font-semibold tracking-[-0.01em] text-foreground-strong">
                {title}
              </h3>
            ) : null}
            {meta != null ? (
              <div className="text-xs text-muted-foreground">{meta}</div>
            ) : null}
          </div>
        ) : (
          <span aria-hidden="true" />
        )}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {controls}
          {/* The button names the view it switches to. */}
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-controls={panelId}
            onClick={() => setView(view === "chart" ? "rows" : "chart")}
            className="px-2 font-sans"
            title={
              view === "chart"
                ? "Show the exact rows behind this chart"
                : "Show the chart"
            }
          >
            {view === "chart" ? "Rows" : "Chart"}
          </Button>
        </div>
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
    </SunroomSheet>
  );
}
