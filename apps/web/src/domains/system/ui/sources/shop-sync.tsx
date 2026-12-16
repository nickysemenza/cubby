import type { SourcesOverview } from "@cubby/schemas/observability";

import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Timeline = NonNullable<SourcesOverview["data"]>["shopTimeline"];
type SyncWindow = Timeline["recentWindows"][number];

const MONO = "font-mono tabular-nums whitespace-nowrap";
const NUM = `${MONO} text-right`;

const COUNTS = [
  ["nativeOrders", "Native"],
  ["emailOrders", "Email"],
  ["standaloneShipments", "Shipments"],
  ["linkedPurchases", "Linked"],
  ["pagesFetched", "Pages"],
  ["upstream429Count", "429s"],
  ["localDeferralCount", "Deferred"],
] as const satisfies readonly (readonly [keyof SyncWindow, string])[];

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

/** Shop sync windows, with upstream 429s split from Cubby's own deferrals. */
export function ShopSyncTimeline({ timeline }: { timeline: Timeline }) {
  return (
    <Section
      headingAs="h2"
      title="Shop sync"
      count={timeline.recentWindows.length}
      caption="Shop's detail for the gate above. 429s are Shop refusing a page; deferrals are Cubby pacing itself before Shop has to."
    >
      <Stack gap="md">
        <Facts
          layout="inline"
          facts={[
            {
              label: "Connected members",
              value: formatCount(timeline.connectedMembers),
              className: "font-mono tabular-nums",
            },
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
              label: "Active retry",
              value: <RetryState at={timeline.activeRetryAt} />,
            },
          ]}
        />
        <StaticTable
          rows={timeline.recentWindows}
          // Receipts expose no id; a Member's window completes once per Run.
          rowKey={(row) =>
            [
              row.ledgerPartyId,
              row.runId,
              row.windowFrom,
              row.windowTo,
              row.completedAt,
            ].join(":")
          }
          aria-label="Recent Shop sync windows"
          className="min-w-3xl"
          emptyMessage="No Shop sync window has finished yet."
          columns={[
            {
              id: "window",
              header: "Window",
              rowHeader: true,
              cellClassName: MONO,
              cell: (row) =>
                `${formatInstant(row.windowFrom, "dateShort")} – ${formatInstant(row.windowTo, "dateShort")}`,
            },
            {
              id: "mode",
              header: "Mode",
              cellClassName: "text-muted-foreground",
              cell: (row) =>
                row.mode === "backfill" ? "Backfill" : "Incremental",
            },
            {
              id: "completed",
              header: "Completed",
              cellClassName: MONO,
              cell: (row) => (
                <span title={formatInstant(row.completedAt, "timestampExact")}>
                  {formatInstant(row.completedAt, "monthDayTime")}
                </span>
              ),
            },
            ...COUNTS.map(([key, header]) => ({
              id: key,
              header,
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (row: SyncWindow) => formatCount(row[key]),
            })),
          ]}
        />
      </Stack>
    </Section>
  );
}
