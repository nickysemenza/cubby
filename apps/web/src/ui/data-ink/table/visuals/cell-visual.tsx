import { cn } from "cn";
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
  const hasContent = children != null;
  return (
    <span
      className={cn(
        "relative block w-full",
        hasContent && fraction !== null && "pb-1",
      )}
      title={label}
    >
      {hasContent && <span className="relative block">{children}</span>}
      {/* A thin bar along the cell's foot; reserve room inside the box so dense rows never clip it. */}
      {fraction !== null && (
        <span
          aria-hidden="true"
          data-cell-bar=""
          className={cn(
            "pointer-events-none block h-[3px] w-full origin-left rounded-sm bg-chart-1/45 motion-safe:transition-transform motion-safe:duration-150 rtl:origin-right",
            hasContent && "absolute inset-x-0 bottom-0",
          )}
          style={{ transform: `scaleX(${fraction})` }}
        />
      )}
      <span className="sr-only">. {label}</span>
    </span>
  );
}
