import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMemo } from "react";

import {
  type MemberScope,
  useMemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { scheduleLabel } from "~/lib/household-schedule";
import { formatCount } from "~/lib/number-format";
import { scheduledJobDescriptor } from "~/lib/schedule-descriptors";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { HouseholdFacts, OwnedValue, PagedTable } from "./paged-table";
import { SourceDaysChart } from "./source-days-chart";

type Data = NonNullable<SourcesOverview["data"]>;
type Timeline = Data["googleCalendarTimeline"];
type Receipt = Timeline["recentReceipts"][number];

const TRIGGER_LABEL = {
  scheduled: "Scheduled",
  manual: "By hand",
  stale: "Out of date",
} as const satisfies Record<Receipt["trigger"], string>;

function LastSuccess({ at }: { at: string | null }) {
  const now = useDisplayNow();
  if (!at) return <span className="text-muted-foreground">Never</span>;
  const label =
    now === undefined
      ? formatInstant(at, "dateShortTime")
      : formatCompactRelative(at, now);
  return <span title={formatInstant(at, "timestampExact")}>{label}</span>;
}

function ReceiptStatus({ row }: { row: Receipt }) {
  if (row.status === "auth_required")
    return (
      <StatusText tone="warning" title={row.errorMessage ?? undefined}>
        Reconnect
      </StatusText>
    );
  if (row.status === "error")
    return (
      <StatusText tone="destructive" title={row.errorMessage ?? undefined}>
        Error
      </StatusText>
    );
  return <StatusText tone="positive">OK</StatusText>;
}

const helper = createCubbyColumnHelper<Receipt>();

const calendarColumns = (scope: MemberScope) =>
  createCubbyColumnCollection<Receipt>((add) => {
    add(
      helper.accessor("createdAt", {
        id: "completed",
        header: "Finished",
        size: 140,
        meta: attachCubbyColumnMeta<Receipt>({
          entityColumnRole: "identity",
          valueKind: "date",
          mono: true,
        }),
        cell: ({ row }) => (
          <span title={formatInstant(row.original.createdAt, "timestampExact")}>
            {formatInstant(row.original.createdAt, "monthDayTime")}
          </span>
        ),
      }),
    );
    add(
      helper.accessor((row) => row.sourceName ?? "Removed", {
        id: "calendar",
        header: "Calendar",
        size: 260,
        cell: ({ row }) => (
          <span
            className={
              row.original.sourceName
                ? "truncate"
                : "truncate text-muted-foreground"
            }
          >
            {row.original.sourceName ?? "Removed"}
          </span>
        ),
      }),
    );
    add(
      helper.accessor((row) => TRIGGER_LABEL[row.trigger], {
        id: "trigger",
        header: "Why it ran",
        size: 120,
        meta: attachCubbyColumnMeta<Receipt>({ valueKind: "enum" }),
        cell: ({ row, getValue }) => (
          <OwnedValue scope={scope} owners={row.original.ledgerPartyId}>
            {getValue()}
          </OwnedValue>
        ),
      }),
    );
    add(
      helper.accessor("eventsUpserted", {
        id: "upserted",
        header: "Events added or changed",
        size: 110,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<Receipt>({
          numeric: true,
          shortHeader: "Changed",
        }),
        cell: ({ getValue }) => formatCount(getValue()),
      }),
    );
    add(
      helper.accessor("eventsDeleted", {
        id: "deleted",
        header: "Events removed",
        size: 110,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<Receipt>({
          numeric: true,
          shortHeader: "Removed",
        }),
        cell: ({ getValue }) => formatCount(getValue()),
      }),
    );
    add(
      helper.accessor("durationMs", {
        id: "duration",
        header: "Took",
        size: 90,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<Receipt>({ numeric: true }),
        cell: ({ getValue }) => formatDuration(getValue()),
      }),
    );
    add(
      helper.display({
        id: "status",
        header: "Result",
        size: 110,
        cell: ({ row }) => <ReceiptStatus row={row.original} />,
      }),
    );
  });

const ownerOf = (row: Receipt) => row.ledgerPartyId;
// Receipts expose no id, and two calendars can finish in the same instant.
const rowId = (row: Receipt, index: number) =>
  [
    row.createdAt,
    row.ledgerPartyId ?? "shared",
    row.sourceName ?? "removed",
    row.trigger,
    String(index),
  ].join(":");

const SCHEDULE = scheduleLabel(scheduledJobDescriptor("calendar-sync"));

export function GoogleCalendarSyncPanel({
  timeline,
  days,
}: {
  timeline: Timeline;
  /** Draws the daily chart; omit where only the receipts fit. */
  days?: Data["sourceDaysByMember"];
}) {
  const scope = useMemberScope();
  const columns = useMemo(() => calendarColumns(scope), [scope]);
  return (
    <Section
      headingAs="h2"
      title="Google Calendar syncs"
      caption={`${SCHEDULE}, and whenever someone syncs from Calendar.`}
    >
      <Stack gap="md">
        <SourceDaysChart
          entries={days}
          source="google-calendar"
          noun={{ one: "calendar sync", many: "calendar syncs" }}
          scope={scope}
        />
        <HouseholdFacts
          facts={[
            {
              label: "Connected accounts",
              value: formatCount(timeline.connectedAccounts),
              className: "font-mono tabular-nums",
            },
            {
              label: "Enabled calendars",
              value: formatCount(timeline.enabledCalendars),
              className: "font-mono tabular-nums",
            },
            {
              label: "Not syncing",
              value: formatCount(timeline.failingCalendars),
              className: "font-mono tabular-nums",
              tone: timeline.failingCalendars ? "warning" : undefined,
            },
            {
              label: "Need reconnecting",
              value: formatCount(timeline.authRequiredCalendars),
              className: "font-mono tabular-nums",
              tone: timeline.authRequiredCalendars ? "destructive" : undefined,
            },
            {
              label: "Last finished",
              value: <LastSuccess at={timeline.lastSuccessAt} />,
            },
          ]}
        />
        <PagedTable
          rows={timeline.recentReceipts}
          columns={columns}
          scope={scope}
          ownersOf={ownerOf}
          getRowId={rowId}
          initialSorting={[{ id: "completed", desc: true }]}
          ariaLabel="Recent Google Calendar syncs"
          emptyState="No Google Calendar sync has finished yet."
          withoutImages="Rows are sync receipts, not records."
        />
      </Stack>
    </Section>
  );
}
