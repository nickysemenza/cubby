import type { WorkedBy } from "@cubby/schemas/project-report";
import { WORKED_BY_LABELS } from "@cubby/schemas/project-report";
import { cn } from "cn";
import type { ReactNode } from "react";

import type { SunroomPattern } from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartSwatch, patternFill } from "~/ui/data-ink/chart-card";
import { HEAT_CLASSES, heatBucket } from "~/ui/data-ink/heat-scale";

export const money = (value: number) => formatCurrency(value, 0);
export const moneyRange = (range: { low: number; high: number }) =>
  range.low === range.high
    ? money(range.low)
    : `${money(range.low)} to ${money(range.high)}`;

/** An estimated total, to two figures. It is not known any closer than that. */
export const roundedMoney = (value: number) =>
  money(Number(value.toPrecision(2)));
export const roundedRange = (range: { low: number; high: number }) =>
  range.low === range.high
    ? roundedMoney(range.low)
    : `${roundedMoney(range.low)} to ${roundedMoney(range.high)}`;

/** A money cell shaded by size. A net refund is outlined, never a paler shade. */
export const heatCellClass = (value: number, max: number) =>
  cn(
    "rounded-chip [print-color-adjust:exact]",
    HEAT_CLASSES[heatBucket(value, max)],
    value < 0 && "ring-1 ring-border ring-inset",
  );

/** Paid is solid; anything estimated is dotted, everywhere in the report. */
export const PAID_COLOR = "var(--series-2)";
export const ESTIMATE_COLOR = "var(--series-1)";

/** Warm is the household's own work, blue is a hired crew's. */
export const WORKED_BY_COLOR = {
  self: "var(--series-2)",
  mostly_self: "color-mix(in oklch, var(--series-2) 52%, var(--card))",
  shared: "var(--series-6)",
  hired: "var(--series-1)",
} as const satisfies Record<WorkedBy, string>;

export function WorkedByLabel({ value }: { value: WorkedBy }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <ChartSwatch color={WORKED_BY_COLOR[value]} />
      {WORKED_BY_LABELS[value]}
    </span>
  );
}

/** A chapter of the report: a serif heading, an optional lead, its content. */
export function ReportSection({
  id,
  title,
  lead,
  aside,
  children,
}: {
  id: string;
  title: string;
  lead?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      data-report-section={id}
      aria-label={title}
      className="flex min-w-0 scroll-mt-[calc(var(--app-chrome-top)+1rem)] break-inside-avoid flex-col gap-4 print:block"
    >
      <div className="flex break-after-avoid flex-col gap-1.5 print:mb-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h3 className="font-editorial text-[1.625rem]/8 font-medium text-balance">
            {title}
          </h3>
          {aside}
        </div>
        {lead ? (
          <p className="max-w-[64ch] text-base text-pretty text-foreground-secondary">
            {lead}
          </p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/**
 * A horizontal bar on a shared scale; `from` floats it off the baseline and
 * `floor` moves the scale's left edge below zero.
 */
export function Bar({
  from = 0,
  to,
  scale,
  floor = 0,
  color,
  pattern,
}: {
  from?: number;
  to: number;
  scale: number;
  floor?: number;
  color: string;
  pattern?: SunroomPattern;
}) {
  const share = (value: number) =>
    scale > floor
      ? Math.min(100, Math.max(0, ((value - floor) / (scale - floor)) * 100))
      : 0;
  if (from === to) return null;
  const left = share(Math.min(from, to));
  return (
    <span
      aria-hidden
      className="absolute inset-y-0 min-w-0.5 rounded-[3px] [print-color-adjust:exact]"
      style={{
        left: `${left}%`,
        width: `${share(Math.max(from, to)) - left}%`,
        ...patternFill(color, pattern),
      }}
    />
  );
}
