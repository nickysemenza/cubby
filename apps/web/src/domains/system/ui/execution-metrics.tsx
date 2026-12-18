import type { ExecutionMetrics } from "@cubby/schemas/ai";
import { useQuery } from "@tanstack/react-query";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import { EChartRangePill } from "~/ui/data-ink/spark-echarts";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

export const executionMetricsQueryOptions = () =>
  ai.executionMetrics.queryOptions(undefined);

const NUM = "font-mono tabular-nums text-right whitespace-nowrap";
const NUM_HEAD = "text-right";

/** 23:00–07:00 Pacific: routine work holds, so a wake here is unexpected. */
const isQuietHour = (pacificHour: number) =>
  pacificHour >= 23 || pacificHour < 7;

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

/** Pass page timings, slowest p95 first. */
function PassTimings({ passes }: { passes: ExecutionMetrics["passes"] }) {
  const rows = passes.toSorted((a, b) => b.durationMsP95 - a.durationMsP95);
  const max = Math.max(1, ...rows.map((row) => row.durationMsP95));
  return (
    <Section headingAs="h3" compact title="Pass pages" count={rows.length}>
      <StaticTable
        rows={rows}
        rowKey={(row) => row.name}
        emptyMessage="No Pass pages recorded in this window."
        columns={[
          {
            id: "name",
            header: "Pass",
            rowHeader: true,
            cellClassName: "font-mono",
            cell: (row) => row.name,
          },
          {
            id: "pages",
            header: "Pages",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.pages),
          },
          {
            id: "p50",
            header: "p50",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatDuration(row.durationMsP50),
          },
          {
            id: "p95",
            header: "p95",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatDuration(row.durationMsP95),
          },
          {
            id: "spread",
            header: "p50–p95 spread",
            cell: (row) => (
              <EChartRangePill
                min={0}
                max={max}
                low={row.durationMsP50}
                high={row.durationMsP95}
                p50={row.durationMsP50}
                label={`p50 ${formatDuration(row.durationMsP50)}, p95 ${formatDuration(row.durationMsP95)}`}
              />
            ),
          },
          {
            id: "errors",
            header: "Errors",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.errors ? (
                <span className="text-destructive">
                  {formatCount(row.errors)}
                </span>
              ) : (
                <span className="text-muted-foreground">0</span>
              ),
          },
        ]}
      />
    </Section>
  );
}

const WAKE_SOURCE_LABEL = {
  queue: "Queue",
  continuation: "Continuation",
  cron: "Cron",
} as const;

function WakeSources({ wakes }: { wakes: ExecutionMetrics["wakes"] }) {
  return (
    <Section headingAs="h3" compact title="Wake sources">
      <StaticTable
        rows={wakes}
        rowKey={(row) => row.source}
        emptyMessage="No wakes recorded in this window."
        columns={[
          {
            id: "source",
            header: "Source",
            rowHeader: true,
            cell: (row) => WAKE_SOURCE_LABEL[row.source],
          },
          {
            id: "count",
            header: "Wakes",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.count),
          },
          {
            id: "fallback",
            header: "Cron fallback",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.cronFallbackCount),
          },
        ]}
      />
    </Section>
  );
}

const LANE_LABEL = {
  money: "Money",
  catalog: "Catalog",
  mail: "Mail",
  media: "Media",
};

/** Household write-gate waits by lane; the bar is relative to the busiest lane. */
function LaneContention({
  lanes,
}: {
  lanes: ExecutionMetrics["laneContention"];
}) {
  const max = Math.max(1, ...lanes.map((lane) => lane.count));
  return (
    <Section headingAs="h3" compact title="Lane gate contention">
      <StaticTable
        rows={lanes}
        rowKey={(row) => row.lane}
        emptyMessage="No gate contention in this window."
        columns={[
          {
            id: "lane",
            header: "Lane",
            rowHeader: true,
            cell: (row) => LANE_LABEL[row.lane],
          },
          {
            id: "waits",
            header: "Waits",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.count),
          },
          {
            id: "heat",
            header: <span className="sr-only">Relative contention</span>,
            headClassName: "w-1/2",
            cell: (row) => (
              <MeterBar
                value={row.count}
                max={max}
                fillClassName="bg-warning-ink/70"
              />
            ),
          },
        ]}
      />
    </Section>
  );
}

type NeonBarDatum = {
  hour: string;
  label: string;
  pacificHour: number;
  daytime: number;
  quietInteractive: number;
  quietRoutine: number;
  maxAcquireMs: number;
  quietNoProgressClaims: number;
};

/** Last 24 hours of Neon database wakes by Pacific hour as an ECharts stacked bar chart. */
function NeonTimeline({
  timeline,
}: {
  timeline: ExecutionMetrics["neonTimeline"];
}) {
  const tokens = useChartTokens();
  const chartData = useMemo<NeonBarDatum[]>(
    () =>
      timeline.map((hour) => {
        const quiet = isQuietHour(hour.pacificHour);
        const quietRoutine = quiet ? hour.quietRoutineWakes : 0;
        const quietInteractive = quiet
          ? Math.max(0, hour.wakeCount - quietRoutine)
          : 0;
        const daytime = quiet ? 0 : hour.wakeCount;
        return {
          hour: hour.hour,
          label: `${String(hour.pacificHour).padStart(2, "0")}:00`,
          pacificHour: hour.pacificHour,
          daytime,
          quietInteractive,
          quietRoutine,
          maxAcquireMs: hour.maxAcquireMs,
          quietNoProgressClaims: hour.quietNoProgressClaims,
        };
      }),
    [timeline],
  );

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const daytimeColor = tokens.resolveColor("var(--chart-1)");
    const quietInteractiveColor = tokens.resolveColor("var(--chart-2)");
    const quietRoutineColor = tokens.resolveColor("var(--destructive)");

    return {
      ...orchardBaseOption(tokens),
      grid: { top: 8, right: 12, bottom: 28, left: 48 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as { dataIndex?: number } | undefined;
          const datum =
            typeof first?.dataIndex === "number"
              ? chartData[first.dataIndex]
              : undefined;
          if (!datum) return "";
          const quiet = isQuietHour(datum.pacificHour);
          return [
            `<div style="font-weight:600;margin-bottom:3px;">${escapeTooltipHtml(datum.label)} PT${quiet ? " (quiet hours)" : ""}</div>`,
            datum.daytime > 0
              ? `<div>Daytime wakes: ${escapeTooltipHtml(formatCount(datum.daytime))}</div>`
              : "",
            datum.quietInteractive > 0
              ? `<div>Quiet interactive: ${escapeTooltipHtml(formatCount(datum.quietInteractive))}</div>`
              : "",
            datum.quietRoutine > 0
              ? `<div style="color:${quietRoutineColor};">Quiet routine: ${escapeTooltipHtml(formatCount(datum.quietRoutine))}</div>`
              : "",
            datum.maxAcquireMs > 0
              ? `<div style="color:${tokens.mutedForeground};">Max acquire ${escapeTooltipHtml(formatDuration(datum.maxAcquireMs))}</div>`
              : "",
            datum.quietNoProgressClaims > 0
              ? `<div style="color:${tokens.resolveColor("var(--warning-ink)")};">${escapeTooltipHtml(formatCount(datum.quietNoProgressClaims))} quiet no-progress claims</div>`
              : "",
          ].join("");
        },
      },
      xAxis: {
        type: "category",
        data: chartData.map((d) => d.label),
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          interval: (index: number) =>
            (chartData[index]?.pacificHour ?? 1) % 4 === 0,
        },
      },
      yAxis: {
        type: "value",
        splitNumber: 4,
        ...axis,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (value: number) => formatCount(value),
        },
      },
      series: [
        {
          name: "Daytime",
          type: "bar",
          stack: "wakes",
          barMaxWidth: 24,
          itemStyle: {
            color: daytimeColor,
            borderColor: tokens.card,
            borderWidth: 1,
          },
          data: chartData.map((d) => d.daytime),
        },
        {
          name: "Quiet interactive",
          type: "bar",
          stack: "wakes",
          barMaxWidth: 24,
          itemStyle: {
            color: quietInteractiveColor,
            borderColor: tokens.card,
            borderWidth: 1,
          },
          data: chartData.map((d) => d.quietInteractive),
        },
        {
          name: "Quiet routine",
          type: "bar",
          stack: "wakes",
          barMaxWidth: 24,
          itemStyle: {
            color: quietRoutineColor,
            borderColor: tokens.card,
            borderWidth: 1,
          },
          data: chartData.map((d) => d.quietRoutine),
        },
      ],
    };
  }, [tokens, chartData]);

  return (
    <Section
      headingAs="h3"
      compact
      title="Neon wakes (24h, Pacific)"
      caption="Daytime wakes vs. quiet-hours (23:00–07:00 PT) interactive and routine wakes."
    >
      <div className="h-56 w-full">
        <PeriodChart
          option={option}
          periods={chartData.map((d) => d.hour)}
          describe={(index) => {
            const datum = chartData[index];
            return datum
              ? datum.label +
                  " PT · " +
                  datum.daytime +
                  " daytime · " +
                  datum.quietInteractive +
                  " interactive · " +
                  datum.quietRoutine +
                  " routine"
              : "No data";
          }}
          ariaLabel="Neon database wakes over the last 24 hours by Pacific hour"
        />
      </div>
    </Section>
  );
}

type QuietWakeRow = ExecutionMetrics["quietWakes"][number];
const quietWakeHelper = createCubbyColumnHelper<QuietWakeRow>();
const quietWakeColumns = createCubbyColumnCollection<QuietWakeRow>((add) => {
  add(
    quietWakeHelper.accessor("route", {
      id: "route",
      header: "Route",
      size: 200,
      meta: attachCubbyColumnMeta<QuietWakeRow>({
        entityColumnRole: "identity",
      }),
      cell: ({ getValue }) => (
        <MiddleTruncate
          text={getValue()}
          title={getValue()}
          className="font-mono text-xs font-medium"
        />
      ),
    }),
  );
  add(
    quietWakeHelper.accessor("workload", {
      id: "workload",
      header: "Workload",
      size: 130,
      cell: ({ getValue }) => (
        <span className="font-mono text-xs text-muted-foreground">
          {getValue()}
        </span>
      ),
    }),
  );
  add(
    quietWakeHelper.accessor((row) => row.operations || "", {
      id: "operations",
      header: "Operations",
      size: 210,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ prose: true }),
      cell: ({ getValue }) =>
        getValue() ? (
          <MiddleTruncate
            text={getValue()}
            title={getValue()}
            className="font-mono text-xs text-muted-foreground"
          />
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    }),
  );
  add(
    quietWakeHelper.accessor("routine", {
      id: "kind",
      header: "Kind",
      size: 130,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ widthKind: "state" }),
      cell: ({ getValue }) =>
        getValue() ? (
          <Badge variant="warning" size="sm">
            Routine
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground">
            Interactive/client
          </span>
        ),
    }),
  );
  add(
    quietWakeHelper.accessor("invocations", {
      id: "invocations",
      header: "Calls",
      size: 75,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    quietWakeHelper.accessor("queries", {
      id: "queries",
      header: "Queries",
      size: 85,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    quietWakeHelper.accessor("acquires", {
      id: "acquires",
      header: "Acquires",
      size: 85,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    quietWakeHelper.accessor("maxAcquireMs", {
      id: "maxAcquire",
      header: "Max acquire",
      size: 105,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ numeric: true }),
      cell: ({ getValue }) => formatDuration(getValue()),
    }),
  );
});

const quietWakeSearch = {
  text: (row: QuietWakeRow) => `${row.route} ${row.workload} ${row.operations}`,
  placeholder: "Filter quiet-hour wakes…",
};

/** Every route that woke the database during quiet hours, routine work first. */
function QuietWakes({ wakes }: { wakes: ExecutionMetrics["quietWakes"] }) {
  const rows = useMemo(
    () =>
      wakes.toSorted(
        (a, b) =>
          Number(b.routine) - Number(a.routine) || b.queries - a.queries,
      ),
    [wakes],
  );
  const table = useLocalTable({
    rows,
    columns: quietWakeColumns,
    getRowId: (row) => `${row.route}:${row.workload}:${row.operations}`,
    search: quietWakeSearch,
  });

  return (
    <Section
      headingAs="h3"
      compact
      title="Quiet-hours DB wakes"
      count={rows.length}
    >
      <RTable
        table={table}
        embedded
        ariaLabel="Quiet-hours DB wakes"
        emptyState="No database wakes recorded during quiet hours in this window."
        withoutImages="Rows summarize database wakes during quiet hours."
      />
    </Section>
  );
}

type QueueWorkloadRow = ExecutionMetrics["queueWorkloads"][number];
const queueWorkloadHelper = createCubbyColumnHelper<QueueWorkloadRow>();
const queueWorkloadColumns = createCubbyColumnCollection<QueueWorkloadRow>(
  (add) => {
    add(
      queueWorkloadHelper.accessor("workload", {
        id: "workload",
        header: "Workload",
        size: 170,
        meta: attachCubbyColumnMeta<QueueWorkloadRow>({
          entityColumnRole: "identity",
        }),
        cell: ({ getValue }) => (
          <span className="font-mono text-xs font-medium">{getValue()}</span>
        ),
      }),
    );
    add(
      queueWorkloadHelper.accessor("route", {
        id: "route",
        header: "Route",
        size: 220,
        cell: ({ getValue }) => (
          <MiddleTruncate
            text={getValue()}
            title={getValue()}
            className="font-mono text-xs text-muted-foreground"
          />
        ),
      }),
    );
    add(
      queueWorkloadHelper.accessor("invocations", {
        id: "invocations",
        header: "Invocations",
        size: 100,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<QueueWorkloadRow>({ numeric: true }),
        cell: ({ getValue }) => formatCount(getValue()),
      }),
    );
    add(
      queueWorkloadHelper.accessor("queries", {
        id: "queries",
        header: "Queries",
        size: 95,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<QueueWorkloadRow>({ numeric: true }),
        cell: ({ getValue }) => formatCount(getValue()),
      }),
    );
    add(
      queueWorkloadHelper.accessor("acquires", {
        id: "acquires",
        header: "Acquires",
        size: 95,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<QueueWorkloadRow>({ numeric: true }),
        cell: ({ getValue }) => formatCount(getValue()),
      }),
    );
    add(
      queueWorkloadHelper.accessor("totalQueryMs", {
        id: "totalQuery",
        header: "Total query time",
        size: 130,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<QueueWorkloadRow>({ numeric: true }),
        cell: ({ getValue }) => formatDuration(getValue()),
      }),
    );
  },
);

/** Queue and scheduled workloads by database cost, heaviest first. */
function QueueWorkloads({
  workloads,
}: {
  workloads: ExecutionMetrics["queueWorkloads"];
}) {
  const table = useLocalTable({
    rows: workloads,
    columns: queueWorkloadColumns,
    getRowId: (row) => `${row.workload}:${row.route}`,
    initialSorting: [{ id: "totalQuery", desc: true }],
  });

  return (
    <Section
      headingAs="h3"
      compact
      title="Queue & scheduled DB workloads"
      count={workloads.length}
    >
      <RTable
        table={table}
        embedded
        ariaLabel="Queue & scheduled DB workloads"
        emptyState="No queue or scheduled database work recorded in this window."
        withoutImages="Rows summarize background workload database time."
      />
    </Section>
  );
}

function AskTiers({ asks }: { asks: ExecutionMetrics["asks"] }) {
  const rows = asks.toSorted((a, b) => b.calls - a.calls);
  return (
    <Section headingAs="h3" compact title="AI Asks by tier and rung">
      <StaticTable
        rows={rows}
        rowKey={(row) => `${row.feature}:${row.tier}:${row.rung}`}
        emptyMessage="No Asks recorded in this window."
        columns={[
          {
            id: "feature",
            header: "Feature",
            rowHeader: true,
            cellClassName: "font-mono",
            cell: (row) => row.feature,
          },
          { id: "tier", header: "Tier", cell: (row) => row.tier },
          { id: "rung", header: "Rung", cell: (row) => row.rung },
          {
            id: "calls",
            header: "Calls",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.calls),
          },
          {
            id: "limited",
            header: "Rate limited",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.rateLimited),
          },
        ]}
      />
    </Section>
  );
}

const RECOMPUTE_TONE = {
  ok: "positive",
  warning: "warning",
  error: "destructive",
} as const;

const waited = (ms: number) => (ms > 0 ? formatDuration(ms) : "0ms");

/**
 * The derived-value queue: captured writes the drain has not reached, sweep requests waiting
 * for their chain, and how long a write took to reach a recomputed value over the last day.
 */
function DerivedRecompute({
  status,
}: {
  status: ExecutionMetrics["derivedRecompute"];
}) {
  const drains = status.drains;
  return (
    <Section
      headingAs="h3"
      compact
      title="Derived recompute"
      caption={status.summary}
    >
      <Stack gap="md">
        <KeyNumbers
          layout="strip"
          label="Derived recompute summary"
          items={[
            {
              id: "derived-health",
              label: "Queue",
              value:
                status.health === "ok"
                  ? "Caught up"
                  : status.health === "warning"
                    ? "Behind"
                    : "Stuck",
              tone: RECOMPUTE_TONE[status.health],
              context: status.draining ? "Draining now" : "Idle",
            },
            {
              id: "derived-lag-p50",
              label: "Typical lag (24h)",
              value: drains ? waited(drains.lagMsP50) : "—",
              context: drains
                ? `slow end ${waited(drains.lagMsP95)} · max ${waited(drains.lagMsMax)}`
                : "No drain recorded",
            },
            {
              id: "derived-batches",
              label: "Drain batches (24h)",
              value: formatCount(drains?.batches ?? 0),
              context: `${formatCount(drains?.rows ?? 0)} captured writes`,
            },
            {
              id: "derived-failures",
              label: "Drain failures (24h)",
              value: formatCount(drains?.failures ?? 0),
              tone: drains?.failures ? "warning" : undefined,
              context: "Retried by the queue",
            },
          ]}
        />
        <div className="grid gap-6 lg:grid-cols-2">
          <StaticTable
            rows={status.pending}
            rowKey={(row) => row.table}
            emptyMessage="No captured write is waiting."
            columns={[
              {
                id: "table",
                header: "Captured table",
                rowHeader: true,
                cellClassName: "font-mono",
                cell: (row) => row.table,
              },
              {
                id: "rows",
                header: "Writes",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => formatCount(row.rows),
              },
              {
                id: "oldest",
                header: "Oldest",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => waited(row.oldestAgeMs),
              },
            ]}
          />
          <StaticTable
            rows={status.sweeps}
            rowKey={(row) => row.target}
            emptyMessage="No full sweep is pending."
            columns={[
              {
                id: "target",
                header: "Sweep target",
                rowHeader: true,
                cellClassName: "font-mono",
                cell: (row) => row.target,
              },
              {
                id: "requests",
                header: "Requests",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => formatCount(row.requests),
              },
              {
                id: "oldest",
                header: "Oldest",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => waited(row.oldestAgeMs),
              },
              {
                id: "chain",
                header: "Chain",
                cell: (row) =>
                  row.chain ? (
                    [
                      `page ${formatCount(row.chain.pages)}`,
                      row.chain.processed === null
                        ? null
                        : `${formatCount(row.chain.processed)} records`,
                      waited(row.chain.runningMs),
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  ) : (
                    <Badge variant="warning">Not running</Badge>
                  ),
              },
            ]}
          />
        </div>
      </Stack>
    </Section>
  );
}

/** Funding-paused import Runs and the one action that resumes them. */
function FundingPaused({ count }: { count: number }) {
  const redispatch = useActionMutation({
    mutationFn: () =>
      aiFunding.redispatchFundingPausedImports.mutationOptions(),
    success: (result: { resumed: number }) =>
      result.resumed
        ? `Resumed ${formatCount(result.resumed)} ${result.resumed === 1 ? "Run" : "Runs"}`
        : "No Run could resume yet",
    error: "Couldn't resume funding-paused Runs",
  });
  return (
    <Row gap="sm" align="center">
      <span>{formatCount(count)}</span>
      {count ? (
        <Button
          size="xs"
          variant="outline"
          disabled={redispatch.isPending}
          onClick={() => redispatch.mutate({})}
        >
          {redispatch.isPending ? "Resuming…" : "Resume"}
        </Button>
      ) : null}
    </Row>
  );
}

/** Execution telemetry: Neon wakes, quiet-hours sources, queue workloads, and collapsed scheduler internals. */
export function ExecutionMetricsSection() {
  const read = useQuery(executionMetricsQueryOptions());
  const data = read.data;

  const summary = useMemo(() => {
    if (!data) return null;
    const totalWakes = sum(data.neonTimeline.map((hour) => hour.wakeCount));
    const quietRoutine = sum(
      data.neonTimeline.map((hour) => hour.quietRoutineWakes),
    );
    const maxAcquireMs = Math.max(
      0,
      ...data.neonTimeline.map((hour) => hour.maxAcquireMs),
    );
    const rateLimitedAsks = sum(data.asks.map((ask) => ask.rateLimited));
    const passPages = sum(data.passes.map((pass) => pass.pages));
    const gateWaits = sum(data.laneContention.map((lane) => lane.count));
    return {
      totalWakes,
      quietRoutine,
      maxAcquireMs,
      rateLimitedAsks,
      passPages,
      gateWaits,
    };
  }, [data]);

  return (
    <Section headingAs="h2" title="Execution">
      {read.isError ? (
        <ErrorDisplay
          title="execution metrics"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      ) : !data || !summary ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading execution metrics">
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-5.5 w-2/3" />
        </Stack>
      ) : (
        <Stack gap="lg">
          <KeyNumbers
            layout="strip"
            label="Execution telemetry summary"
            items={[
              {
                id: "wakes-24h",
                label: "DB wakes (24h)",
                value: formatCount(summary.totalWakes),
                context: `${formatCount(summary.passPages)} pass pages`,
              },
              {
                id: "quiet-routine",
                label: "Quiet routine wakes",
                value: formatCount(summary.quietRoutine),
                tone: summary.quietRoutine > 0 ? "warning" : "positive",
                context: `${formatCount(data.quietWakes.length)} quiet-hour routes`,
              },
              {
                id: "max-acquire",
                label: "Max acquire",
                value:
                  summary.maxAcquireMs > 0
                    ? formatDuration(summary.maxAcquireMs)
                    : "0ms",
                context: `${formatCount(summary.gateWaits)} lane gate waits`,
              },
              {
                id: "rate-limited",
                label: "Rate-limited Asks",
                value: formatCount(summary.rateLimitedAsks),
                tone: summary.rateLimitedAsks > 0 ? "warning" : undefined,
                context: `${formatCount(sum(data.asks.map((ask) => ask.calls)))} total asks`,
              },
              {
                id: "funding-paused",
                label: "Funding-paused Runs",
                value: <FundingPaused count={data.fundingPausedRuns} />,
                tone: data.fundingPausedRuns > 0 ? "warning" : undefined,
                context: "AI funding holds",
              },
            ]}
          />
          <DerivedRecompute status={data.derivedRecompute} />
          <NeonTimeline timeline={data.neonTimeline} />
          <QuietWakes wakes={data.quietWakes} />
          <QueueWorkloads workloads={data.queueWorkloads} />
          <Disclosure
            summary={`Scheduler internals (${formatCount(data.passes.length)} passes · ${formatCount(data.wakes.length)} wake sources · ${formatCount(data.asks.length)} ask tiers)`}
          >
            <Stack gap="lg" className="pt-3">
              <PassTimings passes={data.passes} />
              <div className="grid gap-6 lg:grid-cols-2">
                <WakeSources wakes={data.wakes} />
                <LaneContention lanes={data.laneContention} />
              </div>
              <AskTiers asks={data.asks} />
            </Stack>
          </Disclosure>
        </Stack>
      )}
    </Section>
  );
}
