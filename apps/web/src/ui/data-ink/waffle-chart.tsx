import { cn } from "cn";
import type { ReactNode } from "react";

import { CHART_PALETTE_VARS } from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";

import { ChartSwatch } from "./chart-card";

export interface WaffleSegment {
  key: string;
  label: string;
  value: number;
  /** Optional quiet subline under the legend label (e.g. `"14 items · 14%"`). */
  detail?: ReactNode;
  /** CSS color token; defaults to the Rich Orchard `--chart-1..6` sequence. */
  color?: string;
}

export interface WaffleChartProps {
  segments: readonly WaffleSegment[];
  /** Capacity represented by all 100 cells; defaults to the sum of segment values. */
  total?: number;
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Right-aligned header readout (e.g. `"76 / 100"`). */
  summary?: ReactNode;
  /** Optional footer actions (pill buttons). */
  actions?: ReactNode;
  ariaLabel?: string;
  className?: string;
}

const CELL_COUNT = 100;

/**
 * Allocate 100 discrete unit-grid cells using the largest-remainder method so
 * every positive segment with share >= 0.5% earns a clean integer cell count
 * and occupied cells never exceed 100.
 */
const positiveFinite = (value: number) =>
  Number.isFinite(value) && value > 0 ? value : 0;

export function allocateWaffleCells(
  segments: readonly Pick<WaffleSegment, "key" | "value">[],
  total?: number,
): { counts: Map<string, number>; filled: number; basis: number } {
  const positive = segments.map((s) => ({
    key: s.key,
    value: positiveFinite(s.value),
  }));
  const sum = positive.reduce((acc, s) => acc + s.value, 0);
  const basis = Math.max(positiveFinite(total ?? 0), sum);
  const counts = new Map<string, number>();
  if (basis <= 0) return { counts, filled: 0, basis: 0 };

  const targetFilled = Math.min(
    CELL_COUNT,
    Math.round((sum / basis) * CELL_COUNT),
  );
  const exact = positive.map((s) => {
    const raw = (s.value / basis) * CELL_COUNT;
    const base = Math.floor(raw);
    return { key: s.key, base, rem: raw - base, value: s.value };
  });

  let allocated = exact.reduce((acc, item) => acc + item.base, 0);
  const byRemainder = [...exact].sort((a, b) => b.rem - a.rem);
  for (const item of byRemainder) {
    if (allocated >= targetFilled) break;
    if (item.value <= 0) continue;
    item.base += 1;
    allocated += 1;
  }

  // Ensure a tiny non-zero segment still shows at least 1 cell when room exists.
  for (const item of exact) {
    if (item.value > 0 && item.base === 0) {
      const donor = [...exact]
        .filter((candidate) => candidate.base > 1)
        .sort((a, b) => b.base - a.base)[0];
      if (donor) {
        donor.base -= 1;
        item.base = 1;
      } else if (allocated < CELL_COUNT) {
        item.base = 1;
        allocated += 1;
      }
    }
  }

  for (const item of exact) counts.set(item.key, item.base);
  return { counts, filled: allocated, basis };
}

/**
 * 10×10 rounded-square unit grid for pantry fullness, budget utilization,
 * macro splits, and quota/context breakdowns. Pairs Rich Orchard graphical
 * fills with crisp ink legend rows.
 */
export function WaffleChart({
  segments,
  total,
  title,
  subtitle,
  summary,
  actions,
  ariaLabel,
  className,
}: WaffleChartProps) {
  const { counts, basis } = allocateWaffleCells(segments, total);
  const resolved = segments.map((segment, index) => ({
    ...segment,
    color:
      segment.color ??
      CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length] ??
      "var(--chart-1)",
    cells: counts.get(segment.key) ?? 0,
    pct:
      basis > 0 ? Math.round((positiveFinite(segment.value) / basis) * 100) : 0,
  }));

  const cells: { id: string; color: string | null }[] = [];
  for (const seg of resolved) {
    for (let i = 0; i < seg.cells && cells.length < CELL_COUNT; i += 1) {
      cells.push({ id: `${seg.key}-${i}`, color: seg.color });
    }
  }
  for (let i = cells.length; i < CELL_COUNT; i += 1) {
    cells.push({ id: `empty-${i}`, color: null });
  }

  const label =
    ariaLabel ?? resolved.map((seg) => `${seg.label} ${seg.pct}%`).join(", ");

  return (
    <div
      data-slot="waffle-chart"
      className={cn("flex min-w-0 flex-col gap-3", className)}
    >
      {title != null || subtitle != null || summary != null ? (
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          <div className="min-w-0 truncate text-sm">
            {title != null ? (
              <span className="font-semibold tracking-[-0.015em] text-foreground-strong">
                {title}
              </span>
            ) : null}
            {subtitle != null ? (
              <span className="text-muted-foreground">
                {title != null ? " · " : ""}
                {subtitle}
              </span>
            ) : null}
          </div>
          {summary != null ? (
            <div className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
              {summary}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="@container min-w-0">
        <div className="grid min-w-0 items-center gap-4 @md:grid-cols-[8.5rem_minmax(0,1fr)]">
          <figure
            aria-label={label}
            data-slot="waffle-grid"
            className="m-0 grid w-[8.5rem] shrink-0 grid-cols-10 gap-[3px]"
          >
            {cells.map((cell) => (
              <span
                key={cell.id}
                aria-hidden="true"
                className={cn(
                  "aspect-square rounded-[3px]",
                  cell.color == null &&
                    "bg-fill-2 ring-1 ring-ink-edge ring-inset",
                )}
                style={
                  cell.color != null
                    ? { backgroundColor: cell.color }
                    : undefined
                }
              />
            ))}
          </figure>

          <ul className="flex min-w-0 flex-col gap-2">
            {resolved.map((seg) => (
              <li
                key={seg.key}
                className="flex min-w-0 items-start gap-2 text-xs leading-tight"
              >
                <ChartSwatch color={seg.color} className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground-strong">
                    {seg.label}
                  </div>
                  <div className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {seg.detail ?? `${formatCount(seg.value)} · ${seg.pct}%`}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {actions != null ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          {actions}
        </div>
      ) : null}
    </div>
  );
}
