import type { RunsByHourBucket } from "@cubby/schemas/background-overview";
import { useMemo } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { EChart, type EChartsCoreOption } from "~/ui/data-ink/echarts";
import {
  cursorIndex,
  SeriesCursorProvider,
  seriesControls,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";

function RunsByHourBody({ buckets }: { buckets: readonly RunsByHourBucket[] }) {
  const tokens = useChartTokens();
  const periods = useMemo(
    () => buckets.map((bucket) => bucket.hourStart),
    [buckets],
  );
  const selection = useSeriesCursor((period) => periods.includes(period));
  const index = cursorIndex(selection, periods);
  const active = index < 0 ? null : index;

  const stats = useMemo(() => {
    let total = 0;
    let peakCount = 0;
    let peakHour: string | null = null;
    for (const bucket of buckets) {
      total += bucket.count;
      if (bucket.count > peakCount) {
        peakCount = bucket.count;
        peakHour = bucket.hourStart;
      }
    }
    return { total, peakCount, peakHour };
  }, [buckets]);

  const option = useMemo<EChartsCoreOption>(() => {
    const barColor = tokens.resolveColor("var(--brand-series-1)");
    const quietColor = tokens.resolveColor("var(--brand-graphite-secondary)");
    const hairline = tokens.resolveColor("var(--hairline-strong)");
    const data = buckets.map((bucket) => {
      if (bucket.partial) {
        return {
          value: bucket.count,
          itemStyle: {
            color: tokens.card,
            borderColor: barColor,
            borderWidth: 1,
            borderType: [2, 1.5],
          },
        };
      }
      if (bucket.quiet) {
        return {
          value: bucket.count,
          itemStyle: {
            color: quietColor,
            opacity: 0.45,
          },
        };
      }
      return {
        value: bucket.count,
        itemStyle: {
          color: barColor,
          opacity: 0.9,
        },
      };
    });

    return {
      animation: false,
      backgroundColor: "transparent",
      aria: { enabled: false },
      tooltip: { show: false },
      axisPointer: { show: false },
      grid: { left: 2, right: 2, top: 4, bottom: 2, containLabel: false },
      xAxis: {
        type: "category",
        show: false,
        boundaryGap: true,
        data: buckets.map((_, idx) => idx),
      },
      yAxis: { type: "value", show: false, scale: false },
      series: [
        {
          id: "runs-by-hour",
          type: "bar",
          data,
          silent: true,
          barCategoryGap: "20%",
          barMinHeight: 2,
          markLine: {
            silent: true,
            symbol: "none",
            label: { show: false },
            data: [
              {
                yAxis: 0,
                lineStyle: { color: hairline, width: 1, type: "solid" },
              },
            ],
          },
        },
      ],
    };
  }, [buckets, tokens]);

  const describe = (idx: number) => {
    const bucket = buckets[idx];
    if (!bucket) return "";
    const clock = formatInstant(bucket.hourStart, "clock");
    const flags = [
      bucket.quiet ? "quiet hours" : null,
      bucket.partial ? "partial hour" : null,
    ].filter(Boolean);
    return `${clock}: ${formatCount(bucket.count)} runs${flags.length ? ` (${flags.join(", ")})` : ""}`;
  };

  const activeBucket = active !== null ? buckets[active] : undefined;
  const firstBucket = buckets[0];
  const lastBucket = buckets.at(-1);

  return (
    <div
      data-testid="runs-by-hour-strip"
      className="flex flex-col gap-2 rounded-well border border-border bg-well px-3 py-2"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium text-foreground">
            Runs per hour (last 24h)
          </span>
          <span className="font-mono text-muted-foreground tabular-nums">
            {activeBucket
              ? describe(active!)
              : `${formatCount(stats.total)} total${stats.peakHour ? ` · peak ${formatCount(stats.peakCount)} at ${formatInstant(stats.peakHour, "clock")}` : ""}`}
          </span>
        </div>
        <span className="text-2xs text-muted-foreground">
          Muted bars = quiet hours · dashed = current partial hour
        </span>
      </div>

      <button
        {...seriesControls({
          periods,
          label: `Runs per hour over the last 24 hours, ${formatCount(stats.total)} total`,
          format: describe,
          selection,
          spacing: "bars",
        })}
        type="button"
        className="inline-flex h-8 w-full cursor-crosshair touch-pan-y touch-pinch-zoom items-center rounded-chip focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span aria-hidden="true" className="pointer-events-none size-full">
          <EChart
            renderer="svg"
            option={option}
            ariaLabel="Runs per hour over the last 24 hours"
            activeBucketIndex={selection.cursor ? active : buckets.length - 1}
          />
        </span>
      </button>

      {firstBucket && lastBucket ? (
        <div
          aria-hidden="true"
          className="flex items-center justify-between font-mono text-2xs text-muted-foreground tabular-nums"
        >
          <span>{formatInstant(firstBucket.hourStart, "dateShortTime")}</span>
          <span>Now</span>
        </div>
      ) : null}
    </div>
  );
}

export function RunsByHourStrip({
  buckets,
}: {
  buckets: readonly RunsByHourBucket[];
}) {
  const periods = useMemo(
    () => buckets.map((bucket) => bucket.hourStart),
    [buckets],
  );
  if (buckets.length === 0) return null;
  return (
    <SeriesCursorProvider periods={periods}>
      <RunsByHourBody buckets={buckets} />
    </SeriesCursorProvider>
  );
}
