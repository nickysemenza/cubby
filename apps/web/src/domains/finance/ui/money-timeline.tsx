import type { EChartsCoreOption } from "echarts/core";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import {
  crossesZero,
  formatCurrencyAxisTick,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
  zeroLine,
} from "~/lib/chart-theme";
import type { SunroomPattern } from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import type { WaterfallStep } from "~/ui/data-ink/comparison-options";
import { EChart, type EChartClickEvent } from "~/ui/data-ink/echarts";
import { LiveReadout } from "~/ui/data-ink/live-readout";
import { WaterfallChart } from "~/ui/data-ink/waterfall-chart";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";

export interface MoneyMonth {
  month: string;
  /** Historical net spend or projected outflow. Cash-flow net is a separate driver. */
  value: number | null;
  running: number;
  details: {
    key?: string;
    color?: string;
    pattern?: SunroomPattern;
    label: string;
    amount: number;
    open?: () => void;
  }[];
  evidence?: ReactNode;
  /** The month's bridge from inflow to net, for the waterfall panel. */
  bridge?: WaterfallStep[];
}

const amount = (value: number | null) =>
  value === null ? "—" : formatCurrency(value, 2, { fixedCents: true });

export function MoneyTimeline({
  months,
  linked = false,
  projection,
  onClick,
}: {
  months: MoneyMonth[];
  linked?: boolean;
  projection?: unknown[];
  onClick?: (event: EChartClickEvent) => void;
}) {
  const tokens = useChartTokens();
  const [selected, setSelected] = useState<string>();
  const [preview, setPreview] = useState<string>();
  const [segment, setSegment] = useState<EChartClickEvent>();
  const [rows, setRows] = useState(linked);
  const [range, setRange] = useState(0);
  const [showBridge, setShowBridge] = useState(false);
  const rail = useRef<HTMLDivElement>(null);
  const visible = useMemo(
    () => (range ? months.slice(-range) : months),
    [months, range],
  );
  const locked = visible.some((m) => m.month === selected);
  const focus = visible.findIndex(
    (m) => m.month === (locked ? selected : preview),
  );
  const index = focus >= 0 ? focus : projection ? 0 : visible.length - 1;
  const current = visible[index];
  const previous = visible[index - 1]?.value;
  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const labels = visible.map((m) => monthLabel(m.month));
    const blue = tokens.resolveColor("var(--brand-domain-finance)");
    const credit = tokens.resolveColor("var(--positive)");
    return {
      ...orchardBaseOption(tokens),
      animation: false,
      grid: [
        { left: 58, right: 12, top: 12, height: 167 },
        { left: 58, right: 12, top: 210, height: 60 },
      ],
      tooltip: { trigger: "axis", showContent: false },
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      xAxis: [0, 1].map((gridIndex) => ({
        ...axis,
        gridIndex,
        type: "category",
        data: labels,
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          show: gridIndex === 1,
          hideOverlap: true,
        },
        axisPointer: { type: "shadow", show: true, label: { show: false } },
      })),
      yAxis: [0, 1].map((gridIndex) => ({
        ...axis,
        gridIndex,
        type: "value",
        splitNumber: gridIndex ? 2 : 4,
        axisLabel: {
          ...axis.axisLabel,
          hideOverlap: true,
          formatter: formatCurrencyAxisTick,
        },
      })),
      series: [
        // Cash flow is signed (credits and inflows plot below $0): a solid
        // zero line always; history only when a month nets negative.
        ...(projection || crossesZero(visible.map((m) => m.value))
          ? [
              {
                id: "__zero__",
                type: "line",
                data: [],
                silent: true,
                xAxisIndex: 0,
                yAxisIndex: 0,
                markLine: zeroLine(tokens),
              },
            ]
          : []),
        ...(projection ?? [
          {
            name: "Monthly net",
            type: "bar",
            barMaxWidth: 36,
            data: visible.map((m) => ({
              value: m.value,
              itemStyle: {
                color: (m.value ?? 0) < 0 ? credit : blue,
                borderColor: tokens.card,
                borderWidth: 1,
                borderRadius: (m.value ?? 0) < 0 ? [2, 2, 4, 4] : [4, 4, 2, 2],
              },
            })),
          },
        ]),
        {
          name: projection ? "Running outflow" : "Running net",
          type: "line",
          xAxisIndex: 1,
          yAxisIndex: 1,
          step: "end",
          showSymbol: false,
          silent: true,
          lineStyle: {
            color: blue,
            width: 2,
            type: projection ? "dashed" : "solid",
          },
          data: visible.map((m) => m.running),
        },
      ],
    };
  }, [tokens, visible, projection]);
  useEffect(() => {
    if (!rows) return;
    const container = rail.current;
    const row = container?.children[index];
    if (
      container &&
      row instanceof HTMLElement &&
      (row.offsetTop < container.scrollTop ||
        row.offsetTop + row.offsetHeight >
          container.scrollTop + container.clientHeight)
    )
      container.scrollTop = row.offsetTop - container.clientHeight / 2;
  }, [index, rows, visible]);
  const peak = visible.reduce<MoneyMonth | undefined>(
    (best, m) =>
      m.value !== null && (!best || m.value > (best.value ?? -Infinity))
        ? m
        : best,
    undefined,
  );
  if (!current)
    return <p className="text-sm text-muted-foreground">No dated entries.</p>;

  function select(i: number) {
    const m = visible[i];
    if (m) {
      setPreview(undefined);
      setSelected(m.month);
      setSegment(undefined);
    }
  }
  function release() {
    setPreview(undefined);
    setSelected(undefined);
    setSegment(undefined);
  }
  return (
    <section
      className="@container min-w-0 border-y border-border py-2"
      aria-label={projection ? "Projection by month" : "Monthly net"}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <h3 className="mr-auto text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
          {projection ? "Drivers" : "Monthly net"}
        </h3>
        {peak && (
          <button
            type="button"
            className="rounded-full px-2 py-0.5 font-mono text-xs text-link tabular-nums transition-colors hover:bg-fill-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onClick={() => select(visible.indexOf(peak))}
          >
            Peak {monthLabel(peak.month)} · {amount(peak.value)}
          </button>
        )}
        {!projection && months.length > 6 && (
          <Picker
            mode="segmented"
            compact
            label="Timeline range"
            value={String(range)}
            onValueChange={(next) => {
              if (next == null) return;
              setRange(Number(next));
              release();
            }}
            options={[6, 12, 0]
              .filter((n) => n < months.length)
              .map((n) => ({
                value: String(n),
                label: n ? `${n}M` : "All",
              }))}
          />
        )}
        <Button
          variant={rows ? "secondary" : "outline"}
          size="xs"
          aria-pressed={rows}
          onClick={() => setRows(!rows)}
          className="rounded-full px-2.5 font-sans"
        >
          Monthly rows
        </Button>
        {locked &&
          segment &&
          onClick &&
          current.details.some(
            (detail) => detail.key === segment.seriesId && detail.open,
          ) && (
            <Button
              size="xs"
              className="rounded-full px-2.5"
              onClick={() => onClick(segment)}
            >
              Inspect {segment.seriesName}
            </Button>
          )}
      </div>
      <TimelineReadout
        visible={visible}
        index={index}
        locked={locked}
        scrubbing={locked || preview !== undefined}
        projection={Boolean(projection)}
        onUnlock={release}
        bridge={
          visible.some((m) => (m.bridge?.length ?? 0) > 0) ? (
            <Button
              size="xs"
              variant={showBridge ? "secondary" : "outline"}
              aria-pressed={showBridge}
              onClick={() => setShowBridge(!showBridge)}
              className="rounded-full px-2.5 font-sans"
            >
              Bridge
            </Button>
          ) : null
        }
      />
      <div className="grid min-w-0 gap-3 @min-[680px]:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="relative min-w-0">
          <div
            className="relative h-[300px]"
            onPointerLeave={() => setPreview(undefined)}
            onPointerCancel={() => setPreview(undefined)}
          >
            <EChart
              option={option}
              onBucketFocus={(i) => {
                if (!locked) setPreview(visible[i]?.month);
              }}
              ariaLabel={
                projection
                  ? "Projected and cumulative outflow"
                  : "Monthly and cumulative net"
              }
              interactive
              onClick={(event) => {
                if (
                  typeof event.dataIndex !== "number" ||
                  !visible[event.dataIndex]
                )
                  return;
                select(event.dataIndex);
                if (onClick) setSegment(event);
              }}
            />
            <span className="pointer-events-none absolute top-[184px] left-[58px] text-2xs text-muted-foreground">
              {projection
                ? "Cumulative outflow"
                : "Cumulative net from first posting"}
            </span>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-3 bottom-[30px] mr-3 ml-[58px]"
            >
              <div
                className="absolute h-full border-l border-foreground/60"
                style={{ left: ((index + 0.5) / visible.length) * 100 + "%" }}
              />
            </div>
          </div>
          <input
            className="absolute inset-x-0 bottom-0 h-4 w-full cursor-pointer accent-foreground opacity-50 hover:opacity-100 focus-visible:opacity-100 pointer-coarse:h-7"
            onKeyDown={(event) => {
              if (event.key === "Escape" && (locked || preview)) {
                event.stopPropagation();
                release();
              }
            }}
            aria-label="Inspect month"
            type="range"
            min={0}
            max={visible.length - 1}
            value={index}
            aria-valuetext={
              monthLabel(current.month) + " " + amount(current.value)
            }
            onChange={(e) => select(e.currentTarget.valueAsNumber)}
          />
        </div>
        <div className="min-w-0 text-xs @min-[680px]:border-l @min-[680px]:border-border @min-[680px]:pl-3">
          <div className="flex items-center justify-between gap-1 py-1 font-semibold">
            <Button
              variant="ghost"
              size="xs"
              aria-label="Previous month"
              disabled={!index}
              onClick={() => select(index - 1)}
              className="rounded-full"
            >
              ‹
            </Button>
            {monthLabel(current.month)}
            <Button
              variant="ghost"
              size="xs"
              aria-label="Next month"
              disabled={index === visible.length - 1}
              onClick={() => select(index + 1)}
              className="rounded-full"
            >
              ›
            </Button>
          </div>
          <dl className="divide-y divide-border">
            {current.details.map(
              ({ key, label, amount: value, open, color, pattern }) => (
                <div
                  key={key ?? label}
                  className="flex justify-between gap-2 py-1"
                >
                  <dt>
                    {color && (
                      <ChartSwatch
                        color={color}
                        pattern={pattern}
                        className="mr-1"
                      />
                    )}
                    {open ? (
                      <button
                        type="button"
                        className="text-link hover:underline"
                        onClick={open}
                      >
                        {label}
                      </button>
                    ) : (
                      label
                    )}
                  </dt>
                  <dd className="font-mono tabular-nums">{amount(value)}</dd>
                </div>
              ),
            )}
            <div className="flex flex-wrap justify-between gap-2 py-1.5">
              <dt>
                {current.value === null
                  ? "No entries"
                  : projection
                    ? "Outflow"
                    : "Month net"}
              </dt>
              <dd className="font-mono text-base tabular-nums">
                {amount(current.value)}
              </dd>
            </div>
            {!projection && current.value !== null && previous != null && (
              <div className="flex justify-between gap-2 py-1">
                <dt>Change from prior month</dt>
                <dd className="font-mono tabular-nums">
                  {amount(current.value - previous)}
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-2 py-1">
              <dt>{projection ? "Running outflow" : "Running net"}</dt>
              <dd className="font-mono tabular-nums">
                {amount(current.running)}
              </dd>
            </div>
          </dl>
          {current.evidence}
        </div>
      </div>
      {showBridge && current.bridge && current.bridge.length > 0 ? (
        <div className="border-t border-border pt-2">
          <WaterfallChart
            steps={current.bridge}
            title={`Cash flow bridge · ${monthLabel(current.month)}`}
            ariaLabel={`Cash flow bridge for ${monthLabel(current.month)}`}
            height={180}
          />
        </div>
      ) : null}
      {rows && (
        <div className="border-t border-border text-xs">
          <div className="grid grid-cols-[1fr_1.25fr_1.25fr] px-2 py-1 text-right text-muted-foreground">
            <span className="text-left">Month</span>
            <span>{projection ? "Outflow" : "Net"}</span>
            <span>{projection ? "Cumulative" : "Running net"}</span>
          </div>
          <div ref={rail} className="relative max-h-48 overflow-y-auto">
            {visible.map((m, i) => (
              <button
                key={m.month}
                type="button"
                aria-pressed={i === index}
                onClick={() => select(i)}
                onFocus={() => select(i)}
                className="grid w-full grid-cols-[1fr_1.25fr_1.25fr] border-t border-border px-2 py-1 text-right font-mono tabular-nums hover:bg-muted aria-pressed:bg-info-surface aria-pressed:text-link"
              >
                <span className="text-left">{monthLabel(m.month)}</span>
                <span>{amount(m.value)}</span>
                <span>{amount(m.running)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

/** The live header: the window's total idle, the cursor month scrubbing. */
function TimelineReadout({
  visible,
  index,
  locked,
  scrubbing,
  projection,
  onUnlock,
  bridge,
}: {
  visible: MoneyMonth[];
  index: number;
  locked: boolean;
  scrubbing: boolean;
  projection: boolean;
  onUnlock: () => void;
  bridge: ReactNode;
}) {
  const current = visible[index];
  if (!current) return null;
  const previous = visible[index - 1];
  const windowTotal = visible.reduce((sum, m) => sum + (m.value ?? 0), 0);
  const change =
    current.value !== null && previous?.value != null
      ? current.value - previous.value
      : null;
  const idleNote = projection ? "projected outflow" : "net";
  return (
    <LiveReadout
      className="py-1"
      state={locked ? "locked" : scrubbing ? "scrub" : "idle"}
      status={
        scrubbing
          ? (locked ? "Locked · " : "Scrub · ") + monthLabel(current.month)
          : projection
            ? `${visible.length} months`
            : "Window"
      }
      value={amount(scrubbing ? current.value : windowTotal)}
      delta={
        !scrubbing
          ? idleNote
          : change !== null && previous
            ? `${change > 0 ? "+" : change < 0 ? "−" : ""}${amount(Math.abs(change))} vs ${monthLabel(previous.month)}`
            : undefined
      }
      deltaTone={
        scrubbing && change
          ? change > 0
            ? "destructive"
            : "positive"
          : "muted"
      }
      context={
        scrubbing
          ? `running ${amount(current.running)}`
          : "Hover, drag or use the slider to read a month"
      }
      onUnlock={onUnlock}
      action={bridge}
    />
  );
}
