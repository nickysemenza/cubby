import type { AiRunUsage } from "@cubby/schemas/ai";
import { cn } from "cn";
import { useId, useMemo, useState } from "react";

import {
  orchardAxisStyle,
  orchardBaseOption,
  silentAxisTooltip,
  splitPartialLineSeries,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatDuration } from "~/lib/format-duration";
import {
  formatAiCostSubtotal,
  formatCompactCount,
  formatCount,
  formatPercent,
} from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { ChartRange } from "~/ui/data-ink/chart-range";
import { EChart } from "~/ui/data-ink/echarts";
import { LivelineCard } from "~/ui/data-ink/liveline-chart";
import { stackedPeriodOption } from "~/ui/data-ink/period-chart";
import { WaffleChart, type WaffleSegment } from "~/ui/data-ink/waffle-chart";
import { Button } from "~/ui/primitives/button";
import { Eyebrow } from "~/ui/primitives/eyebrow";

import { RUN_CLOCK_GRID, type RunClock } from "./run-phase-waterfall";
import {
  CLOCK_STEPS,
  type OperationSample,
  type TelemetrySample,
} from "./run-telemetry-series";

export function DeckTelemetryReadings({
  reading,
  recorded,
  atWindowEnd,
}: {
  reading?: TelemetrySample;
  recorded?: AiRunUsage;
  atWindowEnd: boolean;
}) {
  const cache = reading?.cacheShare;
  return (
    <dl
      aria-live="polite"
      className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-xs tabular-nums"
    >
      <div className="flex gap-1.5">
        <dt className="text-muted-foreground">Ctx</dt>
        <dd>
          {reading?.context == null
            ? "—"
            : formatCompactCount(reading.context, 1)}
        </dd>
      </div>
      <div className="flex gap-1.5">
        <dt className="text-muted-foreground">AI cost</dt>
        <dd>
          {reading?.cost != null
            ? formatAiCostSubtotal(
                reading.cost,
                reading.unpriced,
                reading.calls,
                recorded?.chargedComplete,
              )
            : atWindowEnd && recorded
              ? formatAiCostSubtotal(
                  recorded.chargedCost,
                  recorded.chargedUnpricedCount,
                  recorded.count,
                  recorded.chargedComplete,
                )
              : "—"}
          {cache != null ? ` · ${formatPercent(cache)} cache read` : ""}
        </dd>
      </div>
      <div className="flex gap-1.5">
        <dt className="text-muted-foreground">Tool latency · last</dt>
        <dd>
          {reading?.lastLatency == null
            ? "—"
            : formatDuration(reading.lastLatency)}
        </dd>
      </div>
    </dl>
  );
}

export function RunTelemetryCharts({
  live,
  active,
  paused,
  onPausedChange,
  clock,
  samples,
  operations,
  selected,
  locked,
  onPreview,
  onLock,
  onClear,
}: {
  live: boolean;
  active: boolean;
  paused?: boolean;
  onPausedChange?: (paused: boolean) => void;
  clock: RunClock;
  samples: readonly TelemetrySample[];
  operations: readonly OperationSample[];
  selected: number | null;
  locked: boolean;
  onPreview: (index: number | null) => void;
  onLock: (index: number) => void;
  onClear: () => void;
}) {
  const tokens = useChartTokens();
  const clockInputId = useId();
  const [internalPaused, setInternalPaused] = useState(false);
  const streamPaused = paused ?? internalPaused;
  const setStreamPaused = (next: boolean) => {
    if (paused === undefined) setInternalPaused(next);
    onPausedChange?.(next);
  };
  const last = samples.at(-1);
  const hasContext = samples.some(
    (sample) => sample.calls > 0 && sample.context !== null,
  );
  const hasEvents = samples.some(
    (sample) => sample.error || sample.rateLimited || sample.latency !== null,
  );
  const label = "Cumulative recorded context & public operation latency";
  const option = useMemo(() => {
    const axis = orchardAxisStyle(tokens);
    const contextValues = samples.map(({ context }) =>
      hasContext ? context : null,
    );
    const periods = samples.map((sample) =>
      formatDuration(sample.atMs - clock.start),
    );
    const stacked = stackedPeriodOption({
      tokens,
      periods,
      formatAxisLabel: (value) => value,
      left: 52,
      right: 12,
      boundaryGap: false,
      panels: [
        {
          id: "context",
          label: "Context tokens",
          height: 1.2,
          yAxis: {
            min: 0,
            splitNumber: 2,
            axisLabel: {
              ...axis.axisLabel,
              formatter: (value: number) => formatCompactCount(value, 1),
            },
          },
          series: [
            ...splitPartialLineSeries(
              contextValues,
              active ? CLOCK_STEPS : null,
              {
                id: "context",
                name: "Context tokens",
                type: "line",
                step: "end",
                showSymbol: false,
                areaStyle: { color: tokens.palette[0], opacity: 0.19 },
                lineStyle: { color: tokens.palette[0], width: 1.5 },
              },
            ),
            ...(
              [
                { key: "error", color: tokens.destructive, symbol: "triangle" },
                {
                  key: "rateLimited",
                  color: tokens.resolveColor("var(--warning-ink)"),
                  symbol: "diamond",
                },
              ] as const
            ).map(({ key, color, symbol }) => ({
              id: key,
              name: key,
              type: "line",
              lineStyle: { opacity: 0 },
              symbol,
              symbolSize: 7,
              showSymbol: true,
              itemStyle: { color },
              data: samples.map((sample) => (sample[key] ? 0 : null)),
            })),
          ],
        },
        {
          id: "latency",
          label: "Max operation latency",
          height: 1,
          yAxis: {
            min: 0,
            splitNumber: 2,
            axisLabel: {
              ...axis.axisLabel,
              formatter: formatDuration,
            },
          },
          series: [
            {
              id: "latency",
              name: "Max operation latency",
              type: "bar",
              barMaxWidth: 6,
              data: samples.map(({ latency }) => latency),
              itemStyle: {
                color: tokens.palette[5],
                borderRadius: [2, 2, 0, 0],
              },
            },
          ],
        },
      ],
    });
    return {
      ...stacked,
      animation: false,
      tooltip: {
        ...silentAxisTooltip(tokens),
        axisPointer: {
          type: "line",
          snap: true,
          label: { show: false },
          lineStyle: { color: tokens.destructive, width: 1 },
        },
      },
    };
  }, [active, clock.start, hasContext, samples, tokens]);
  if (live && selected === null) {
    const context = hasContext
      ? samples.flatMap((sample) =>
          sample.context === null
            ? []
            : [{ time: sample.atMs / 1_000, value: sample.context }],
        )
      : [];
    const latency = operations.map(({ atMs, latencyMs }) => ({
      time: atMs / 1_000,
      value: latencyMs,
    }));
    const window = Math.max(10, (clock.end - clock.start) / 1_000);
    return (
      <section className="grid gap-2 border-t border-border pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Eyebrow as="h3">
            Live telemetry{streamPaused ? " · paused" : ""}
          </Eyebrow>
          <Button
            type="button"
            size="xs"
            variant={streamPaused ? "secondary" : "outline"}
            aria-pressed={streamPaused}
            onClick={() => setStreamPaused(!streamPaused)}
          >
            {streamPaused ? "Resume stream" : "Pause stream"}
          </Button>
        </div>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">
              Cumulative recorded context
            </p>
            <LivelineCard
              theme="dark"
              height={84}
              window={window}
              paused={streamPaused}
              onPausedChange={setStreamPaused}
              data={context}
              value={context.at(-1)?.value ?? 0}
              ariaLabel="Live cumulative recorded context tokens"
              emptyText="Awaiting token observations"
              formatValue={(value) => formatCompactCount(value, 1)}
            />
          </div>
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">
              Public operation latency
            </p>
            <LivelineCard
              theme="dark"
              height={84}
              window={window}
              paused={streamPaused}
              onPausedChange={setStreamPaused}
              color="var(--chart-6)"
              data={latency}
              value={latency.at(-1)?.value ?? 0}
              ariaLabel="Live public operation latency"
              emptyText="Awaiting settled operations"
              formatValue={formatDuration}
            />
          </div>
        </div>
      </section>
    );
  }
  const index = selected ?? CLOCK_STEPS;
  const rows: ChartRowsDatum[] = samples
    .filter(
      (sample) =>
        sample.context !== null ||
        sample.latency !== null ||
        sample.rateLimited ||
        sample.error,
    )
    .map((sample, i) => ({
      key: `${sample.atMs}-${i}`,
      label: `T+${formatDuration(sample.atMs - clock.start)}`,
      value: sample.context,
      formatValue: (v) => (v == null ? "—" : `${formatCompactCount(v, 1)} tok`),
      color: sample.error
        ? "var(--destructive)"
        : sample.rateLimited
          ? "var(--warning-ink)"
          : "var(--chart-1)",
      detail: [
        sample.latency != null
          ? `Max latency ${formatDuration(sample.latency)}`
          : null,
        sample.rateLimited ? "HTTP 429" : null,
        sample.error ? "Error" : null,
      ]
        .filter(Boolean)
        .join(" · "),
    }));
  return (
    <ChartCard
      title={label}
      rows={rows}
      rowsLabel={label}
      total={null}
      hideRowsToggle={!(hasContext || hasEvents)}
      legend={
        <ChartInlineLegend
          className="pt-0 text-2xs"
          items={[
            {
              key: "context",
              label: "Context tokens",
              color: "var(--chart-1)",
              swatch: "line",
            },
            {
              key: "latency",
              label: "Max operation latency per tick",
              color: "var(--chart-6)",
            },
            { key: "429", label: "429", color: "var(--warning-ink)" },
            { key: "error", label: "Error", color: "var(--destructive)" },
          ]}
        />
      }
      meta={
        last?.context != null || operations.length > 0
          ? [
              last?.context != null
                ? `${formatCompactCount(last.context, 1)} tok`
                : null,
              operations.length
                ? `peak ${formatDuration(Math.max(...operations.map((op) => op.latencyMs)))}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : undefined
      }
    >
      {hasContext || hasEvents ? (
        <div
          className="relative h-48 min-w-0"
          onPointerLeave={() => onPreview(null)}
        >
          <EChart
            ariaLabel={label}
            ariaDescription="Cumulative recorded context tokens, per-tick max operation latency, HTTP 429 rate limits, and errors. Use arrow keys to step across ticks, Enter to lock, and Escape to clear."
            activeBucketIndex={selected}
            cursorLocked={locked}
            onBucketFocus={onPreview}
            onBucketLeave={() => onPreview(null)}
            keyboardNavigation={{
              bucketCount: samples.length,
              label: "Telemetry timeline ticks",
              describeBucket: (bucketIndex) => {
                const sample = samples[bucketIndex];
                if (!sample) return "";
                const offset = formatDuration(sample.atMs - clock.start);
                const parts = [
                  `T+${offset}`,
                  sample.context != null
                    ? `Context ${formatCompactCount(sample.context, 1)} tok`
                    : null,
                  sample.latency != null
                    ? `Max latency ${formatDuration(sample.latency)}`
                    : null,
                  sample.rateLimited ? "HTTP 429" : null,
                  sample.error ? "Error" : null,
                ].filter(Boolean);
                return parts.join(" · ");
              },
              onSelectBucket: onLock,
              onClear,
            }}
            interactive
            onClick={({ dataIndex }) => onLock(dataIndex)}
            option={option}
          />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Awaiting recorded context or operation timings.
        </p>
      )}
      <div className={cn(RUN_CLOCK_GRID, "relative pt-2")}>
        <label
          htmlFor={clockInputId}
          className="self-center text-2xs font-medium text-muted-foreground"
        >
          Clock position
        </label>
        <ChartRange
          id={clockInputId}
          aria-label="Clock position"
          min={0}
          max={CLOCK_STEPS}
          value={index}
          aria-valuetext={formatDuration(
            (samples[index]?.atMs ?? clock.end) - clock.start,
          )}
          onChange={(event) => onLock(event.currentTarget.valueAsNumber)}
          onKeyDown={(event) => {
            if (event.key === "Escape") onClear();
            if (event.key === "Enter") {
              event.preventDefault();
              if (locked) onClear();
              else onLock(index);
            }
          }}
          className="min-h-6 w-full accent-destructive pointer-coarse:min-h-11"
        />
        <span className="self-center text-right font-mono text-2xs text-muted-foreground">
          {formatDuration((samples[index]?.atMs ?? clock.end) - clock.start)}
        </span>
      </div>
    </ChartCard>
  );
}

export function RunTokenMixWaffle({
  inputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  outputTokens,
}: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}) {
  const total = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (total <= 0) return null;
  const pct = (value: number) => Math.round((value / total) * 100);
  const segments: WaffleSegment[] = [
    {
      key: "cache-read",
      label: "Cache read",
      value: cacheReadTokens,
      detail: `${formatCompactCount(cacheReadTokens, 1)} · ${pct(cacheReadTokens)}%`,
      color: "var(--chart-6)",
    },
    {
      key: "input",
      label: "Input",
      value: inputTokens,
      detail: `${formatCompactCount(inputTokens, 1)} · ${pct(inputTokens)}%`,
      color: "var(--chart-1)",
    },
    {
      key: "cache-write",
      label: "Cache write",
      value: cacheWriteTokens,
      detail: `${formatCompactCount(cacheWriteTokens, 1)} · ${pct(cacheWriteTokens)}%`,
      color: "var(--chart-7)",
    },
    {
      key: "output",
      label: "Output",
      value: outputTokens,
      detail: `${formatCompactCount(outputTokens, 1)} · ${pct(outputTokens)}%`,
      color: "var(--chart-3)",
    },
  ].filter((segment) => segment.value > 0);
  if (segments.length === 0) return null;
  return (
    <WaffleChart
      title="Token mix"
      summary={`${formatCompactCount(total, 1)} tok`}
      segments={segments}
      total={total}
      ariaLabel="Run token breakdown across cache read, input, cache write, and output"
    />
  );
}

export function RunModelBreakdown({
  rows,
}: {
  rows: AiRunUsage["tokensByModel"];
}) {
  const tokens = useChartTokens();
  const ranked = rows.toSorted(
    (a, b) => b.chargedCost - a.chargedCost || b.inputTokens - a.inputTokens,
  );
  const shown = ranked.slice(0, 8);
  const classes = [
    { key: "inputTokens", label: "Input", color: "var(--chart-1)" },
    { key: "cacheReadTokens", label: "Cache read", color: "var(--chart-6)" },
    { key: "cacheWriteTokens", label: "Cache write", color: "var(--chart-7)" },
    { key: "outputTokens", label: "Output", color: "var(--chart-3)" },
  ] as const;
  if (!shown.length) return null;
  const totals = rows.reduce(
    (acc, row) => ({
      inputTokens: acc.inputTokens + row.inputTokens,
      cacheReadTokens: acc.cacheReadTokens + row.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens + row.cacheWriteTokens,
      outputTokens: acc.outputTokens + row.outputTokens,
    }),
    {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    },
  );
  const tableRows: ChartRowsDatum[] = shown.map((row) => {
    const rowTokens =
      row.inputTokens +
      row.cacheReadTokens +
      row.cacheWriteTokens +
      row.outputTokens;
    return {
      key: JSON.stringify([row.feature, row.provider, row.model]),
      label: `${row.model} · ${row.feature}`,
      value: rowTokens,
      formatValue: (v) => (v == null ? "—" : `${formatCompactCount(v, 1)} tok`),
      color: "var(--chart-1)",
      detail: [
        formatAiCostSubtotal(row.chargedCost, row.chargedUnpricedCount),
        ...classes.map(({ key, label }) => `${label} ${formatCount(row[key])}`),
      ].join(" · "),
    };
  });
  return (
    <section className="grid min-w-0 gap-3">
      <RunTokenMixWaffle {...totals} />
      <ChartCard
        title="Recorded tokens & charges"
        rows={tableRows}
        rowsLabel="Recorded tokens & charges"
        total={null}
        meta={
          ranked.length > shown.length
            ? `${formatCount(shown.length)} of ${formatCount(ranked.length)} model / feature groups`
            : undefined
        }
        legend={
          <ChartInlineLegend
            className="pt-0 text-2xs"
            items={classes.map(({ key, label, color }) => ({
              key,
              label,
              color,
            }))}
          />
        }
        footer={
          ranked.length > shown.length
            ? `${formatCount(shown.length)} of ${formatCount(ranked.length)} model / feature groups by known charge`
            : undefined
        }
      >
        <div className="grid min-w-0 grid-cols-[minmax(0,1.3fr)_minmax(0,0.7fr)] gap-2">
          <ol className="min-w-0">
            {shown.map((row) => (
              <li
                key={JSON.stringify([row.feature, row.provider, row.model])}
                className="grid h-12 content-center gap-0.5"
              >
                <span
                  className="truncate text-xs font-medium"
                  title={`${row.provider} · ${row.model} · ${row.feature}`}
                >
                  {row.model} · {row.feature}
                </span>
                <span className="truncate font-mono text-2xs tabular-nums">
                  {formatAiCostSubtotal(
                    row.chargedCost,
                    row.chargedUnpricedCount,
                  )}
                </span>
                <span className="sr-only">
                  {classes
                    .map(
                      ({ key, label }) => `${label} ${formatCount(row[key])}`,
                    )
                    .join(", ")}
                </span>
              </li>
            ))}
          </ol>
          <div
            aria-hidden
            className="min-w-0"
            style={{ height: shown.length * 48 }}
          >
            <EChart
              option={{
                ...orchardBaseOption(tokens),
                grid: { left: 0, right: 0, top: 0, bottom: 0 },
                tooltip: { show: false },
                xAxis: { type: "value", show: false },
                yAxis: {
                  type: "category",
                  inverse: true,
                  show: false,
                  data: shown.map((_, i) => String(i)),
                },
                series: classes.map(({ key, label, color }) => ({
                  id: key,
                  name: label,
                  type: "bar",
                  stack: "tokens",
                  barMaxWidth: 10,
                  itemStyle: {
                    color: tokens.resolveColor(color),
                    borderColor: tokens.card,
                    borderWidth: 1,
                    borderRadius: [3, 3, 3, 3],
                  },
                  data: shown.map((row) => row[key]),
                })),
              }}
            />
          </div>
        </div>
      </ChartCard>
    </section>
  );
}
