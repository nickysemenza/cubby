import { cn } from "cn";

import type { SunroomPattern } from "~/lib/chart-theme";

import { patternFill } from "./chart-card";

export interface AllocationSegment {
  /** One item's solid and faded parts share its id, so they read together. */
  id: string;
  /** Zero and negative amounts take no width. */
  value: number;
  color: string;
  pattern?: SunroomPattern;
  /** A committed or planned part of the same item. */
  faded?: boolean;
}

/**
 * Parts of one whole on a single bar. `scale` is the amount the full width
 * stands for, so bars that share a scale compare and a short bar leaves open
 * track. Decorative: the list or legend beside it names every part and amount.
 */
export function AllocationBar({
  segments,
  scale,
  marker,
  activeId = null,
  onActivate,
  track = true,
  className,
}: {
  segments: readonly AllocationSegment[];
  scale: number;
  /** A line across the bar at this amount, such as an estimate. */
  marker?: number | null;
  /** The part being read; the others dim. */
  activeId?: string | null;
  onActivate?: (id: string | null) => void;
  /** False when bars of different lengths hang off one shared zero. */
  track?: boolean;
  /** The bar's height; 12px by default. */
  className?: string;
}) {
  const share = (value: number) =>
    scale > 0 ? Math.min(100, (Math.max(0, value) / scale) * 100) : 0;
  return (
    <span
      aria-hidden
      data-slot="allocation-bar"
      className={cn("relative block h-3 w-full min-w-0", className)}
    >
      <span
        className={cn(
          "flex size-full overflow-hidden rounded-[3px]",
          track && "bg-progress-track [print-color-adjust:exact]",
        )}
      >
        {segments.map(({ id, value, color, pattern, faded }) =>
          value > 0 ? (
            <span
              key={faded ? `${id}:faded` : id}
              data-allocation-segment={id}
              className={cn(
                "h-full min-w-1 pe-0.5 transition-opacity duration-(--brand-motion-fast) ease-cozy last:pe-0",
                activeId === null || activeId === id
                  ? faded && "opacity-45"
                  : faded
                    ? "opacity-15"
                    : "opacity-35",
              )}
              style={{ width: `${share(value)}%` }}
              onPointerEnter={onActivate && (() => onActivate(id))}
              onPointerLeave={onActivate && (() => onActivate(null))}
            >
              <span
                className="block size-full rounded-[2px] [print-color-adjust:exact]"
                style={patternFill(color, pattern)}
              />
            </span>
          ) : null,
        )}
      </span>
      {marker != null && scale > 0 ? (
        <span
          data-allocation-marker=""
          className="pointer-events-none absolute -inset-y-1 w-0.5 -translate-x-1/2 bg-foreground [print-color-adjust:exact]"
          style={{ left: `${share(marker)}%` }}
        />
      ) : null}
    </span>
  );
}
