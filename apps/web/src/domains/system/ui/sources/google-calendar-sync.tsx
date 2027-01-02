import type { SourcesOverview } from "@cubby/schemas/observability";

import { type MemberScope } from "~/domains/ledger-party/ui/member-scope";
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
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import { OwnedValue } from "./paged-table";
import { createSyncReceiptsSection } from "./sync-receipts-section";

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
  const badge =
    row.status === "auth_required" ? (
      <StateBadge
        option={{ label: "Reconnect", stage: "needs_you" }}
        phase="needs"
      />
    ) : row.status === "error" ? (
      <StateBadge option={{ label: "Error", stage: "stuck" }} phase="needs" />
    ) : (
      <StateBadge option={{ label: "OK", stage: "done" }} phase="finished" />
    );
  if (!row.errorMessage) return badge;
  const tone = row.status === "error" ? "text-destructive" : "text-warning-ink";
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {badge}
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={tone}
              aria-label="View sync error details"
            />
          }
        >
          Details
        </PopoverTrigger>
        <PopoverContent className="w-80 text-xs">
          <p className={`font-medium ${tone}`}>Sync detail</p>
          <p className="break-words whitespace-pre-wrap text-foreground">
            {row.errorMessage}
          </p>
        </PopoverContent>
      </Popover>
    </span>
  );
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

export const GoogleCalendarSyncPanel = createSyncReceiptsSection<
  Timeline,
  Receipt
>({
  title: "Google Calendar syncs",
  caption: `${SCHEDULE}, and whenever someone syncs from Calendar.`,
  chart: {
    source: "google-calendar",
    noun: { one: "calendar sync", many: "calendar syncs" },
  },
  counts: (timeline) => [
    ["Connected accounts", timeline.connectedAccounts],
    ["Enabled calendars", timeline.enabledCalendars],
    [
      "Not syncing",
      timeline.failingCalendars,
      {
        tone: "warning",
      },
    ],
    [
      "Need reconnecting",
      timeline.authRequiredCalendars,
      {
        tone: "destructive",
      },
    ],
  ],
  timestamp: (timeline) => ({
    label: "Last finished",
    value: <LastSuccess at={timeline.lastSuccessAt} />,
  }),
  rows: (timeline) => timeline.recentReceipts,
  columns: calendarColumns,
  getRowId: rowId,
  ariaLabel: "Recent Google Calendar syncs",
  emptyState: "No Google Calendar sync has finished yet.",
});
