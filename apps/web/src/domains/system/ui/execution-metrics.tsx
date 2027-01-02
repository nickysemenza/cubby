import type { ExecutionMetrics } from "@cubby/schemas/ai";
import {
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { useQuery } from "@tanstack/react-query";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import {
  orchardBaseOption,
  useChartTokens,
  categoryAxis,
  valueAxis,
} from "~/lib/chart-theme";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { QUIET_HOURS_LABEL } from "~/lib/household-schedule";
import { formatCount, formatPercent } from "~/lib/number-format";
import {
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { PeriodChart, periodDelta } from "~/ui/data-ink/period-chart";
import { EChartRangePill } from "~/ui/data-ink/spark-echarts";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

const NUM = "font-mono tabular-nums text-right whitespace-nowrap";
const NUM_HEAD = "text-right";

/** 23:00–07:00 Pacific: routine work holds, so a wake here is unexpected. */
const isQuietHour = (pacificHour: number) =>
  pacificHour >= QUIET_HOURS_START || pacificHour < QUIET_HOURS_END;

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
        columns={(col) => [
          col.text("Pass", (row) => row.name, {
            rowHeader: true,
            cellClassName: "font-mono",
          }),
          col.number("Pages", (row) => formatCount(row.pages)),
          col.number("p50", (row) => formatDuration(row.durationMsP50)),
          col.number("p95", (row) => formatDuration(row.durationMsP95)),
          col.text("p50–p95 spread", (row) => (
            <EChartRangePill
              min={0}
              max={max}
              low={row.durationMsP50}
              high={row.durationMsP95}
              p50={row.durationMsP50}
              label={`p50 ${formatDuration(row.durationMsP50)}, p95 ${formatDuration(row.durationMsP95)}`}
            />
          )),
          {
            id: "errors",
            header: "Errors",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.errors ? (
                <span className="inline-flex items-center justify-end gap-1 text-destructive">
                  <ErrorIcon aria-hidden className="size-3 shrink-0" />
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
        columns={(col) => [
          col.text("Source", (row) => WAKE_SOURCE_LABEL[row.source], {
            rowHeader: true,
          }),
          col.number("Wakes", (row) => formatCount(row.count)),
          col.number("Cron fallback", (row) =>
            formatCount(row.cronFallbackCount),
          ),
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
        columns={(col) => [
          col.text("Lane", (row) => LANE_LABEL[row.lane], { rowHeader: true }),
          col.number("Waits", (row) => formatCount(row.count)),
          {
            id: "heat",
            header: <span className="sr-only">Relative contention</span>,
            headClassName: "w-1/2",
            cell: (row) => (
              <MeterBar
                value={row.count}
                max={max}
                fillClassName="bg-warning-ink"
              />
            ),
          },
        ]}
      />
    </Section>
  );
}

const wakeKinds = [
  { key: "daytime", name: "Daytime", color: "var(--chart-1)" },
  {
    key: "quietInteractive",
    name: "Quiet interactive",
    color: "var(--chart-2)",
  },
  { key: "quietRoutine", name: "Quiet routine", color: "var(--destructive)" },
] as const;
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
    return {
      ...orchardBaseOption(tokens),
      grid: { top: 8, right: 12, bottom: 28, left: 48 },
      xAxis: categoryAxis(
        tokens,
        chartData.map((d) => d.label),
        {
          interval: (index: number) =>
            (chartData[index]?.pacificHour ?? 1) % 4 === 0,
        },
      ),
      yAxis: valueAxis(tokens, (value) => formatCount(value), {
        splitNumber: 4,
      }),
      series: wakeKinds.map(({ name, key, color }) => ({
        name,
        type: "bar",
        stack: "wakes",
        barMaxWidth: 24,
        itemStyle: {
          color: tokens.resolveColor(color),
          borderColor: tokens.card,
          borderWidth: 1,
        },
        data: chartData.map((datum, index) =>
          index === chartData.length - 1
            ? {
                value: datum[key],
                itemStyle: {
                  opacity: 0.48,
                  borderColor: tokens.resolveColor(color),
                  borderType: "dashed",
                },
              }
            : datum[key],
        ),
      })),
    };
  }, [tokens, chartData]);
  if (!chartData.length)
    return (
      <p className="text-sm text-muted-foreground">
        No hourly database wake observations in the last 24 hours.
      </p>
    );
  const tableRows: ChartRowsDatum[] = chartData.map((d, index) => ({
    key: d.hour,
    label: `${formatInstant(d.hour, "isoDateTime")} PT`,
    value: d.daytime + d.quietInteractive + d.quietRoutine,
    color: d.quietRoutine > 0 ? "var(--destructive)" : "var(--chart-1)",
    detail: [
      `${formatCount(d.daytime)} daytime`,
      `${formatCount(d.quietInteractive)} quiet interactive`,
      `${formatCount(d.quietRoutine)} quiet routine`,
      index === chartData.length - 1 ? "partial" : null,
    ]
      .filter(Boolean)
      .join(" · "),
  }));
  return (
    <PeriodChart
      title="Neon wakes (24h, Pacific)"
      ariaLabel="Neon wakes (24h, Pacific)"
      periods={chartData.map((d) => d.hour)}
      partialIndexes={[chartData.length - 1]}
      formatPeriod={(period) => `${formatInstant(period, "isoDateTime")} PT`}
      caption={`Quiet hours run ${QUIET_HOURS_LABEL}.`}
      option={option}
      summary={formatCount(sum(timeline.map((d) => d.wakeCount))) + " wakes"}
      delta={(index) =>
        periodDelta(
          timeline[index]?.wakeCount,
          timeline[index - 1]?.wakeCount,
          "wakes vs prior hour",
        )
      }
      describe={(index) => {
        const d = chartData[index]!;
        return [
          ...wakeKinds.map(
            ({ key, name }) => formatCount(d[key]) + " " + name.toLowerCase(),
          ),
          d.maxAcquireMs > 0
            ? "Max acquire " + formatDuration(d.maxAcquireMs)
            : null,
          d.quietNoProgressClaims > 0
            ? formatCount(d.quietNoProgressClaims) + " quiet no-progress claims"
            : null,
        ]
          .filter(Boolean)
          .join(" · ");
      }}
      rows={tableRows}
      rowsLabel="Neon wakes by Pacific hour"
      formatValue={(v) => formatCount(v)}
      total={sum(timeline.map((d) => d.wakeCount))}
      totalLabel="Total wakes"
      legend={
        <ChartInlineLegend
          className="pt-0"
          items={wakeKinds.map((k) => ({
            key: k.key,
            label: k.name,
            color: k.color,
          }))}
        />
      }
    />
  );
}

type QuietWakeRow = ExecutionMetrics["quietWakes"][number];
const quietWakeHelper = createCubbyColumnHelper<QuietWakeRow>();
const quietWakeColumns = createCubbyColumnCollection<QuietWakeRow>((add) => {
  add(
    quietWakeHelper.accessor("route", {
      id: "route",
      header: "Route",
      size: 185,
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
      size: 112,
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
      size: 175,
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
      size: 118,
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
      size: 68,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    quietWakeHelper.accessor("queries", {
      id: "queries",
      header: "Queries",
      size: 76,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    quietWakeHelper.accessor("acquires", {
      id: "acquires",
      header: "Acquires",
      size: 78,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<QuietWakeRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    quietWakeHelper.accessor("maxAcquireMs", {
      id: "maxAcquire",
      header: "Max acquire",
      size: 100,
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
        size: 320,
        maxSize: 560,
        meta: attachCubbyColumnMeta<QueueWorkloadRow>({ prose: true }),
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

/** The queue's database load split by job, heaviest first. */
function JobWorkloads({ jobs }: { jobs: ExecutionMetrics["jobWorkloads"] }) {
  return (
    <Section
      headingAs="h3"
      compact
      title="Background jobs by database time"
      count={jobs.length}
      caption="Last 24 hours. Splits the queue rows above by job, so don't add the two."
    >
      <StaticTable
        rows={jobs}
        rowKey={(row) => row.job}
        emptyMessage="No background job used the database in this window."
        columns={(col) => [
          col.text("Job", (row) => row.job, {
            rowHeader: true,
            cellClassName: "font-mono",
          }),
          col.number("Runs", (row) => formatCount(row.runs)),
          col.number("Queries", (row) => formatCount(row.queries)),
          col.number("Queries per run", (row) =>
            formatCount(row.runs ? row.queries / row.runs : 0),
          ),
          col.number("Total query time", (row) =>
            formatDuration(row.totalQueryMs),
          ),
        ]}
      />
    </Section>
  );
}

/** Postgres pages are 8 KiB. */
const pagesToMb = (pages: number) => (pages * 8_192) / 1_000_000;

/** Statements the daytime check flagged for reading the most data. */
function ExpensiveQueries({
  queries,
}: {
  queries: ExecutionMetrics["expensiveQueries"];
}) {
  return (
    <Section
      headingAs="h3"
      compact
      title="Expensive queries"
      count={queries.length}
      caption="Flagged in the last 24 hours for reading the most data, cached or not. Counts run since Postgres last restarted."
    >
      <StaticTable
        rows={queries}
        rowKey={(row) => `${row.queryId}:${row.role}`}
        emptyMessage="No query was flagged in this window."
        columns={(col) => [
          col.text("Query", (row) => row.query, {
            rowHeader: true,
            truncate: true,
            cellClassName: "max-w-48 font-mono text-xs md:max-w-80",
          }),
          col.text("Role", (row) => row.role, { cellClassName: "font-mono" }),
          col.number("Calls", (row) => formatCount(row.calls)),
          col.number(
            "Read per call",
            (row) => `${formatCount(pagesToMb(row.pagesPerCall))} MB`,
          ),
          col.number("Share of reads", (row) => formatPercent(row.share)),
          col.number("Average time", (row) => formatDuration(row.meanMs)),
          col.text("Last flagged", (row) =>
            formatInstant(row.lastFlaggedAt, "dateShortTime"),
          ),
        ]}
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
        columns={(col) => [
          col.text("Feature", (row) => row.feature, {
            rowHeader: true,
            cellClassName: "font-mono",
          }),
          col.text("Tier", (row) => row.tier),
          col.text("Rung", (row) => row.rung),
          col.number("Calls", (row) => formatCount(row.calls)),
          col.number("Rate limited", (row) => formatCount(row.rateLimited)),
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
              value: drains ? formatDuration(drains.lagMsP50) : "—",
              context: drains
                ? `slow end ${formatDuration(drains.lagMsP95)} · max ${formatDuration(drains.lagMsMax)}`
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
            columns={(col) => [
              col.text("Captured table", (row) => row.table, {
                rowHeader: true,
                cellClassName: "font-mono",
              }),
              col.number("Writes", (row) => formatCount(row.rows)),
              col.number("Oldest", (row) => formatDuration(row.oldestAgeMs)),
            ]}
          />
          <StaticTable
            rows={status.sweeps}
            rowKey={(row) => row.target}
            emptyMessage="No full sweep is pending."
            columns={(col) => [
              col.text("Sweep target", (row) => row.target, {
                rowHeader: true,
                cellClassName: "font-mono",
              }),
              col.number("Requests", (row) => formatCount(row.requests)),
              col.number("Oldest", (row) => formatDuration(row.oldestAgeMs)),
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
                      formatDuration(row.chain.runningMs),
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
function FundingPausedAction({ count }: { count: number }) {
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
    <Row gap="sm" align="center" wrap>
      <span>AI funding holds</span>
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
  const read = useQuery(ai.executionMetrics.queryOptions(undefined));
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
        <QueryError query={read} title="execution metrics" />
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
                value: formatDuration(summary.maxAcquireMs),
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
                value: formatCount(data.fundingPausedRuns),
                tone: data.fundingPausedRuns > 0 ? "warning" : undefined,
                context: <FundingPausedAction count={data.fundingPausedRuns} />,
              },
            ]}
          />
          <DerivedRecompute status={data.derivedRecompute} />
          <NeonTimeline timeline={data.neonTimeline} />
          <QuietWakes wakes={data.quietWakes} />
          <QueueWorkloads workloads={data.queueWorkloads} />
          <JobWorkloads jobs={data.jobWorkloads} />
          <ExpensiveQueries queries={data.expensiveQueries} />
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
