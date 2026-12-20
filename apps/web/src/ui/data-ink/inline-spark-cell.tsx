import { cn } from "cn";
import type { ReactNode } from "react";

import { EChartSparkBars } from "./spark-echarts";
import type { ValuePolarity } from "./spark-options";

export interface InlineSparkCellProps {
  /** Right-aligned primary figure or label (kept on one line). */
  value: ReactNode;
  /** Accessible name for the sparkbar when rendering `values`. */
  label?: string;
  /** Optional custom micro-chart node (e.g. a range pill or sparkline). */
  spark?: ReactNode;
  /** Series values for the built-in 16px-tall sparkbar. */
  values?: readonly (number | null)[];
  /** Optional aligned period keys to join the nearest `SeriesCursorProvider`. */
  periods?: readonly string[];
  formatValue?: (value: number) => string;
  describe?: (index: number) => string;
  partialLast?: boolean;
  polarity?: ValuePolarity;
  color?: string;
  sparkWidth?: number;
  className?: string;
  valueClassName?: string;
}

/**
 * Single-line horizontal midline cell (`[short sparkbar | right-aligned figure]`)
 * sized for 28px Compact table rows so micro-charts never clip vertically inside
 * `contain: strict` cells.
 */
export function InlineSparkCell({
  value,
  label = "Trend",
  spark,
  values,
  periods,
  formatValue,
  describe,
  partialLast,
  polarity,
  color,
  sparkWidth = 48,
  className,
  valueClassName,
}: InlineSparkCellProps) {
  return (
    <span
      data-slot="inline-spark-cell"
      className={cn(
        "inline-flex h-5 max-h-6 w-full min-w-0 items-center justify-end gap-2 leading-none whitespace-nowrap",
        className,
      )}
    >
      {spark ? (
        <span className="inline-flex h-4 shrink-0 items-center">{spark}</span>
      ) : values && values.length > 0 ? (
        <EChartSparkBars
          values={values}
          periods={periods}
          label={label}
          formatValue={formatValue}
          describe={describe}
          partialLast={partialLast}
          polarity={polarity}
          color={color}
          width={sparkWidth}
          height={16}
        />
      ) : null}
      <span
        className={cn(
          "shrink-0 text-right font-mono text-xs font-normal text-foreground tabular-nums",
          valueClassName,
        )}
      >
        {value}
      </span>
    </span>
  );
}
