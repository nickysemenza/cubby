import { cn } from "cn";

const GRID_LINES = ["g1", "g2", "g3", "g4"] as const;
const TICKS = ["t1", "t2", "t3", "t4", "t5", "t6"] as const;

/**
 * The quiet axis frame a full-size chart draws into before ECharts hydrates:
 * dashed hairline grid, a solid baseline, and reserved y/x tick gutters at the
 * chart's own size, so the plot appears in place with no layout shift.
 * Decorative; the owner announces loading.
 */
export function ChartSkeleton({
  height,
  className,
}: {
  /** Fixed height in px; omit to fill a parent with an explicit height. */
  height?: number;
  className?: string;
}) {
  return (
    <div
      aria-hidden="true"
      data-slot="chart-skeleton"
      className={cn("relative h-full min-h-16 w-full", className)}
      style={height === undefined ? undefined : { height }}
    >
      <div className="absolute top-2 right-2 bottom-6 left-10 flex flex-col justify-between">
        {GRID_LINES.map((key) => (
          <div key={key} className="border-t border-dashed border-border" />
        ))}
        <div className="border-t border-hairline-strong" />
      </div>
      <div className="absolute top-1 bottom-5 left-0 flex w-8 flex-col items-end justify-between">
        {GRID_LINES.map((key) => (
          <span key={key} className="h-2 w-6 rounded-sm bg-secondary" />
        ))}
        <span className="h-2 w-4 rounded-sm bg-secondary" />
      </div>
      <div className="absolute right-2 bottom-1 left-10 flex justify-between">
        {TICKS.map((key) => (
          <span key={key} className="h-2 w-6 rounded-sm bg-secondary" />
        ))}
      </div>
    </div>
  );
}
