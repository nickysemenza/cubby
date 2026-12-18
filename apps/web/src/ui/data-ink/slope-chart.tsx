import { cn } from "cn";
import { useMemo, useState, type ReactNode } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";

import {
  rankMovers,
  slopeOption,
  slopeText,
  type SlopeItem,
} from "./comparison-options";
import { EChart } from "./echarts";
import { LiveReadout } from "./live-readout";
import { ScrubRange } from "./scrub-range";
import { SeriesCursorProvider, useSeriesCursor } from "./series-cursor";
import type { ValuePolarity } from "./spark-bars";

export type { SlopeItem } from "./comparison-options";

export interface SlopeChartProps {
  items: readonly SlopeItem[];
  priorLabel: string;
  currentLabel: string;
  /** Eyebrow, such as "What moved · Q3 → Q4". */
  title?: ReactNode;
  ariaLabel: string;
  formatValue?: (value: number) => string;
  /** How a rise reads; spend (`expense`, default) rising is destructive. */
  polarity?: ValuePolarity;
  height?: number;
  /** Click on a mover (also locks it): drill into its records. */
  onSelectItem?: (item: SlopeItem) => void;
  className?: string;
}

/**
 * Period-over-period movers (prior → current). Hovering, arrow-key stepping
 * (steepest first) or a click focuses one mover and the header states its
 * change; idle the header names the biggest move.
 */
export function SlopeChart(props: SlopeChartProps) {
  const ranked = useMemo(() => rankMovers(props.items), [props.items]);
  const keys = useMemo(() => ranked.map((item) => item.key), [ranked]);
  return (
    <SeriesCursorProvider periods={keys}>
      <SlopeBody {...props} ranked={ranked} keys={keys} />
    </SeriesCursorProvider>
  );
}

function SlopeBody({
  items,
  ranked,
  keys,
  priorLabel,
  currentLabel,
  title,
  ariaLabel,
  formatValue = (value: number) => formatCurrency(value),
  polarity = "expense",
  height = 160,
  onSelectItem,
  className,
}: SlopeChartProps & {
  ranked: readonly SlopeItem[];
  keys: readonly string[];
}) {
  const tokens = useChartTokens();
  const selection = useSeriesCursor((key) => keys.includes(key));
  const [hovered, setHovered] = useState<string | null>(null);
  const activeKey = selection.cursor?.period ?? null;
  const option = useMemo(
    () =>
      slopeOption({
        items,
        tokens,
        priorLabel,
        currentLabel,
        formatValue,
        polarity,
        // Pointer hover uses ECharts' own series focus; only keyboard or a
        // lock redraws the option.
        activeKey: activeKey === hovered ? null : activeKey,
      }),
    [
      items,
      tokens,
      priorLabel,
      currentLabel,
      formatValue,
      polarity,
      activeKey,
      hovered,
    ],
  );
  const active = ranked.find((item) => item.key === activeKey);
  const top = ranked[0];
  const locked = Boolean(active && selection.cursor?.locked);
  const headline = active
    ? slopeText(active, formatValue)
    : top
      ? "Biggest move: " + slopeText(top, formatValue)
      : "No movers";
  const readoutText = headline + (locked ? ", locked" : "");
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <LiveReadout
        size="compact"
        title={title}
        state={active ? (locked ? "locked" : "scrub") : "idle"}
        value={headline}
        onUnlock={selection.clear}
      />
      <div
        className="relative min-w-0 rounded-sm has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring"
        style={{ height }}
      >
        <ScrubRange
          periods={keys}
          selection={selection}
          label={ariaLabel}
          valueText={readoutText}
          focusIndex={0}
        />
        <EChart
          option={option}
          interactive={onSelectItem !== undefined}
          onMarkHover={(event) => {
            const key = event?.seriesId ?? null;
            setHovered(key);
            if (key) selection.preview(key);
            else selection.leave();
          }}
          onBucketLeave={() => {
            setHovered(null);
            selection.leave();
          }}
          onClick={(event) => {
            const item = ranked.find((entry) => entry.key === event.seriesId);
            if (!item) return;
            if (
              selection.cursor?.locked &&
              selection.cursor.period === item.key
            )
              selection.clear();
            else selection.lock(item.key);
            onSelectItem?.(item);
          }}
        />
      </div>
    </div>
  );
}
