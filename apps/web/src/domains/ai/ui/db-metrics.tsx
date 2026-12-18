import type {
  dbMetricsBucketSchema,
  dbMetricsRowSchema,
} from "@cubby/schemas/ai";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { z } from "zod";

import { LatencyProbeCard } from "~/domains/system/ui/developer-diagnostics";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Facts } from "~/ui/domain/facts";
import { Badge } from "~/ui/primitives/badge";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

import { DbLatencyChart } from "./db-latency-chart";

type DbMetricRow = z.infer<typeof dbMetricsRowSchema>;

const rowKeyOf = (row: DbMetricRow) => `${row.route}::${row.workload}`;

/**
 * Compact non-additive stage meter comparing independent p95 wait stages
 * (pool acquire, client queue) and SQL work (query active wall) against total
 * duration p95. Quantiles are never summed or combined into a headline claim.
 */
function StageBarCell({ row }: { row: DbMetricRow }) {
  const denom = Math.max(
    1,
    row.durationMsP95,
    row.acquireActiveWallMsP95,
    row.clientQueueActiveWallMsP95,
    row.queryActiveWallMsP95,
  );
  const pct = (ms: number) =>
    `${Math.min(100, Math.max(ms > 0 ? 4 : 0, (ms / denom) * 100))}%`;
  const bars = [
    {
      id: "acq",
      short: "Acq",
      ms: row.acquireActiveWallMsP95,
      tone: "bg-warning-ink/70",
    },
    {
      id: "queue",
      short: "Queue",
      ms: row.clientQueueActiveWallMsP95,
      tone: "bg-warning-ink/45",
    },
    {
      id: "sql",
      short: "SQL",
      ms: row.queryActiveWallMsP95,
      tone: "bg-chart-1",
    },
  ] as const;
  return (
    <div
      className="flex min-w-32 flex-col gap-0.5 py-0.5"
      title={`Independent p95 stages (not additive) — Acquire wait: ${formatDuration(row.acquireActiveWallMsP95)}, Queue wait: ${formatDuration(row.clientQueueActiveWallMsP95)}, SQL wall: ${formatDuration(row.queryActiveWallMsP95)} (Total p95: ${formatDuration(row.durationMsP95)})`}
    >
      {bars.map((bar) => (
        <div key={bar.id} className="flex items-center gap-1.5">
          <span className="w-8 font-mono text-2xs text-muted-foreground">
            {bar.short}
          </span>
          <span className="h-1.5 flex-1 overflow-hidden rounded-[1.5px] bg-progress-track">
            <span
              className={`block h-full ${bar.tone}`}
              style={{ width: pct(bar.ms) }}
            />
          </span>
          <span className="w-10 text-right font-mono text-2xs text-muted-foreground tabular-nums">
            {formatDuration(bar.ms)}
          </span>
        </div>
      ))}
    </div>
  );
}

const dbHelper = createCubbyColumnHelper<DbMetricRow>();

const dbColumns = createCubbyColumnCollection<DbMetricRow>((add) => {
  add(
    dbHelper.accessor("route", {
      id: "route",
      header: "Route",
      size: 220,
      meta: attachCubbyColumnMeta<DbMetricRow>({
        entityColumnRole: "identity",
      }),
      cell: ({ row }) => (
        <MiddleTruncate
          text={row.original.route}
          title={row.original.route}
          className="font-mono text-xs font-medium"
        />
      ),
    }),
  );
  add(
    dbHelper.accessor("workload", {
      id: "workload",
      header: "Workload",
      size: 130,
      cell: ({ row }) => (
        <span className="font-mono text-xs text-muted-foreground">
          {row.original.workload}
        </span>
      ),
    }),
  );
  add(
    dbHelper.accessor("release", {
      id: "release",
      header: "Latest release",
      size: 120,
      cell: ({ row }) => {
        const count = row.original.releaseCount ?? 1;
        return (
          <span className="inline-flex items-center gap-1.5 font-mono text-xs">
            <span className="truncate" title={row.original.release}>
              {row.original.release.slice(0, 8) || "—"}
            </span>
            {count > 1 ? (
              <Badge variant="secondary" size="sm" className="font-mono">
                {count}
              </Badge>
            ) : null}
          </span>
        );
      },
    }),
  );
  add(
    dbHelper.accessor("invocations", {
      id: "invocations",
      header: "Calls",
      size: 85,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    dbHelper.accessor(
      (row) => (row.errorCount ?? 0) + (row.refusalCount ?? 0),
      {
        id: "failures",
        header: "Err / 429·503",
        size: 135,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
        cell: ({ row }) => {
          const errors = row.original.errorCount ?? 0;
          const throttles = row.original.refusalCount ?? 0;
          if (errors === 0 && throttles === 0) {
            return (
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                0 / 0
              </span>
            );
          }
          return (
            <span className="font-mono text-xs text-warning-ink tabular-nums">
              {formatCount(errors)} err · {formatCount(throttles)} 429/503
            </span>
          );
        },
      },
    ),
  );
  add(
    dbHelper.accessor("durationMsP95", {
      id: "duration",
      header: "Duration p50 / p95",
      size: 145,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
      cell: ({ row }) => (
        <span className="font-mono tabular-nums">
          {formatDuration(row.original.durationMsP50)} /{" "}
          {formatDuration(row.original.durationMsP95)}
        </span>
      ),
    }),
  );
  add(
    dbHelper.accessor("acquireActiveWallMsP95", {
      id: "stageSplit",
      header: "Wait vs SQL (p95)",
      size: 155,
      sortDescFirst: true,
      cell: ({ row }) => <StageBarCell row={row.original} />,
    }),
  );
  add(
    dbHelper.accessor("queryCountP95", {
      id: "queries",
      header: "Queries p50 / p95",
      size: 130,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
      cell: ({ row }) => (
        <span className="font-mono tabular-nums">
          {formatCount(Math.round(row.original.queryCountP50))} /{" "}
          {formatCount(Math.round(row.original.queryCountP95))}
        </span>
      ),
    }),
  );
  add(
    dbHelper.accessor("queryActiveWallMsP95", {
      id: "queryActive",
      header: "Query wall p50 / p95",
      size: 150,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
      cell: ({ row }) => (
        <span className="font-mono tabular-nums">
          {formatDuration(row.original.queryActiveWallMsP50)} /{" "}
          {formatDuration(row.original.queryActiveWallMsP95)}
        </span>
      ),
    }),
  );
  add(
    dbHelper.accessor("acquireActiveWallMsP95", {
      id: "acquire",
      header: "Pool acquire p50 / p95",
      size: 155,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
      cell: ({ row }) => (
        <span className="font-mono tabular-nums">
          {formatDuration(row.original.acquireActiveWallMsP50)} /{" "}
          {formatDuration(row.original.acquireActiveWallMsP95)}
        </span>
      ),
    }),
  );
  add(
    dbHelper.accessor("clientQueueActiveWallMsP95", {
      id: "clientQueue",
      header: "Queue wait p50 / p95",
      size: 150,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
      cell: ({ row }) => (
        <span className="font-mono tabular-nums">
          {formatDuration(row.original.clientQueueActiveWallMsP50)} /{" "}
          {formatDuration(row.original.clientQueueActiveWallMsP95)}
        </span>
      ),
    }),
  );
});

const dbSearch = {
  text: (row: DbMetricRow) => `${row.route} ${row.workload} ${row.release}`,
  placeholder: "Filter route, workload or release…",
};

function StageBreakdownPanel({ row }: { row: DbMetricRow }) {
  const stages = [
    {
      id: "acquire",
      label: "Pool acquire (checkout wait)",
      p50: row.acquireActiveWallMsP50,
      p95: row.acquireActiveWallMsP95,
      tone: "bg-warning-ink/70",
    },
    {
      id: "queue",
      label: "Client queue (connection wait)",
      p50: row.clientQueueActiveWallMsP50,
      p95: row.clientQueueActiveWallMsP95,
      tone: "bg-chart-3",
    },
    {
      id: "query",
      label: "Query active wall (SQL work)",
      p50: row.queryActiveWallMsP50,
      p95: row.queryActiveWallMsP95,
      tone: "bg-chart-1",
    },
    ...(row.queryMaxDurationMsP95 !== undefined
      ? [
          {
            id: "singleQuery",
            label: "Slowest single query (p95)",
            p50: null as number | null,
            p95: row.queryMaxDurationMsP95,
            tone: "bg-chart-2",
          },
        ]
      : []),
  ];
  const scale = Math.max(
    1,
    row.durationMsP95,
    ...stages.map((stage) => stage.p95),
  );
  return (
    <Panel tone="muted" caption="Wait vs SQL work (independent quantiles)">
      <Stack gap="xs">
        {stages.map((stage) => (
          <div key={stage.id} className="space-y-0.5">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="text-foreground">{stage.label}</span>
              <span className="font-mono text-muted-foreground tabular-nums">
                {stage.p50 === null
                  ? `p95 ${formatDuration(stage.p95)}`
                  : `${formatDuration(stage.p50)} / ${formatDuration(stage.p95)}`}
              </span>
            </div>
            <div
              aria-hidden
              className="h-1.5 w-full overflow-hidden rounded-[1.5px] bg-progress-track"
            >
              <div
                className={`h-full ${stage.tone}`}
                style={{
                  width: `${Math.min(100, Math.max(stage.p95 > 0 ? 3 : 0, (stage.p95 / scale) * 100))}%`,
                }}
              />
            </div>
          </div>
        ))}
        <p className="pt-1 text-2xs text-muted-foreground">
          Each bar scales independently against duration p95 (
          {formatDuration(row.durationMsP95)}). Stage p50/p95 quantiles are
          measured independently and are not additive.
        </p>
      </Stack>
    </Panel>
  );
}

function ReleaseBreakdownPanel({
  row,
  observedAt,
  releasesAvailable = true,
  onClose,
}: {
  row: DbMetricRow;
  observedAt?: string;
  releasesAvailable?: boolean;
  onClose: () => void;
}) {
  const releases = row.releases ?? [];
  const maxReleaseCalls = Math.max(
    0,
    ...releases.map((item) => item.invocations),
  );
  const minReleaseCalls = releases.length
    ? Math.min(...releases.map((item) => item.invocations))
    : 0;
  const unevenVolume =
    releases.length > 1 &&
    maxReleaseCalls > 0 &&
    minReleaseCalls / maxReleaseCalls < 0.25;

  return (
    <SidePanel
      label={`${row.route} details`}
      eyebrow={`Database · ${row.workload}`}
      title={row.route}
      code={rowKeyOf(row)}
      onClose={onClose}
    >
      <Stack gap="md" className="p-3">
        <Facts
          layout="list"
          facts={[
            {
              label: "Invocations (24h)",
              value: formatCount(row.invocations),
              className: "font-mono tabular-nums",
            },
            {
              label: "HTTP errors / 429·503",
              value: `${formatCount(row.errorCount ?? 0)} errors · ${formatCount(row.refusalCount ?? 0)} HTTP 429/503`,
              className: "font-mono tabular-nums",
            },
            {
              label: "Duration p50 / p95",
              value: `${formatDuration(row.durationMsP50)} / ${formatDuration(row.durationMsP95)}`,
              className: "font-mono tabular-nums",
            },
            ...(row.acquireCountP95 !== undefined
              ? [
                  {
                    label: "Pool checkouts (p95)",
                    value: formatCount(Math.round(row.acquireCountP95)),
                    className: "font-mono tabular-nums",
                  },
                ]
              : []),
            ...(observedAt
              ? [
                  {
                    label: "Observed at",
                    value: formatInstant(observedAt, "timestampExact"),
                    className: "font-mono tabular-nums",
                  },
                ]
              : []),
          ]}
        />
        <StageBreakdownPanel row={row} />
        <Stack gap="xs">
          {!releasesAvailable ? (
            <p className="text-xs text-warning-ink">
              Per-release breakdown is currently unavailable; aggregate route
              metrics above remain valid.
            </p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Per-release breakdown across{" "}
                {formatCount((row.releaseCount ?? releases.length) || 1)}{" "}
                {(row.releaseCount ?? releases.length) === 1
                  ? "release"
                  : "releases"}
                .
              </p>
              {unevenVolume ? (
                <p className="text-xs text-warning-ink">
                  Release sample volumes differ materially (
                  {formatCount(minReleaseCalls)} vs{" "}
                  {formatCount(maxReleaseCalls)} calls); compare tail quantiles
                  with sample size in mind.
                </p>
              ) : null}
              <StaticTable
                rows={releases}
                rowKey={(item) => item.release}
                emptyMessage="No per-release breakdown recorded."
                columns={[
                  {
                    id: "release",
                    header: "Release",
                    rowHeader: true,
                    cellClassName: "font-mono text-xs",
                    cell: (item) => (
                      <span title={item.release}>
                        {item.release.slice(0, 8)}
                      </span>
                    ),
                  },
                  {
                    id: "invocations",
                    header: "Calls",
                    headClassName: "text-right",
                    cellClassName: "font-mono text-right tabular-nums",
                    cell: (item) => formatCount(item.invocations),
                  },
                  {
                    id: "errors",
                    header: "Err / 429·503",
                    headClassName: "text-right",
                    cellClassName: "font-mono text-right tabular-nums",
                    cell: (item) =>
                      `${formatCount(item.errorCount ?? 0)} / ${formatCount(item.refusalCount ?? 0)}`,
                  },
                  {
                    id: "duration",
                    header: "p50 / p95",
                    headClassName: "text-right",
                    cellClassName: "font-mono text-right tabular-nums",
                    cell: (item) =>
                      `${formatDuration(item.durationMsP50)} / ${formatDuration(item.durationMsP95)}`,
                  },
                ]}
              />
            </>
          )}
        </Stack>
      </Stack>
    </SidePanel>
  );
}

function DbMetricsTable({
  rows,
  observedAt,
  releasesAvailable = true,
  selectedOp,
  onSelectOp,
}: {
  rows: readonly DbMetricRow[];
  observedAt?: string;
  releasesAvailable?: boolean;
  selectedOp?: string;
  onSelectOp?: (op: string | null) => void;
}) {
  const [localSelectedKey, setLocalSelectedKey] = useState<string | null>(null);
  const selectedKey = onSelectOp ? (selectedOp ?? null) : localSelectedKey;
  const setSelectedKey = (next: string | null) => {
    if (onSelectOp) onSelectOp(next);
    else setLocalSelectedKey(next);
  };
  const selectedRow = useMemo(
    () => rows.find((row) => rowKeyOf(row) === selectedKey) ?? null,
    [rows, selectedKey],
  );
  const table = useLocalTable({
    rows,
    columns: dbColumns,
    getRowId: rowKeyOf,
    initialSorting: [{ id: "duration", desc: true }],
    search: dbSearch,
  });

  return (
    <Stack gap="xs">
      {selectedKey && !selectedRow ? (
        <p className="text-xs text-muted-foreground">
          Selected operation is not present in the current 24-hour window.
        </p>
      ) : null}
      <RTable
        table={table}
        embedded
        showColumnMenu
        ariaLabel="Database route metrics"
        withoutImages="Rows summarize database query latency, wait stages, and HTTP errors by route and workload."
        currentRowId={selectedRow ? rowKeyOf(selectedRow) : undefined}
        onRowClick={(row) =>
          setSelectedKey(selectedKey === row.id ? null : row.id)
        }
        inspector={{
          content: selectedRow ? (
            <ReleaseBreakdownPanel
              row={selectedRow}
              observedAt={observedAt}
              releasesAvailable={releasesAvailable}
              onClose={() => setSelectedKey(null)}
            />
          ) : null,
          title: "Database operation breakdown",
          onClose: () => setSelectedKey(null),
        }}
      />
    </Stack>
  );
}

type LastGoodMetrics = {
  rows: readonly DbMetricRow[];
  buckets?: readonly z.infer<typeof dbMetricsBucketSchema>[] | null;
  releasesAvailable: boolean;
  observedAt?: string;
  windowStart?: string;
  windowEnd?: string;
};

export function DbMetrics({
  selectedOp,
  onSelectOp,
}: {
  selectedOp?: string;
  onSelectOp?: (op: string | null) => void;
} = {}) {
  const metrics = useQuery(ai.dbMetrics.queryOptions(undefined));
  const [lastGood, setLastGood] = useState<LastGoodMetrics | null>(null);

  useEffect(() => {
    if (metrics.data?.rows) {
      setLastGood({
        rows: metrics.data.rows,
        buckets: metrics.data.buckets,
        releasesAvailable: metrics.data.releasesAvailable ?? true,
        observedAt: metrics.data.observedAt,
        windowStart: metrics.data.windowStart,
        windowEnd: metrics.data.windowEnd,
      });
    }
  }, [metrics.data]);

  const currentSnapshot: LastGoodMetrics | null = metrics.data?.rows
    ? {
        rows: metrics.data.rows,
        buckets: metrics.data.buckets,
        releasesAvailable: metrics.data.releasesAvailable ?? true,
        observedAt: metrics.data.observedAt,
        windowStart: metrics.data.windowStart,
        windowEnd: metrics.data.windowEnd,
      }
    : lastGood;

  const refreshDegraded =
    currentSnapshot !== null &&
    (metrics.isError || (metrics.data !== undefined && !metrics.data.rows));
  const hourlySnapshot = currentSnapshot ?? metrics.data;
  const latencyChart = hourlySnapshot ? (
    <DbLatencyChart
      buckets={hourlySnapshot.buckets}
      windowStart={hourlySnapshot.windowStart}
      windowEnd={hourlySnapshot.windowEnd}
    />
  ) : null;
  const windowLabel =
    currentSnapshot?.windowStart && currentSnapshot?.windowEnd
      ? `Window ${formatInstant(currentSnapshot.windowStart, "dateShortTime")} → ${formatInstant(currentSnapshot.windowEnd, "dateShortTime")} PT`
      : metrics.data?.windowStart && metrics.data?.windowEnd
        ? `Window ${formatInstant(metrics.data.windowStart, "dateShortTime")} → ${formatInstant(metrics.data.windowEnd, "dateShortTime")} PT`
        : "Last 24 hours";

  return (
    <Stack gap="lg">
      <LatencyProbeCard />
      <Section
        headingAs="h2"
        title="Database operations (24h)"
        count={currentSnapshot?.rows.length}
        caption={`${windowLabel} · Grouped by route and workload. Stage bars show independent p95 acquire wait, queue wait, and SQL wall (not additive). Click any row for stage and release detail.`}
      >
        {metrics.isPending && !currentSnapshot ? (
          <Stack
            gap="xs"
            aria-busy="true"
            aria-label="Loading database metrics"
          >
            <Skeleton className="h-5.5 w-full" />
            <Skeleton className="h-5.5 w-full" />
            <Skeleton className="h-5.5 w-2/3" />
          </Stack>
        ) : metrics.isError && !currentSnapshot ? (
          <ErrorDisplay
            title="database metrics"
            error={metrics.error}
            onRetry={() => void metrics.refetch()}
          />
        ) : !currentSnapshot ? (
          <Stack gap="xs">
            <p className="text-sm text-muted-foreground">
              Database route metrics are unavailable.
            </p>
            {latencyChart}
          </Stack>
        ) : (
          <Stack gap="xs">
            {refreshDegraded ? (
              metrics.isError ? (
                <ErrorDisplay
                  title="database metrics refresh"
                  error={metrics.error}
                  onRetry={() => void metrics.refetch()}
                />
              ) : (
                <p className="text-xs text-warning-ink">
                  Analytics Engine is currently unavailable — showing last good
                  snapshot
                  {currentSnapshot.observedAt
                    ? ` from ${formatInstant(currentSnapshot.observedAt, "timestampExact")}`
                    : ""}
                  .
                </p>
              )
            ) : null}
            {!currentSnapshot.releasesAvailable ? (
              <p className="text-xs text-muted-foreground">
                Per-release breakdown unavailable for this window; aggregate
                route metrics remain current.
              </p>
            ) : null}
            {latencyChart}
            {currentSnapshot.rows.length ? (
              <DbMetricsTable
                rows={currentSnapshot.rows}
                observedAt={currentSnapshot.observedAt}
                releasesAvailable={currentSnapshot.releasesAvailable}
                selectedOp={selectedOp}
                onSelectOp={onSelectOp}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                No database route metrics recorded in this window.
              </p>
            )}
          </Stack>
        )}
      </Section>
    </Stack>
  );
}
