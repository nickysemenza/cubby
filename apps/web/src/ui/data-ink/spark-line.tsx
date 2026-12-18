import { seriesControls, type SeriesCursor } from "./series-cursor";

/** Sparse observations use a shared calendar axis. The dashed line connects
 * observations visually, but only recorded points can receive the cursor. */
export function SparkLine({
  points,
  selection,
  positions,
  date,
  label,
  describe,
  periods,
}: {
  points: readonly { date: string; x: number; y: number }[];
  selection: SeriesCursor;
  positions: ReadonlyMap<string, number>;
  periods: readonly string[];
  date: string;
  label: string;
  describe: (index: number) => string;
}) {
  // Snap to an actual observation in the active row. Other rows share its
  // calendar position but never borrow a value from a different day.
  const nearest = (fraction: number) => {
    const x = 100 * fraction;
    const next = points.findIndex((p) => p.x >= x);
    if (next < 0) return points.length - 1;
    const left = points[next - 1],
      right = points[next];
    return left && right && x - left.x < right.x - x ? next - 1 : next;
  };
  return (
    <button
      type="button"
      {...seriesControls({
        selection,
        periods,
        spacing: nearest,
        label,
        format: describe,
      })}
      className="flex h-6 w-11 shrink-0 cursor-crosshair touch-pan-y touch-pinch-zoom items-center rounded-sm text-chart-1 focus-visible:ring-2 focus-visible:ring-ring md:w-16 pointer-coarse:min-h-10"
    >
      <svg
        viewBox="0 0 100 24"
        aria-hidden="true"
        className="w-full overflow-visible"
      >
        {points.map((p, index) => {
          const prev = points[index - 1];
          return (
            <g key={p.date}>
              {prev ? (
                <line
                  x1={prev.x}
                  y1={prev.y}
                  x2={p.x}
                  y2={p.y}
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeDasharray="3 2"
                />
              ) : null}
              <circle
                cx={p.x}
                cy={p.y}
                r={p.date === date ? 4 : 2.5}
                fill="currentColor"
              />
            </g>
          );
        })}
        {selection.cursor ? (
          <line
            x1={positions.get(date)}
            x2={positions.get(date)}
            y1="0"
            y2="24"
            stroke="currentColor"
            strokeDasharray="2 2"
          />
        ) : null}
      </svg>
    </button>
  );
}
