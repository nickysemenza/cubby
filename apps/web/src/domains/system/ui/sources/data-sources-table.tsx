import { DATA_SOURCES, dataSourceKey } from "@cubby/schemas/data-sources";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMemo, useState } from "react";

import RTable from "~/entity/table/table";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { StackedValue } from "~/ui/data-ink/stacked-value";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { type Fact, Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Section } from "~/ui/surfaces/section";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

type SourceStatus = SourcesOverview["sourceStatuses"][number];

const CATALOG_ORDER = new Map(
  dataSourceKey.options.map((key, index) => [key, index]),
);

const MEMBER_ONLY_NOTE = "Only you see this";

type DataSourceRow = {
  key: SourceStatus["key"];
  label: string;
  arrival: "automatic" | "by_hand";
  arrivalLabel: "Automatic" | "By hand";
  rhythmDays: number | null;
  visibility: "household" | "member";
  description: string;
  status: SourceStatus;
  overdueDays: number | null;
};

function computeOverdueDays(
  status: SourceStatus,
  rhythmDays: number | null,
  nowMs: number,
): number | null {
  if (
    status.state !== "overdue" ||
    rhythmDays === null ||
    !status.lastSuccessfulCheckAt
  )
    return null;
  const dueDay = shiftPlainDate(
    householdLocalDate(new Date(status.lastSuccessfulCheckAt)),
    rhythmDays,
  );
  const days = plainDateDaysBetween(
    dueDay,
    householdLocalDate(new Date(nowMs)),
  );
  return days > 0 ? days : null;
}

function overdueLabel(days: number | null): string {
  if (days === null) return "Overdue";
  return days === 1
    ? "Overdue by 1 day"
    : `Overdue by ${formatCount(days)} days`;
}

function sortRank(row: DataSourceRow): number {
  if (row.status.state === "overdue") return 0;
  if (row.status.state === "due") return 1;
  if (row.arrival === "by_hand") return 2;
  return 3;
}

function buildDataSourceRows(
  sourceStatuses: readonly SourceStatus[],
  nowMs: number,
): DataSourceRow[] {
  return sourceStatuses
    .map((status): DataSourceRow => {
      const def = DATA_SOURCES[status.key];
      return {
        key: status.key,
        label: def.label,
        arrival: def.arrival,
        arrivalLabel: def.arrival === "by_hand" ? "By hand" : "Automatic",
        rhythmDays: def.rhythmDays,
        visibility: def.visibility,
        description: def.description,
        status,
        overdueDays: computeOverdueDays(status, def.rhythmDays, nowMs),
      };
    })
    .sort((a, b) => {
      const rankDiff = sortRank(a) - sortRank(b);
      if (rankDiff !== 0) return rankDiff;
      if (a.status.state === "overdue" && b.status.state === "overdue") {
        const overdueDiff = (b.overdueDays ?? 0) - (a.overdueDays ?? 0);
        if (overdueDiff !== 0) return overdueDiff;
      }
      return (
        (CATALOG_ORDER.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
        (CATALOG_ORDER.get(b.key) ?? Number.MAX_SAFE_INTEGER)
      );
    });
}

function SourceFreshnessStatus({ row }: { row: DataSourceRow }) {
  const { state } = row.status;
  if (state === "overdue") {
    return (
      <Badge variant="urgency" size="sm">
        <WarningIcon aria-hidden weight="bold" />
        {overdueLabel(row.overdueDays)}
      </Badge>
    );
  }
  if (state === "due") {
    return (
      <Badge variant="warning" size="sm">
        <CalendarIcon aria-hidden weight="bold" />
        Due today
      </Badge>
    );
  }
  if (state === "not_connected") {
    return (
      <StateBadge
        option={{ label: "Not connected", stage: "ended" }}
        phase="finished"
      />
    );
  }
  if (state === "never") {
    return (
      <StateBadge
        option={{ label: "None recorded yet", stage: "waiting" }}
        phase="active"
      />
    );
  }
  if (row.rhythmDays !== null) {
    return (
      <StateBadge
        option={{ label: "Up to date", stage: "done" }}
        phase="finished"
      />
    );
  }
  return <span className="text-muted-foreground">—</span>;
}

function LastSyncedCell({ status }: { status: SourceStatus }) {
  // oxlint-disable-next-line react/purity -- matches DateDisplay's pre-subscription fallback until the display clock ticks
  const nowMs = useDisplayNow() ?? Date.now();
  if (status.lastSuccessfulCheckAt) {
    return <DateDisplay timestamp={status.lastSuccessfulCheckAt} />;
  }
  if (status.lastReportedAt) {
    // Cubby heard from it, but can't tell whether anything was missed.
    const reportedAt = new Date(status.lastReportedAt);
    return (
      <time
        dateTime={status.lastReportedAt}
        title={`Last reported ${formatInstant(reportedAt, "timestampExact")}`}
        suppressHydrationWarning
      >
        <StackedValue
          primary={formatCompactRelative(reportedAt, nowMs).replace(
            / ago$/,
            "",
          )}
          secondary="reported"
        />
      </time>
    );
  }
  return <span className="text-muted-foreground">—</span>;
}

const dataSourceHelper = createCubbyColumnHelper<DataSourceRow>();

const dataSourceColumns = createCubbyColumnCollection<DataSourceRow>((add) => {
  add(
    dataSourceHelper.accessor("label", {
      id: "source",
      header: "Source",
      size: 114,
      meta: attachCubbyColumnMeta<DataSourceRow>({
        entityColumnRole: "identity",
      }),
      cell: ({ getValue }) => <span className="font-medium">{getValue()}</span>,
    }),
  );
  add(
    dataSourceHelper.accessor((row) => row.status.state, {
      id: "status",
      header: "Status",
      size: 128,
      meta: attachCubbyColumnMeta<DataSourceRow>({ widthKind: "state" }),
      cell: ({ row }) => <SourceFreshnessStatus row={row.original} />,
    }),
  );
  add(
    dataSourceHelper.accessor(
      (row) => row.status.lastSuccessfulCheckAt ?? row.status.lastReportedAt,
      {
        id: "lastSynced",
        header: "Last synced",
        size: 142,
        meta: attachCubbyColumnMeta<DataSourceRow>({ widthKind: "date" }),
        cell: ({ row }) => <LastSyncedCell status={row.original.status} />,
      },
    ),
  );
  add(
    dataSourceHelper.accessor("arrivalLabel", {
      id: "arrival",
      header: "How it syncs",
      size: 152,
      cell: ({ row }) => {
        const { arrival, arrivalLabel, rhythmDays } = row.original;
        if (arrival === "by_hand") {
          return (
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <Badge variant="secondary" size="sm">
                {arrivalLabel}
              </Badge>
              {rhythmDays !== null ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  every {formatCount(rhythmDays)} days
                </span>
              ) : null}
            </span>
          );
        }
        return (
          <span className="text-xs text-muted-foreground">{arrivalLabel}</span>
        );
      },
    }),
  );
  add(
    dataSourceHelper.accessor((row) => row.status.lastNewEvidenceAt, {
      id: "lastNewEvidence",
      header: "Last brought in",
      size: 115,
      cell: ({ row }) =>
        row.original.status.lastNewEvidenceAt ? (
          <DateDisplay timestamp={row.original.status.lastNewEvidenceAt} />
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    }),
  );
  add(
    dataSourceHelper.accessor("description", {
      id: "detail",
      header: "Details",
      size: 320,
      meta: attachCubbyColumnMeta<DataSourceRow>({ prose: true }),
      cell: ({ row }) => {
        const { description, visibility } = row.original;
        return (
          <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {visibility === "member" ? (
              <Badge variant="outline" size="xs">
                <LockIcon aria-hidden />
                {MEMBER_ONLY_NOTE}
              </Badge>
            ) : null}
            <span className="min-w-0 truncate">{description}</span>
          </span>
        );
      },
    }),
  );
});

function DataSourceInspector({
  row,
  onClose,
}: {
  row: DataSourceRow;
  onClose: () => void;
}) {
  const { status } = row;
  const facts: Fact[] = [
    {
      label: "How it syncs",
      value:
        row.rhythmDays !== null
          ? `${row.arrivalLabel} · every ${formatCount(row.rhythmDays)} days`
          : row.arrivalLabel,
    },
    ...(status.state !== "ok" || row.rhythmDays !== null
      ? [{ label: "Status", value: <SourceFreshnessStatus row={row} /> }]
      : []),
    ...(status.lastSuccessfulCheckAt
      ? [
          {
            label: "Last synced",
            value: (
              <DateDisplay
                timestamp={status.lastSuccessfulCheckAt}
                stacked={false}
              />
            ),
          },
        ]
      : []),
    ...(status.lastReportedAt &&
    status.lastReportedAt !== status.lastSuccessfulCheckAt
      ? [
          {
            label: "Last reported",
            value: (
              <DateDisplay timestamp={status.lastReportedAt} stacked={false} />
            ),
          },
        ]
      : []),
    ...(status.lastNewEvidenceAt
      ? [
          {
            label: "Last brought in",
            value: (
              <DateDisplay
                timestamp={status.lastNewEvidenceAt}
                stacked={false}
              />
            ),
          },
        ]
      : []),
    ...(row.visibility === "member"
      ? [{ label: "Visibility", value: MEMBER_ONLY_NOTE }]
      : []),
  ];

  return (
    <SidePanel label={row.label} title={row.label} onClose={onClose}>
      <Stack gap="md" className="p-4">
        <p className="text-sm text-muted-foreground">{row.description}</p>
        <Facts layout="list" facts={facts} />
      </Stack>
    </SidePanel>
  );
}

export function DataSourcesTable({
  sourceStatuses,
}: {
  sourceStatuses: SourcesOverview["sourceStatuses"];
}) {
  const [selectedKey, setSelectedKey] = useState<SourceStatus["key"] | null>(
    null,
  );
  // oxlint-disable-next-line react/purity -- matches DateDisplay's pre-subscription fallback until the display clock ticks
  const nowMs = useDisplayNow() ?? Date.now();
  const rows = useMemo(
    () => buildDataSourceRows(sourceStatuses, nowMs),
    [sourceStatuses, nowMs],
  );
  const selectedRow = useMemo(
    () => rows.find((row) => row.key === selectedKey) ?? null,
    [rows, selectedKey],
  );
  const table = useLocalTable({
    rows,
    columns: dataSourceColumns,
    getRowId: (row) => row.key,
  });

  return (
    <Section
      headingAs="h2"
      title="Data sources"
      count={rows.length}
      caption="Automatic and by-hand sources, with overdue and manual syncs listed first."
    >
      {rows.length === 0 ? (
        <EmptyState size="inline">
          No source status recorded yet. Refresh to check sources.
        </EmptyState>
      ) : (
        <RTable
          table={table}
          embedded
          ariaLabel="Data sources"
          withoutImages="Rows summarize how and when each data source last synced."
          currentRowId={selectedRow?.key}
          onRowClick={(row) =>
            setSelectedKey((prev) =>
              prev === row.original.key ? null : row.original.key,
            )
          }
          inspector={{
            content: selectedRow ? (
              <DataSourceInspector
                row={selectedRow}
                onClose={() => setSelectedKey(null)}
              />
            ) : null,
            title: "Data source detail",
            onClose: () => setSelectedKey(null),
          }}
        />
      )}
    </Section>
  );
}
