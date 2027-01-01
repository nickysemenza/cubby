import type { SourcesOverview } from "@cubby/schemas/observability";

import { type MemberScope } from "~/domains/ledger-party/ui/member-scope";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";

import { OwnedValue } from "./paged-table";
import { SyncRetryState } from "./parcel-sync";
import { createSyncReceiptsSection } from "./sync-receipts-section";

type Data = NonNullable<SourcesOverview["data"]>;
type Timeline = Data["shopTimeline"];
type SyncWindow = Timeline["recentWindows"][number];

/** Painted label, then the full meaning the header keeps as its name and tooltip. */
const COUNTS = [
  ["nativeOrders", "From Shop", "Orders Shop listed itself"],
  ["emailOrders", "From email", "Orders Shop read from email"],
  ["standaloneShipments", "Shipments", "Shipments without an order"],
  ["linkedPurchases", "Purchases", "Purchases linked to an order"],
  ["pagesFetched", "Pages", "Pages read from Shop"],
  ["upstream429Count", "Refused", "Pages Shop refused as too many requests"],
  ["localDeferralCount", "Held back", "Pages Cubby held back to pace itself"],
] as const satisfies readonly (readonly [keyof SyncWindow, string, string])[];

const helper = createCubbyColumnHelper<SyncWindow>();

const shopColumns = (scope: MemberScope) =>
  createCubbyColumnCollection<SyncWindow>((add) => {
    add(
      helper.accessor("completedAt", {
        id: "completed",
        header: "Finished",
        size: 140,
        meta: attachCubbyColumnMeta<SyncWindow>({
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
      helper.accessor("windowFrom", {
        id: "window",
        header: "Order dates this sync covered",
        size: 200,
        meta: attachCubbyColumnMeta<SyncWindow>({
          shortHeader: "Orders dated",
          valueKind: "date",
          mono: true,
        }),
        cell: ({ row }) =>
          `${formatInstant(row.original.windowFrom, "dateShort")} – ${formatInstant(row.original.windowTo, "dateShort")}`,
      }),
    );
    add(
      helper.accessor(
        (row) => (row.mode === "backfill" ? "Older orders" : "New orders"),
        {
          id: "mode",
          header: "Looking for",
          size: 120,
          meta: attachCubbyColumnMeta<SyncWindow>({ valueKind: "enum" }),
          cell: ({ row, getValue }) => (
            <OwnedValue scope={scope} owners={row.original.ledgerPartyId}>
              {getValue()}
            </OwnedValue>
          ),
        },
      ),
    );
    for (const [key, shortHeader, header] of COUNTS)
      add(
        helper.accessor(key, {
          id: key,
          header,
          size: 100,
          sortDescFirst: true,
          meta: attachCubbyColumnMeta<SyncWindow>({
            numeric: true,
            shortHeader,
          }),
          cell: ({ getValue }) => formatCount(getValue()),
        }),
      );
  });

// Receipts expose no id; a Member's window completes once per Run.
const rowId = (row: SyncWindow) =>
  [
    row.ledgerPartyId,
    row.runId,
    row.windowFrom,
    row.windowTo,
    row.completedAt,
  ].join(":");

/** Shop syncs, with refusals by Shop split from Cubby's own pacing. */
export const ShopSyncTimeline = createSyncReceiptsSection<Timeline, SyncWindow>(
  {
    title: "Shop syncs",
    chart: {
      source: "shop",
      noun: { one: "sync", many: "syncs" },
    },
    counts: (timeline) => [
      ["Connected members", timeline.connectedMembers],
      [
        "Refused by Shop",
        timeline.totalUpstream429s,
        {
          title: "Pages Shop refused as too many requests",
          tone: "warning",
        },
      ],
      [
        "Held back by Cubby",
        timeline.totalLocalDeferrals,
        {
          title: "Pages Cubby held back to pace itself",
        },
      ],
    ],
    timestamp: (timeline) => ({
      label: "Next retry",
      value: <SyncRetryState at={timeline.activeRetryAt} />,
    }),
    rows: (timeline) => timeline.recentWindows,
    columns: shopColumns,
    getRowId: rowId,
    ariaLabel: "Recent Shop sync windows",
    emptyState: "No Shop sync has finished yet.",
  },
);
