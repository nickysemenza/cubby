import type { SourcesOverview } from "@cubby/schemas/observability";
import { PARCEL_STORED_DELIVERY_CAP } from "@cubby/schemas/parcel";
import { useMemo } from "react";

import { type MemberScope } from "~/domains/ledger-party/ui/member-scope";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { HouseholdFacts, inScope, OwnedValue, PagedTable } from "./paged-table";
import { SourceDaysChart } from "./source-days-chart";

type Data = NonNullable<SourcesOverview["data"]>;
type Timeline = Data["parcelTimeline"];
type Receipt = Timeline["recentReceipts"][number];

const MODE_LABEL = {
  hourly: "Scheduled",
  burst: "Delivery due",
  manual: "By hand",
} as const satisfies Record<Receipt["mode"], string>;

/** Painted label, then the full meaning the header keeps as its name and tooltip. */
const COUNTS = [
  ["deliveriesSeen", "Deliveries", "Deliveries read from Parcel"],
  ["registeredCount", "Added", "Packages Cubby added to Parcel"],
  ["updatedShipments", "Updated", "Shipments updated"],
  ["standaloneShipments", "Unmatched", "Shipments without a Purchase"],
  ["upstream429Count", "Refused", "Calls Parcel refused as too many requests"],
  ["localDeferralCount", "Held back", "Calls Cubby held back to pace itself"],
] as const satisfies readonly (readonly [keyof Receipt, string, string])[];

export function SyncRetryState({ at }: { at: string | null }) {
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
  const detail = row.error
    ? { title: "Sync error", message: row.error, tone: "text-destructive" }
    : row.capWarning
      ? {
          title: "Parcel limit",
          message: "Parcel is nearly full.",
          tone: "text-warning-ink",
        }
      : row.warning
        ? {
            title: "Sync warning",
            message: row.warning,
            tone: "text-warning-ink",
          }
        : null;
  const badge = row.error ? (
    <StateBadge option={{ label: "Error", stage: "stuck" }} phase="needs" />
  ) : row.capWarning ? (
    <StateBadge
      option={{ label: "Nearly full", stage: "needs_you" }}
      phase="needs"
    />
  ) : row.warning ? (
    <StateBadge option={{ label: "Check", stage: "waiting" }} phase="active" />
  ) : (
    <StateBadge option={{ label: "OK", stage: "done" }} phase="finished" />
  );
  if (!detail) return badge;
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
              className={detail.tone}
              aria-label={`View ${detail.title.toLowerCase()}`}
            />
          }
        >
          Details
        </PopoverTrigger>
        <PopoverContent className="w-80 text-xs">
          <p className={`font-medium ${detail.tone}`}>{detail.title}</p>
          <p className="break-words whitespace-pre-wrap text-foreground">
            {detail.message}
          </p>
        </PopoverContent>
      </Popover>
    </span>
  );
}

const helper = createCubbyColumnHelper<Receipt>();

const parcelColumns = (scope: MemberScope) =>
  createCubbyColumnCollection<Receipt>((add) => {
    add(
      helper.accessor("completedAt", {
        id: "completed",
        header: "Finished",
        size: 140,
        meta: attachCubbyColumnMeta<Receipt>({
          entityColumnRole: "identity",
          valueKind: "date",
          mono: true,
        }),
        cell: ({ row }) => (
          <span
            title={formatInstant(row.original.completedAt, "timestampExact")}
          >
            {formatInstant(row.original.completedAt, "monthDayTime")}
          </span>
        ),
      }),
    );
    add(
      helper.accessor((row) => MODE_LABEL[row.mode], {
        id: "mode",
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
    for (const [key, shortHeader, header] of COUNTS)
      add(
        helper.accessor(key, {
          id: key,
          header,
          size: 100,
          sortDescFirst: true,
          meta: attachCubbyColumnMeta<Receipt>({ numeric: true, shortHeader }),
          cell: ({ getValue }) => formatCount(getValue()),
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
    add(
      helper.display({
        id: "run",
        header: "Run",
        size: 160,
        cell: ({ row }) =>
          row.original.runId ? (
            <EntityRefLink entity="run" id={row.original.runId} />
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      }),
    );
  });

const ownerOf = (row: Receipt) => row.ledgerPartyId;
// Receipts expose no id; one member completes one sync per instant.
const rowId = (row: Receipt) =>
  [row.ledgerPartyId, row.runId, row.mode, row.completedAt].join(":");

export function ParcelSyncPanel({
  timeline,
  scope,
  days,
}: {
  timeline: Timeline;
  scope: MemberScope;
  /** Draws the daily chart; omit where only the receipts fit. */
  days?: Data["sourceDaysByMember"];
}) {
  const quota = timeline.activeQuota;
  const columns = useMemo(() => parcelColumns(scope), [scope]);
  return (
    <Section headingAs="h2" title="Parcel syncs">
      <Stack gap="md">
        <SourceDaysChart
          entries={days}
          source="parcel"
          noun={{ one: "sync", many: "syncs" }}
          scope={scope}
        />
        <HouseholdFacts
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
              label: "Refused by Parcel",
              title: "Calls Parcel refused as too many requests",
              value: formatCount(timeline.totalUpstream429s),
              className: "font-mono tabular-nums",
              tone: timeline.totalUpstream429s ? "warning" : undefined,
            },
            {
              label: "Held back by Cubby",
              title: "Calls Cubby held back to pace itself",
              value: formatCount(timeline.totalLocalDeferrals),
              className: "font-mono tabular-nums",
            },
            {
              label: "Parcel allowance used",
              value: `${formatCount(quota.readUsed)}/${formatCount(quota.readLimit)} reads · ${formatCount(quota.addUsed)}/${formatCount(quota.addLimit)} adds`,
              className: "font-mono tabular-nums",
            },
            {
              label: "Next retry",
              value: <SyncRetryState at={timeline.activeRetryAt} />,
            },
          ]}
        />
        {timeline.capWarningAccounts
          .filter((account) => inScope(scope, account.ledgerPartyId))
          .map((account) => (
            <StatusText
              key={account.ledgerPartyId}
              as="p"
              tone={account.capReachedAt ? "destructive" : "warning"}
            >
              <EntityRefLink entity="ledgerParty" id={account.ledgerPartyId} />
              {account.capReachedAt
                ? `'s Parcel store is full; automatic adds are paused. `
                : `'s Parcel holds ${formatCount(account.recentDeliveryCount ?? 0)} of ${PARCEL_STORED_DELIVERY_CAP} deliveries. `}
              Clear completed deliveries in Parcel (
              <ExternalLinkText href="https://web.parcelapp.net">
                web.parcelapp.net
              </ExternalLinkText>
              ).
            </StatusText>
          ))}
        <PagedTable
          rows={timeline.recentReceipts}
          columns={columns}
          scope={scope}
          ownersOf={ownerOf}
          getRowId={rowId}
          initialSorting={[{ id: "completed", desc: true }]}
          ariaLabel="Recent Parcel syncs"
          emptyState="No Parcel sync has finished yet."
          withoutImages="Rows are sync receipts, not records."
        />
      </Stack>
    </Section>
  );
}
