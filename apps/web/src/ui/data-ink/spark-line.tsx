import { useChartTokens } from "~/lib/chart-theme";

import { EChart } from "./echarts";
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
  points: readonly { date: string; x: number; value: number }[];
  selection: SeriesCursor;
  positions: ReadonlyMap<string, number>;
  periods: readonly string[];
  date: string;
  label: string;
  describe: (index: number) => string;
}) {
  const tokens = useChartTokens();
  const cursorX = selection.cursor ? positions.get(date) : undefined;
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
      <span className="pointer-events-none block h-6 w-full" aria-hidden="true">
        <EChart
          renderer="svg"
          option={{
            animation: false,
            grid: { left: 4, right: 4, top: 4, bottom: 4 },
            xAxis: { type: "value", min: 0, max: 100, show: false },
            yAxis: { type: "value", scale: true, show: false },
            series: [
              {
                type: "line",
                silent: true,
                symbol: "circle",
                data: points.map((point) => ({
                  value: [point.x, point.value],
                  symbolSize: point.date === date ? 7 : 4,
                })),
                itemStyle: { color: tokens.palette[0] },
                lineStyle: { type: "dashed", width: 1.5 },
                markLine:
                  cursorX === undefined
                    ? undefined
                    : {
                        silent: true,
                        symbol: "none",
                        label: { show: false },
                        lineStyle: {
                          color: tokens.foregroundStrong,
                          opacity: 0.4,
                          type: "solid",
                          width: 1,
                        },
                        data: [{ xAxis: cursorX }],
                      },
              },
            ],
          }}
        />
      </span>
    </button>
  );
}
