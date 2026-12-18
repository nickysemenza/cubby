import { cn } from "cn";
import { useMemo, type ReactNode } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCompactCurrency, formatCurrency } from "~/lib/number-format";

import {
  signed,
  waterfallBars,
  waterfallOption,
  type WaterfallStep,
} from "./comparison-options";
import { EChart } from "./echarts";
import { LiveReadout } from "./live-readout";
import { ScrubRange } from "./scrub-range";
import {
  cursorIndex,
  SeriesCursorProvider,
  useSeriesCursor,
} from "./series-cursor";

export type { WaterfallStep } from "./comparison-options";

export interface WaterfallChartProps {
  steps: readonly WaterfallStep[];
  /** Eyebrow, such as "Cash flow bridge · Nov". */
  title?: ReactNode;
  /** Accessible name of the chart group. */
  ariaLabel: string;
  /** Idle figure label in the status pill; defaults to "Net". */
  totalLabel?: string;
  formatValue?: (value: number) => string;
  formatAxis?: (value: number) => string;
  /** Plot height in px. */
  height?: number;
  /** Click on a step (also locks it): drill into its records. */
  onSelectStep?: (step: WaterfallStep) => void;
  className?: string;
}

/**
 * A running-total bridge (Income → Fixed → Living → Projects → Net) with a
 * live header: idle it states the net; scrubbing, keyboard stepping or a
 * locked step states that step's change and running total. Its cursor is
 * local to the bridge, never the page's time axis.
 */
export function WaterfallChart(props: WaterfallChartProps) {
  const keys = useMemo(
    () => props.steps.map((step) => step.key),
    [props.steps],
  );
  return (
    <SeriesCursorProvider periods={keys}>
      <WaterfallBody {...props} keys={keys} />
    </SeriesCursorProvider>
  );
}

function WaterfallBody({
  steps,
  keys,
  title,
  ariaLabel,
  totalLabel = "Net",
  formatValue = (value: number) => formatCurrency(value),
  formatAxis = formatCompactCurrency,
  height = 180,
  onSelectStep,
  className,
}: WaterfallChartProps & { keys: readonly string[] }) {
  const tokens = useChartTokens();
  const bars = useMemo(() => waterfallBars(steps), [steps]);
  const option = useMemo(
    () => waterfallOption({ steps, tokens, formatValue, formatAxis }),
    [steps, tokens, formatValue, formatAxis],
  );
  const selection = useSeriesCursor((key) => keys.includes(key));
  const index = cursorIndex(selection, keys);
  const bar = index >= 0 ? bars[index] : undefined;
  const net = bars.at(-1)?.end ?? 0;
  const locked = Boolean(bar && selection.cursor?.locked);
  const toneOf = (value: number) =>
    value > 0 ? "positive" : value < 0 ? "destructive" : "muted";
  const figure = bar
    ? bar.kind === "total"
      ? formatValue(bar.end)
      : signed(bar.change, formatValue)
    : signed(net, formatValue);
  const context =
    bar && bar.kind !== "total" ? "running " + formatValue(bar.end) : undefined;
  const readoutText =
    (bar ? bar.label : totalLabel) +
    " " +
    figure +
    (context ? ", " + context : "") +
    (locked ? ", locked" : "");
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <LiveReadout
        size="compact"
        title={title}
        state={bar ? (locked ? "locked" : "scrub") : "idle"}
        status={
          bar ? (locked ? "Locked · " : "Scrub · ") + bar.label : totalLabel
        }
        value={figure}
        deltaTone={toneOf(bar ? bar.change : net)}
        context={context}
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
          cursorLocked={locked}
          activeBucketIndex={index < 0 ? null : index}
          onBucketFocus={(at) => {
            const key = keys[at];
            if (key) selection.preview(key);
          }}
          onBucketLeave={selection.leave}
          interactive={onSelectStep !== undefined}
          onClick={(event) => {
            const key = keys[event.dataIndex];
            const step = steps[event.dataIndex];
            if (!key || !step) return;
            if (selection.cursor?.locked && selection.cursor.period === key)
              selection.clear();
            else selection.lock(key);
            onSelectStep?.(step);
          }}
        />
      </div>
    </div>
  );
}
