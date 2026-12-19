import { cn } from "cn";
import type { ReactNode } from "react";

const DEFAULT_RANGE_PILL_WIDTH = 112;
const DEFAULT_RANGE_PILL_LABEL_WIDTH = 128;

export interface RangePillCellProps {
  /** Pill graphic (for example `<EChartRangePill />`). Omitting keeps the shared X origin. */
  pill?: ReactNode;
  /** Numeric readout rendered in the fixed-width right-aligned slot. */
  label: ReactNode;
  /** Fixed pixel width of the pill track slot so every row shares one X origin. */
  pillWidth?: number;
  /** Fixed pixel width of the readout slot so variable text lengths never shift the pill. */
  labelWidth?: number;
  /** Spoken summary for assistive technology on the cell container. */
  "aria-label"?: string;
  className?: string;
}

/**
 * Aligned table cell pairing a fixed-width shared-scale range pill slot with a
 * fixed-width right-aligned tabular mono readout so rows share one X origin.
 */
export function RangePillCell({
  pill,
  label,
  pillWidth = DEFAULT_RANGE_PILL_WIDTH,
  labelWidth = DEFAULT_RANGE_PILL_LABEL_WIDTH,
  "aria-label": ariaLabel,
  className,
}: RangePillCellProps) {
  return (
    <div
      data-slot="range-pill-cell"
      aria-label={ariaLabel}
      className={cn("inline-flex items-center justify-end gap-2", className)}
    >
      <span
        aria-hidden={pill == null ? true : undefined}
        className="hidden shrink-0 items-center md:inline-flex"
        style={{ width: pillWidth }}
      >
        {pill}
      </span>
      <span
        className="shrink-0 text-right font-mono whitespace-nowrap tabular-nums"
        style={{ width: labelWidth }}
      >
        {label}
      </span>
    </div>
  );
}

export interface RangePillScaleHeaderProps {
  /** Column heading rendered above the pill scale ticks. */
  title: ReactNode;
  /** Left scale tick label (for example `"0d"`). */
  minLabel: string;
  /** Right scale tick label (for example `"18d"`). */
  maxLabel: string;
  /** Matches `RangePillCell.pillWidth` so ticks sit directly over the track. */
  pillWidth?: number;
  /** Matches `RangePillCell.labelWidth` so the track aligns with rows beneath. */
  labelWidth?: number;
  className?: string;
}

/** Column header helper placing subtle min/max scale ticks above a `RangePillCell` track. */
export function RangePillScaleHeader({
  title,
  minLabel,
  maxLabel,
  pillWidth = DEFAULT_RANGE_PILL_WIDTH,
  labelWidth = DEFAULT_RANGE_PILL_LABEL_WIDTH,
  className,
}: RangePillScaleHeaderProps) {
  return (
    <div
      data-slot="range-pill-scale-header"
      className={cn("inline-flex flex-col items-end gap-0.5", className)}
    >
      <span>{title}</span>
      <div className="hidden items-center gap-2 md:flex">
        <span
          className="flex items-center justify-between font-mono text-2xs leading-none font-normal text-muted-foreground tabular-nums"
          style={{ width: pillWidth }}
        >
          <span>{minLabel}</span>
          <span>{maxLabel}</span>
        </span>
        <span aria-hidden="true" style={{ width: labelWidth }} />
      </div>
    </div>
  );
}
