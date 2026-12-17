import type { ReactNode } from "react";

import { useDenseCell } from "~/ui/data-ink/stacked-value";

/** Signed values retain their text; the bar compares magnitude on one shared scale. */
export function CellMagnitudeBar({
  value,
  maximum,
  children,
}: {
  value: unknown;
  maximum: number;
  children: ReactNode;
}) {
  const dense = useDenseCell();
  if (!dense || typeof value !== "number" || !Number.isFinite(value))
    return children;
  return (
    <CellBar
      value={Math.abs(value)}
      maximum={maximum}
      label={
        maximum > 0
          ? `${Math.round((100 * Math.abs(value)) / maximum)}% of the largest magnitude in loaded rows (${maximum}).`
          : "All loaded magnitudes are zero."
      }
    >
      {children}
    </CellBar>
  );
}

/** Visuals are supplementary: the caller retains editing and clipboard ownership. */
export function CellBar({
  value,
  maximum,
  label,
  children,
}: {
  value: number | null;
  maximum: number;
  label: string;
  children: ReactNode;
}) {
  const fraction =
    value === null || maximum <= 0
      ? null
      : Math.max(0, Math.min(1, value / maximum));
  return (
    <span className="relative block w-full" title={label}>
      {/* A thin bar along the cell's foot; a full-cell block read as a selection. */}
      {fraction !== null && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-[calc((var(--table-cell-leading)_-_var(--table-row-height))/2_+_1px)] h-[3px] origin-left rounded-sm bg-chart-1/45 motion-safe:transition-transform motion-safe:duration-150 rtl:origin-right"
          style={{ transform: `scaleX(${fraction})` }}
        />
      )}
      <span className="relative block">{children}</span>
      <span className="sr-only">. {label}</span>
    </span>
  );
}
