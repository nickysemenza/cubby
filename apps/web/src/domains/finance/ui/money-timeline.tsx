import type { EChartsCoreOption } from "echarts/core";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import {
  crossesZero,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
  zeroLine,
} from "~/lib/chart-theme";
import type { SunroomPattern } from "~/lib/chart-theme";
import { formatCompactCurrency, formatCurrency } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import type { WaterfallStep } from "~/ui/data-ink/comparison-options";
import { EChart, type EChartClickEvent } from "~/ui/data-ink/echarts";
import { LiveReadout } from "~/ui/data-ink/live-readout";
import { WaterfallChart } from "~/ui/data-ink/waterfall-chart";
import { Picker } from "~/ui/forms/picker";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";

export interface MoneyMonth {
  month: string;
  /** Historical net spend or projected outflow. Cash-flow net is a separate driver. */
  value: number | null;
  /** Cumulative total; null on months outside the cumulative span (e.g. history before forecast). */
  running: number | null;
  /** Distinguishes recorded history from forward forecast when both share a timeline. */
  kind?: "history" | "forecast";
  /** Optional short badge or coverage note for the month (e.g. "Incomplete"). */
  statusLabel?: string;
  /** Optional primary drill action invoked on Enter when this month is selected. */
  primaryOpen?: () => void;
  details: {
    key?: string;
    color?: string;
    pattern?: SunroomPattern;
    label: string;
    provenance?: string;
    amount: number | null;
    missingLabel?: string;
    signed?: boolean;
    tone?: "positive" | "destructive";
    open?: () => void;
  }[];
  evidence?: ReactNode;
  /** The month's bridge from inflow to net, for the waterfall panel. */
  bridge?: WaterfallStep[];
}

const amount = (value: number | null) =>
  value === null ? "—" : formatCurrency(value);

const signedAmount = (value: number) =>
  Math.round(value * 100) === 0
    ? formatCurrency(0)
    : value > 0
      ? `+${formatCurrency(value)}`
      : formatCurrency(value);

const formatDetailAmount = (
  value: number | null,
  missingLabel?: string,
  signed?: boolean,
) => {
  if (value === null) return missingLabel ?? "—";
  return signed ? signedAmount(value) : amount(value);
};

const tableAmount = (value: number | null) =>
  value === null
    ? "—"
    : formatCurrency(value, 2, { fixedCents: true }).replace("$", "");

const MONEY_TIMELINE_BOUNDARY_TOKENS = {
  border: "var(--hairline-strong)",
  label: "var(--muted-foreground)",
  shade: "var(--muted)",
} as const;

export function buildMoneyTimelineBoundarySeries({
  visibleBoundary,
  lastVisibleIndex,
  boundaryLabel,
  borderColor,
  labelColor,
  shadeColor,
}: {
  visibleBoundary: number;
  lastVisibleIndex: number;
  boundaryLabel: string;
  borderColor: string;
  labelColor: string;
  shadeColor: string;
}) {
  return [0, 1].map((gridIndex) => ({
    id: `__boundary_${gridIndex}__`,
    type: "line" as const,
    data: [],
    silent: true,
    xAxisIndex: gridIndex,
    yAxisIndex: gridIndex,
    markLine: {
      symbol: ["none", "none"],
      silent: true,
      lineStyle: {
        color: borderColor,
        width: 1.5,
        type: "dashed" as const,
      },
      label:
        gridIndex === 0
          ? {
              show: true,
              position: "insideEndTop" as const,
              formatter: boundaryLabel,
              color: labelColor,
              fontSize: 11,
              fontWeight: 600,
              distance: 4,
            }
          : { show: false },
      data: [{ xAxis: visibleBoundary }],
    },
    ...(gridIndex === 0
      ? {
          markArea: {
            silent: true,
            itemStyle: { color: shadeColor, opacity: 0.45 },
            data: [[{ xAxis: visibleBoundary }, { xAxis: lastVisibleIndex }]],
          },
        }
      : {}),
  }));
}

export function MoneyTimeline({
  months,
  linked = false,
  projection,
  boundaryIndex,
  boundaryLabel,
  defaultIndex,
  onClick,
}: {
  months: MoneyMonth[];
  linked?: boolean;
  projection?: unknown[];
  /** Index where forecast starts when recorded history and forecast share one axis. */
  boundaryIndex?: number;
  boundaryLabel?: string;
  /** Initial idle month index (defaults to first forecast month, or latest month). */
  defaultIndex?: number;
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
  const visibleBoundary = useMemo(() => {
    if (boundaryIndex === undefined || range !== 0) return undefined;
    return boundaryIndex > 0 && boundaryIndex < visible.length
      ? boundaryIndex
      : undefined;
  }, [boundaryIndex, range, visible.length]);

  const locked = visible.some((m) => m.month === selected);
  const focus = visible.findIndex(
    (m) => m.month === (locked ? selected : preview),
  );
  const fallbackIndex =
    defaultIndex !== undefined &&
    defaultIndex >= 0 &&
    defaultIndex < visible.length
      ? defaultIndex
      : visibleBoundary !== undefined
        ? visibleBoundary
        : projection
          ? 0
          : visible.length - 1;
  const index = focus >= 0 ? focus : fallbackIndex;
  const current = visible[index];
  const previous = visible[index - 1]?.value;

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const labels = visible.map((m) => monthLabel(m.month));
    const blue = tokens.resolveColor("var(--brand-domain-finance)");
    const credit = tokens.resolveColor("var(--positive)");
    const borderStrong = tokens.resolveColor(
      MONEY_TIMELINE_BOUNDARY_TOKENS.border,
    );
    const muted = tokens.resolveColor(MONEY_TIMELINE_BOUNDARY_TOKENS.label);
    const forecastShade = tokens.resolveColor(
      MONEY_TIMELINE_BOUNDARY_TOKENS.shade,
    );

    const boundarySeries =
      visibleBoundary !== undefined
        ? buildMoneyTimelineBoundarySeries({
            visibleBoundary,
            lastVisibleIndex: visible.length - 1,
            boundaryLabel: boundaryLabel ?? "Forecast",
            borderColor: borderStrong,
            labelColor: muted,
            shadeColor: forecastShade,
          })
        : [];

    return {
      ...orchardBaseOption(tokens),
      animation: false,
      grid: [
        { left: 64, right: 12, top: 18, height: 162 },
        { left: 64, right: 12, top: 226, height: 62 },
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
          formatter: formatCompactCurrency,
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
        ...boundarySeries,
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
          name: projection ? "Running forecast outflow" : "Running net",
          type: "line",
          xAxisIndex: 1,
          yAxisIndex: 1,
          step: "end",
          showSymbol: false,
          silent: true,
          connectNulls: false,
          lineStyle: {
            color: blue,
            width: 2,
            type: projection ? "dashed" : "solid",
          },
          data: visible.map((m) => m.running),
        },
      ],
    };
  }, [tokens, visible, projection, visibleBoundary, boundaryLabel]);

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

  const peakPool = useMemo(() => {
    const forecast = visible.filter((m) => m.kind === "forecast");
    return forecast.length > 0 ? forecast : visible;
  }, [visible]);

  const peak = peakPool.reduce<MoneyMonth | undefined>(
    (best, m) =>
      m.value !== null && (!best || m.value > (best.value ?? -Infinity))
        ? m
        : best,
    undefined,
  );

  if (!current)
    return <p className="text-sm text-muted-foreground">No dated entries.</p>;

  function select(i: number) {
    const clamped = Math.max(0, Math.min(visible.length - 1, i));
    const m = visible[clamped];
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

  function handleTimelineKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      select(index - 1);
      return;
    }
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      select(index + 1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      select(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      select(visible.length - 1);
      return;
    }
    if (event.key === "Escape" && (locked || preview)) {
      event.preventDefault();
      event.stopPropagation();
      release();
      return;
    }
    if (event.key === "Enter" && current) {
      if (
        locked &&
        segment &&
        onClick &&
        current.details.some(
          (detail) => detail.key === segment.seriesId && detail.open,
        )
      ) {
        event.preventDefault();
        onClick(segment);
        return;
      }
      if (current.primaryOpen) {
        event.preventDefault();
        current.primaryOpen();
        return;
      }
      const firstOpenable = current.details.find((detail) => detail.open);
      if (firstOpenable?.open) {
        event.preventDefault();
        firstOpenable.open();
      }
    }
  }

  const isHistory = current.kind === "history";

  return (
    <section
      className="@container min-w-0 border-y border-border py-2"
      aria-label={projection ? "Projection by month" : "Monthly net"}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <h3 className="mr-auto text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
          {projection ? "History & forecast drivers" : "Monthly net"}
        </h3>
        {peak && (
          <button
            type="button"
            className={
              projection
                ? "rounded-full bg-warning-surface px-2 py-0.5 font-mono text-xs text-warning-ink tabular-nums transition-colors hover:bg-warning-surface/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                : "rounded-full bg-fill-2 px-2 py-0.5 font-mono text-xs text-foreground-secondary tabular-nums transition-colors hover:bg-fill-3 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            }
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
      <div className="grid min-w-0 gap-3 @min-[680px]:grid-cols-[minmax(0,1fr)_17rem]">
        <div
          role="toolbar"
          aria-orientation="horizontal"
          tabIndex={0}
          aria-roledescription="interactive monthly timeline"
          aria-label={
            (projection
              ? "Recorded history and projected outflow by month"
              : "Monthly and cumulative net") +
            ` — ${monthLabel(current.month)}: ${amount(current.value)}. Use left and right arrow keys to step months, Enter to open records, Escape to release.`
          }
          onKeyDown={handleTimelineKeyDown}
          className="relative min-w-0 rounded-control focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <div
            className="relative h-[320px]"
            onPointerLeave={() => setPreview(undefined)}
            onPointerCancel={() => setPreview(undefined)}
          >
            {/* oxlint-disable-next-line cubby/require-chart-card -- reusable timeline subcomponent wrapped in ChartCard by callers */}
            <EChart
              option={option}
              onBucketFocus={(i) => {
                if (!locked) setPreview(visible[i]?.month);
              }}
              ariaLabel={
                projection
                  ? "Recorded history and projected cumulative outflow"
                  : "Monthly and cumulative net"
              }
              interactive
              onClick={(event) => {
                if (
                  typeof event.dataIndex !== "number" ||
                  !visible[event.dataIndex]
                )
                  return;
                const clickedMonth = visible[event.dataIndex]!.month;
                if (
                  locked &&
                  selected === clickedMonth &&
                  (!onClick || segment?.seriesId === event.seriesId)
                ) {
                  release();
                  return;
                }
                select(event.dataIndex);
                if (onClick) setSegment(event);
              }}
            />
            <span className="pointer-events-none absolute top-[196px] left-[64px] text-2xs text-muted-foreground">
              {projection
                ? "Cumulative forecast outflow"
                : "Cumulative net from first posting"}
            </span>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-[18px] bottom-[32px] mr-3 ml-16"
            >
              <div
                className="absolute h-full border-l border-foreground/60"
                style={{ left: ((index + 0.5) / visible.length) * 100 + "%" }}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-2xs text-muted-foreground">
            <span>
              Click a month to pin · <Kbd>←</Kbd> <Kbd>→</Kbd> step ·{" "}
              <Kbd>Enter</Kbd> open · <Kbd>Esc</Kbd> release
            </span>
            {visibleBoundary !== undefined ? (
              <span className="font-mono tabular-nums">
                History ({visibleBoundary}M) | Forecast (
                {visible.length - visibleBoundary}M)
              </span>
            ) : null}
          </div>
        </div>
        <div className="min-w-0 text-xs @min-[680px]:border-l @min-[680px]:border-border @min-[680px]:pl-3">
          <div className="flex items-center justify-between gap-1 py-1 font-semibold">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Previous month"
              disabled={!index}
              onClick={() => select(index - 1)}
              className="rounded-full"
            >
              <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
            </Button>
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{monthLabel(current.month)}</span>
              {current.kind ? (
                <Badge
                  variant={isHistory ? "secondary" : "info"}
                  size="xs"
                  radius="full"
                >
                  {isHistory ? "Recorded" : "Forecast"}
                </Badge>
              ) : null}
            </div>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Next month"
              disabled={index === visible.length - 1}
              onClick={() => select(index + 1)}
              className="rounded-full"
            >
              <ChevronRightIcon className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
          {current.statusLabel ? (
            <p className="mb-1 text-2xs text-warning-ink">
              {current.statusLabel}
            </p>
          ) : null}
          <dl className="divide-y divide-border">
            {current.details.map(
              ({
                key,
                label,
                provenance,
                amount: value,
                missingLabel,
                signed,
                tone,
                open,
                color,
                pattern,
              }) => (
                <div
                  key={key ?? label}
                  className="flex items-start justify-between gap-2 py-1"
                >
                  <dt className="min-w-0">
                    <span className="inline-flex items-center">
                      {color && (
                        <ChartSwatch
                          color={color}
                          pattern={pattern}
                          className="mr-1.5"
                        />
                      )}
                      {open ? (
                        <button
                          type="button"
                          className="text-left text-link hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          onClick={open}
                        >
                          {label}
                        </button>
                      ) : (
                        label
                      )}
                    </span>
                    {provenance ? (
                      <span className="block text-2xs text-muted-foreground">
                        {provenance}
                      </span>
                    ) : null}
                  </dt>
                  <dd
                    className={
                      tone === "positive"
                        ? "shrink-0 font-mono text-positive tabular-nums"
                        : tone === "destructive"
                          ? "shrink-0 font-mono text-destructive tabular-nums"
                          : "shrink-0 font-mono tabular-nums"
                    }
                  >
                    {formatDetailAmount(value, missingLabel, signed)}
                  </dd>
                </div>
              ),
            )}
            <div className="flex flex-wrap justify-between gap-2 py-1.5">
              <dt className="font-medium text-foreground-strong">
                {current.value === null
                  ? "No entries"
                  : isHistory
                    ? "Recorded net"
                    : projection
                      ? "Forecast outflow"
                      : "Month net"}
              </dt>
              <dd className="font-mono text-base font-medium text-foreground-strong tabular-nums">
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
            {current.running !== null ? (
              <div className="flex justify-between gap-2 py-1">
                <dt>
                  {projection ? "Running forecast outflow" : "Running net"}
                </dt>
                <dd className="font-mono tabular-nums">
                  {amount(current.running)}
                </dd>
              </div>
            ) : null}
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
          <div className="grid grid-cols-[1.2fr_1fr_1fr] px-2 py-1 text-right text-muted-foreground">
            <span className="text-left">Month</span>
            <span>{projection ? "Monthly ($)" : "Net ($)"}</span>
            <span>
              {projection ? "Cumulative forecast ($)" : "Running net ($)"}
            </span>
          </div>
          <div ref={rail} className="relative max-h-48 overflow-y-auto">
            {visible.map((m, i) => (
              <button
                key={m.month}
                type="button"
                aria-pressed={i === index}
                onClick={() => select(i)}
                onFocus={() => select(i)}
                className="grid w-full grid-cols-[1.2fr_1fr_1fr] border-t border-border px-2 py-1 text-right font-mono tabular-nums hover:bg-muted aria-pressed:bg-info-surface aria-pressed:text-link"
              >
                <span className="flex items-center gap-1.5 text-left">
                  <span>{monthLabel(m.month)}</span>
                  {m.kind ? (
                    <span className="font-sans text-2xs text-muted-foreground">
                      {m.kind === "history" ? "hist" : "plan"}
                    </span>
                  ) : null}
                </span>
                <span>{tableAmount(m.value)}</span>
                <span>{tableAmount(m.running)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function formatReadoutStatus(
  current: MoneyMonth,
  scrubbing: boolean,
  locked: boolean,
  projection: boolean,
  forecastCount: number,
) {
  if (!scrubbing) {
    return projection ? `${forecastCount} forecast months` : "Window";
  }
  const kindSuffix =
    current.kind === "history"
      ? " (recorded)"
      : current.kind === "forecast"
        ? " (forecast)"
        : "";
  return `${locked ? "Pinned · " : "Preview · "}${monthLabel(current.month)}${kindSuffix}`;
}

function formatReadoutDelta(
  scrubbing: boolean,
  idleNote: string,
  change: number | null,
  previous: MoneyMonth | undefined,
) {
  if (!scrubbing) return idleNote;
  if (change === null || !previous) return undefined;
  const prefix = change > 0 ? "+" : change < 0 ? "−" : "";
  return `${prefix}${amount(Math.abs(change))} vs ${monthLabel(previous.month)}`;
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
  const forecastMonths = visible.filter((m) => m.kind === "forecast");
  const totalPool = forecastMonths.length > 0 ? forecastMonths : visible;
  const windowTotal = totalPool.reduce((sum, m) => sum + (m.value ?? 0), 0);
  const sameKind =
    previous &&
    (!current.kind || !previous.kind || current.kind === previous.kind);
  const change =
    sameKind && current.value !== null && previous?.value != null
      ? current.value - previous.value
      : null;
  const idleNote = projection ? "projected outflow" : "net";
  const deltaTone =
    scrubbing && change ? (change > 0 ? "destructive" : "positive") : "muted";
  const context = scrubbing
    ? current.running !== null
      ? `running ${amount(current.running)}`
      : "recorded history"
    : undefined;
  return (
    <div className="space-y-0.5">
      <LiveReadout
        className="py-1"
        state={locked ? "locked" : scrubbing ? "scrub" : "idle"}
        status={formatReadoutStatus(
          current,
          scrubbing,
          locked,
          projection,
          totalPool.length,
        )}
        value={amount(scrubbing ? current.value : windowTotal)}
        delta={formatReadoutDelta(scrubbing, idleNote, change, previous)}
        deltaTone={deltaTone}
        context={context}
        onUnlock={onUnlock}
        action={bridge}
      />
      {!scrubbing ? (
        <p className="my-0 text-2xs text-muted-foreground">
          Hover to preview, click to pin, or use ←/→ keys
        </p>
      ) : null}
    </div>
  );
}
