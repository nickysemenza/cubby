import type { SourcesOverview } from "@cubby/schemas/observability";
import { PARCEL_STORED_DELIVERY_CAP } from "@cubby/schemas/parcel";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Timeline = NonNullable<SourcesOverview["data"]>["parcelTimeline"];
type Receipt = Timeline["recentReceipts"][number];

const MONO = "font-mono tabular-nums whitespace-nowrap";
const NUM = `${MONO} text-right`;

const MODE_LABEL = {
  hourly: "Hourly",
  burst: "Burst",
  manual: "Manual",
} as const satisfies Record<Receipt["mode"], string>;

const COUNTS = [
  ["deliveriesSeen", "Seen"],
  ["registeredCount", "Registered"],
  ["updatedShipments", "Updated"],
  ["standaloneShipments", "Standalone"],
  ["upstream429Count", "429s"],
  ["localDeferralCount", "Deferred"],
] as const satisfies readonly (readonly [keyof Receipt, string])[];

function RetryState({ at }: { at: string | null }) {
  const now = useDisplayNow();
  if (!at) return <span className="text-muted-foreground">None pending</span>;
  const until =
    now === undefined
      ? formatInstant(at, "clock")
      : formatCompactRelative(at, now);
  return (
    <span title={formatInstant(at, "dateShortTime")}>
      <StateBadge
        option={{ label: "Retry", stage: "waiting" }}
        phase="active"
        reason={until}
      />
    </span>
  );
}

function ReceiptStatus({ row }: { row: Receipt }) {
  if (row.error)
    return (
      <StatusText tone="destructive" title={row.error}>
        Error
      </StatusText>
    );
  if (row.capWarning) return <StatusText tone="warning">Cap</StatusText>;
  if (row.warning)
    return (
      <StatusText tone="warning" title={row.warning}>
        Unplaced
      </StatusText>
    );
  return <StatusText tone="positive">OK</StatusText>;
}

/**
 * Parcel's detail for the `parcel:<member>` gates above: connected accounts,
 * quota use, the 200-delivery cap and each sync's receipt. 429s are Parcel
 * refusing a call; deferrals are Cubby holding one back for its own quota.
 */
export function ParcelSyncPanel({ timeline }: { timeline: Timeline }) {
  const quota = timeline.activeQuota;
  return (
    <Section
      headingAs="h2"
      title="Parcel sync"
      count={timeline.recentReceipts.length}
      caption="Parcel's detail for the gates above. 429s are Parcel refusing a call; deferrals are Cubby pacing itself under Parcel's 18 reads an hour and 15 adds a day."
    >
      <Stack gap="md">
        <Facts
          layout="inline"
          facts={[
            {
              label: "Connected accounts",
              value: formatCount(timeline.connectedMembers),
              className: "font-mono tabular-nums",
            },
            ...(timeline.unavailableAccounts
              ? [
                  {
                    label: "Unreadable accounts",
                    value: formatCount(timeline.unavailableAccounts),
                    className: "font-mono tabular-nums",
                    tone: "warning" as const,
                  },
                ]
              : []),
            {
              label: "Upstream 429s",
              value: formatCount(timeline.totalUpstream429s),
              className: "font-mono tabular-nums",
              tone: timeline.totalUpstream429s ? "warning" : undefined,
            },
            {
              label: "Local deferrals",
              value: formatCount(timeline.totalLocalDeferrals),
              className: "font-mono tabular-nums",
            },
            {
              label: "Cap warnings",
              value: formatCount(timeline.capWarningAccounts.length),
              className: "font-mono tabular-nums",
              tone: timeline.capWarningAccounts.length ? "warning" : undefined,
            },
            {
              label: "Quota",
              value: `${formatCount(quota.readUsed)}/${formatCount(quota.readLimit)} reads · ${formatCount(quota.addUsed)}/${formatCount(quota.addLimit)} adds`,
              className: "font-mono tabular-nums",
            },
            {
              label: "Active retry",
              value: <RetryState at={timeline.activeRetryAt} />,
            },
          ]}
        />
        {timeline.capWarningAccounts.map((account) => (
          <StatusText
            key={account.ledgerPartyId}
            as="p"
            tone={account.capReachedAt ? "destructive" : "warning"}
          >
            <EntityRefLink entity="ledgerParty" id={account.ledgerPartyId} />
            {account.capReachedAt
              ? `'s Parcel store is full; automatic adds are paused. `
              : `'s Parcel holds ${formatCount(account.recentDeliveryCount ?? 0)} of ${PARCEL_STORED_DELIVERY_CAP} deliveries. `}
            Clear completed deliveries in Parcel (web.parcelapp.net).
          </StatusText>
        ))}
        <StaticTable
          rows={timeline.recentReceipts}
          // Receipts expose no id; one member completes one sync per instant.
          rowKey={(row) =>
            [row.ledgerPartyId, row.runId, row.mode, row.completedAt].join(":")
          }
          aria-label="Recent Parcel syncs"
          className="min-w-3xl"
          emptyMessage="No Parcel sync has finished yet."
          columns={[
            {
              id: "completed",
              header: "Completed",
              rowHeader: true,
              cellClassName: MONO,
              cell: (row) => (
                <span title={formatInstant(row.completedAt, "timestampExact")}>
                  {formatInstant(row.completedAt, "monthDayTime")}
                </span>
              ),
            },
            {
              id: "member",
              header: "Member",
              cell: (row) => (
                <EntityRefLink entity="ledgerParty" id={row.ledgerPartyId} />
              ),
            },
            {
              id: "run",
              header: "Run",
              cell: (row) =>
                row.runId ? (
                  <EntityRefLink entity="run" id={row.runId} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                ),
            },
            {
              id: "mode",
              header: "Mode",
              cellClassName: "text-muted-foreground",
              cell: (row) => MODE_LABEL[row.mode],
            },
            ...COUNTS.map(([key, header]) => ({
              id: key,
              header,
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (row: Receipt) => formatCount(row[key]),
            })),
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
