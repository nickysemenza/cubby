import type { SourcesOverview } from "@cubby/schemas/observability";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount, formatDecimal } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Timeline = NonNullable<SourcesOverview["data"]>["googleCalendarTimeline"];
type Receipt = Timeline["recentReceipts"][number];

const MONO = "font-mono tabular-nums whitespace-nowrap";
const NUM = `${MONO} text-right`;

const TRIGGER_LABEL = {
  scheduled: "Scheduled",
  manual: "Manual",
  stale: "Stale",
} as const satisfies Record<Receipt["trigger"], string>;

function formatDuration(ms: number) {
  return ms < 1_000
    ? `${formatCount(ms)}ms`
    : `${formatDecimal(ms / 1_000, 1)}s`;
}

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

/**
 * Google Calendar sync receipts: connected accounts, enabled calendars,
 * per-calendar errors, and recent incremental/full sync attempts.
 */
export function GoogleCalendarSyncPanel({ timeline }: { timeline: Timeline }) {
  return (
    <Section
      headingAs="h2"
      title="Google Calendar sync"
      count={timeline.recentReceipts.length}
      caption="Read-only Google Calendar sync runs every two daytime hours and on demand from Calendar. Error text is allowlisted."
    >
      <Stack gap="md">
        <Facts
          layout="inline"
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
              label: "Failing",
              value: formatCount(timeline.failingCalendars),
              className: "font-mono tabular-nums",
              tone: timeline.failingCalendars ? "warning" : undefined,
            },
            {
              label: "Auth required",
              value: formatCount(timeline.authRequiredCalendars),
              className: "font-mono tabular-nums",
              tone: timeline.authRequiredCalendars ? "destructive" : undefined,
            },
            {
              label: "Last sync",
              value: <LastSuccess at={timeline.lastSuccessAt} />,
            },
          ]}
        />
        <StaticTable
          rows={timeline.recentReceipts}
          // Receipts expose no id; combine timestamp, source, trigger, and row index.
          rowKey={(row, index) =>
            [
              row.createdAt,
              row.ledgerPartyId ?? "shared",
              row.sourceName ?? "removed",
              row.trigger,
              String(index),
            ].join(":")
          }
          aria-label="Recent Google Calendar syncs"
          className="min-w-3xl"
          emptyMessage="No Google Calendar sync has finished yet."
          columns={[
            {
              id: "created",
              header: "Completed",
              rowHeader: true,
              cellClassName: MONO,
              cell: (row) => (
                <span title={formatInstant(row.createdAt, "timestampExact")}>
                  {formatInstant(row.createdAt, "monthDayTime")}
                </span>
              ),
            },
            {
              id: "calendar",
              header: "Calendar",
              cell: (row) =>
                row.sourceName ?? (
                  <span className="text-muted-foreground">Removed</span>
                ),
            },
            {
              id: "member",
              header: "Member",
              cell: (row) =>
                row.ledgerPartyId ? (
                  <EntityRefLink entity="ledgerParty" id={row.ledgerPartyId} />
                ) : (
                  <span className="text-muted-foreground">Shared</span>
                ),
            },
            {
              id: "trigger",
              header: "Trigger",
              cell: (row) => TRIGGER_LABEL[row.trigger],
            },
            {
              id: "upserted",
              header: "Upserted",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (row) => formatCount(row.eventsUpserted),
            },
            {
              id: "deleted",
              header: "Deleted",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (row) => formatCount(row.eventsDeleted),
            },
            {
              id: "duration",
              header: "Duration",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (row) => formatDuration(row.durationMs),
            },
            {
              id: "status",
              header: "Status",
              cell: (row) => <ReceiptStatus row={row} />,
            },
          ]}
        />
      </Stack>
    </Section>
  );
}
