import type { dbMetricsRowSchema } from "@cubby/schemas/ai";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { z } from "zod";

import { LatencyProbeCard } from "~/domains/system/ui/developer-diagnostics";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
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
import { Badge } from "~/ui/primitives/badge";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

type DbMetricRow = z.infer<typeof dbMetricsRowSchema>;

const rowKeyOf = (row: DbMetricRow) => `${row.route}\0${row.workload}`;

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
      size: 150,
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
      size: 130,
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
      header: "Invocations",
      size: 100,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<DbMetricRow>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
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

function ReleaseBreakdownPanel({
  row,
  onClose,
}: {
  row: DbMetricRow;
  onClose: () => void;
}) {
  const releases = row.releases ?? [];
  return (
    <SidePanel
      label={`${row.route} releases`}
      title={row.route}
      code={row.workload}
      onClose={onClose}
    >
      <Stack gap="md" className="p-3">
        <p className="text-xs text-muted-foreground">
          Last 24 hours across{" "}
          {formatCount((row.releaseCount ?? releases.length) || 1)}{" "}
          {(row.releaseCount ?? releases.length) === 1 ? "release" : "releases"}{" "}
          · {formatCount(row.invocations)} total invocations.
        </p>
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
                <span title={item.release}>{item.release.slice(0, 8)}</span>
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
              id: "duration",
              header: "p50 / p95",
              headClassName: "text-right",
              cellClassName: "font-mono text-right tabular-nums",
              cell: (item) =>
                `${formatDuration(item.durationMsP50)} / ${formatDuration(item.durationMsP95)}`,
            },
          ]}
        />
      </Stack>
    </SidePanel>
  );
}

function DbMetricsTable({ rows }: { rows: readonly DbMetricRow[] }) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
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
    <RTable
      table={table}
      embedded
      showColumnMenu
      ariaLabel="Database route metrics"
      withoutImages="Rows summarize database query latency by route and workload."
      currentRowId={selectedKey ?? undefined}
      onRowClick={(row) =>
        setSelectedKey((prev) => (prev === row.id ? null : row.id))
      }
      inspector={{
        content: selectedRow ? (
          <ReleaseBreakdownPanel
            row={selectedRow}
            onClose={() => setSelectedKey(null)}
          />
        ) : null,
        title: "Release breakdown",
        onClose: () => setSelectedKey(null),
      }}
    />
  );
}

export function DbMetrics() {
  const metrics = useQuery(ai.dbMetrics.queryOptions(undefined));

  return (
    <Stack gap="lg">
      <LatencyProbeCard />
      <Section
        headingAs="h2"
        title="Database operations (24h)"
        count={metrics.data?.rows?.length}
        caption="Grouped by route and workload. Click any row to inspect per-release p50 / p95 breakdowns."
      >
        {metrics.isPending ? (
          <Stack
            gap="xs"
            aria-busy="true"
            aria-label="Loading database metrics"
          >
            <Skeleton className="h-5.5 w-full" />
            <Skeleton className="h-5.5 w-full" />
            <Skeleton className="h-5.5 w-2/3" />
          </Stack>
        ) : metrics.isError ? (
          <ErrorDisplay
            title="database metrics"
            error={metrics.error}
            onRetry={() => void metrics.refetch()}
          />
        ) : !metrics.data.rows ? (
          <p className="text-sm text-muted-foreground">
            Analytics Engine is unavailable.
          </p>
        ) : !metrics.data.rows.length ? (
          <p className="text-sm text-muted-foreground">
            No database operations recorded in the last 24 hours.
          </p>
        ) : (
          <DbMetricsTable rows={metrics.data.rows} />
        )}
      </Section>
    </Stack>
  );
}
