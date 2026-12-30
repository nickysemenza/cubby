import type {
  MailCoverageRow,
  MailCoverageView,
  OrderCoverageLead,
} from "@cubby/schemas/mail-coverage";
import {
  MAIL_COVERAGE_WEEKLY_WEEKS,
  mailCoverageLabel,
  mailCoverageState,
  mailCoverageStatePresentation,
} from "@cubby/schemas/mail-coverage";
import { useMemo, type ReactNode } from "react";

import type { MemberTarget } from "~/domains/ledger-party/ui/member-scope";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { firstNameOf } from "~/entity/components/member-full-name";
import { createImageColumn } from "~/entity/table/column-helpers";
import RTable from "~/entity/table/table";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { InlineSparkCell } from "~/ui/data-ink/inline-spark-cell";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { StatusText } from "~/ui/primitives/status-text";

import {
  ColumnHeader,
  CoverageCountLink,
  OwnerCell,
  SearchStatusCell,
  StateCell,
} from "./cells";
import {
  formatChargeCurrency,
  type ChargeGapRow,
  type MailCoverageMailbox,
  type MailCoverageSenderRow,
} from "./types";

const stateRank = new Map(
  mailCoverageState.options.map((state, index) => [state, index]),
);

type InspectorConfig = {
  title: string;
  content: ReactNode;
  onClose: () => void;
};

const chargeHelper = createCubbyColumnHelper<ChargeGapRow>();

export function ChargesTable({
  rows,
  isBoth,
  members,
  mailboxById,
  currentRowId,
  onSelectRow,
  inspector,
  emptyTitle,
  emptyDescription,
}: {
  rows: readonly ChargeGapRow[];
  isBoth: boolean;
  members: readonly MemberTarget[];
  mailboxById: ReadonlyMap<string, MailCoverageMailbox>;
  currentRowId?: string;
  onSelectRow: (row: ChargeGapRow) => void;
  inspector: InspectorConfig;
  emptyTitle: string;
  emptyDescription: string;
}) {
  const search = useMemo(
    () => ({
      text: (row: ChargeGapRow) =>
        row.kind === "vendor"
          ? [
              row.row.vendorName,
              row.row.vendorAccountName,
              ...row.row.searchTerms,
            ].join(" ")
          : [
              row.merchant.merchant,
              ...row.merchant.candidates.map((candidate) => candidate.name),
            ].join(" "),
      placeholder: "Search Vendors or merchants…",
    }),
    [],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ChargeGapRow>((add) => {
        add(
          createImageColumn(chargeHelper, {
            imageRef: (row) =>
              row.kind === "vendor"
                ? { entityKind: "vendor", entityId: row.row.vendorId }
                : null,
          }),
        );
        add(
          chargeHelper.accessor("label", {
            id: "vendor",
            header: "Vendor",
            size: 240,
            meta: attachCubbyColumnMeta<ChargeGapRow>({}),
            cell: ({ row: { original: row } }) =>
              row.kind === "vendor" ? (
                <EntityRefLink
                  entity="vendor"
                  id={row.row.vendorId}
                  name={row.row.vendorName}
                />
              ) : (
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium">
                    {row.merchant.merchant}
                  </span>
                  <Badge variant="outline" size="sm">
                    No Vendor
                  </Badge>
                </span>
              ),
          }),
        );
        if (isBoth) {
          add(
            chargeHelper.accessor(
              (row) =>
                members.find((m) => m.shortcode === row.memberId)?.name ??
                "Household",
              {
                id: "whose",
                header: "Whose",
                size: 120,
                meta: attachCubbyColumnMeta<ChargeGapRow>({}),
                cell: ({ row: { original: row } }) => (
                  <OwnerCell memberId={row.memberId} members={members} />
                ),
              },
            ),
          );
        }
        add(
          chargeHelper.accessor("chargeAmount", {
            id: "charges",
            header: () => (
              <ColumnHeader
                label="Charges, no order"
                hint="Card charges with no linked Purchase"
              />
            ),
            size: 170,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<ChargeGapRow>({
              numeric: true,
              menuLabel: "Charges, no order",
            }),
            cell: ({ row: { original: row } }) => (
              <StatusText
                tone="warning"
                className="font-mono whitespace-nowrap tabular-nums"
              >
                {formatChargeCurrency(row.chargeAmount)} ·{" "}
                {formatCount(row.chargeCount)}
              </StatusText>
            ),
          }),
        );
        add(
          chargeHelper.accessor("unlinkedOrderEmails", {
            id: "orderMail",
            header: () => (
              <ColumnHeader
                label="Order emails, unlinked"
                hint="Order emails not yet linked to a Purchase"
              />
            ),
            size: 165,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<ChargeGapRow>({
              numeric: true,
              menuLabel: "Order emails, unlinked",
            }),
            cell: ({ row: { original: row } }) =>
              row.kind === "vendor" && row.row.unlinkedOrderEmails > 0 ? (
                <CoverageCountLink row={row.row} stage="retained">
                  <StatusText tone="warning">
                    {formatCount(row.row.unlinkedOrderEmails)}
                  </StatusText>
                </CoverageCountLink>
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        add(
          chargeHelper.accessor(
            (row) =>
              row.kind === "vendor"
                ? (row.row.lastSearchedAt ?? "")
                : row.merchant.state,
            {
              id: "searches",
              header: () => (
                <ColumnHeader
                  label="Gmail searches"
                  hint="History searches completed, active runs, or merchant match status"
                />
              ),
              size: 210,
              meta: attachCubbyColumnMeta<ChargeGapRow>({
                menuLabel: "Gmail searches",
              }),
              cell: ({ row: { original: row } }) =>
                row.kind === "vendor" ? (
                  <SearchStatusCell
                    row={row.row}
                    mailbox={mailboxById.get(row.mailboxId)}
                  />
                ) : (
                  <span className="inline-flex items-center gap-1.5">
                    <Badge variant="outline" size="sm">
                      {mailCoverageLabel(row.merchant.state)}
                    </Badge>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectRow(row);
                      }}
                    >
                      Resolve
                    </Button>
                  </span>
                ),
            },
          ),
        );
      }),
    [isBoth, mailboxById, members, onSelectRow],
  );

  const table = useLocalTable({
    rows,
    columns,
    getRowId: (row) => row.id,
    search,
    rowContentVersion: rows,
  });

  return (
    <RTable
      table={table}
      ariaLabel="Charges without an order"
      embedded
      currentRowId={currentRowId}
      onRowClick={(row) => onSelectRow(row.original)}
      inspector={inspector}
      emptyState={
        <EmptyState size="inline" description={emptyDescription}>
          {emptyTitle}
        </EmptyState>
      }
    />
  );
}

const vendorHelper = createCubbyColumnHelper<MailCoverageRow>();

export function VendorCoverageTable({
  view,
  rows,
  isBoth,
  members,
  mailboxById,
  currentRowId,
  onSelectRow,
  inspector,
  emptyTitle,
  emptyDescription,
}: {
  view: Extract<MailCoverageView, "order_mail" | "cant_search" | "all">;
  rows: readonly MailCoverageRow[];
  isBoth: boolean;
  members: readonly MemberTarget[];
  mailboxById: ReadonlyMap<string, MailCoverageMailbox>;
  currentRowId?: string;
  onSelectRow: (row: MailCoverageRow) => void;
  inspector: InspectorConfig;
  emptyTitle: string;
  emptyDescription: string;
}) {
  const search = useMemo(
    () => ({
      text: (row: MailCoverageRow) =>
        [
          row.vendorName,
          row.vendorAccountName,
          mailboxById.get(row.mailboxId)?.label ?? "",
          mailCoverageStatePresentation[row.state].label,
          ...row.searchTerms,
        ].join(" "),
      placeholder: "Search Vendors, senders or domains…",
    }),
    [mailboxById],
  );

  const showSparkline = view === "all" || view === "order_mail";

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<MailCoverageRow>((add) => {
        add(
          createImageColumn(vendorHelper, {
            imageRef: (row) => ({
              entityKind: "vendor",
              entityId: row.vendorId,
            }),
          }),
        );
        add(
          vendorHelper.accessor("vendorName", {
            id: "vendor",
            header: "Vendor",
            size: 220,
            meta: attachCubbyColumnMeta<MailCoverageRow>({}),
            cell: ({ row: { original: row } }) => (
              <EntityRefLink
                entity="vendor"
                id={row.vendorId}
                name={row.vendorName}
              />
            ),
          }),
        );
        if (isBoth) {
          add(
            vendorHelper.accessor(
              (row) =>
                members.find((m) => m.shortcode === row.memberId)?.name ??
                "Household",
              {
                id: "whose",
                header: "Whose",
                size: 120,
                meta: attachCubbyColumnMeta<MailCoverageRow>({}),
                cell: ({ row: { original: row } }) => (
                  <OwnerCell memberId={row.memberId} members={members} />
                ),
              },
            ),
          );
        }
        if (view === "cant_search") {
          add(
            vendorHelper.accessor((row) => stateRank.get(row.state) ?? 0, {
              id: "reason",
              header: () => (
                <ColumnHeader
                  label="Why it can't search"
                  hint="What is missing before Gmail can search for this Vendor"
                />
              ),
              size: 260,
              meta: attachCubbyColumnMeta<MailCoverageRow>({
                menuLabel: "Why it can't search",
              }),
              cell: ({ row }) => <StateCell row={row.original} />,
            }),
          );
        }
        add(
          vendorHelper.accessor((row) => row.unallocatedCharges.amount, {
            id: "charges",
            header: () => (
              <ColumnHeader
                label="Charges, no order"
                hint="Card charges at this Vendor with no linked Purchase"
              />
            ),
            size: 160,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({
              numeric: true,
              menuLabel: "Charges, no order",
            }),
            cell: ({ row: { original: row } }) =>
              row.unallocatedCharges.count ? (
                <StatusText
                  tone="warning"
                  className="font-mono whitespace-nowrap tabular-nums"
                >
                  {formatChargeCurrency(row.unallocatedCharges.amount)} ·{" "}
                  {formatCount(row.unallocatedCharges.count)}
                </StatusText>
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        add(
          vendorHelper.accessor("unlinkedOrderEmails", {
            id: "orderMail",
            header: () => (
              <ColumnHeader
                label="Order emails, unlinked"
                hint="Retained order emails not linked to a Purchase"
              />
            ),
            size: 165,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({
              numeric: true,
              menuLabel: "Order emails, unlinked",
            }),
            cell: ({ row: { original: row } }) =>
              row.unlinkedOrderEmails ? (
                <CoverageCountLink row={row} stage="retained">
                  <StatusText tone="warning">
                    {formatCount(row.unlinkedOrderEmails)}
                  </StatusText>
                </CoverageCountLink>
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        add(
          vendorHelper.accessor("linkedPurchases", {
            id: "orders",
            header: () => (
              <ColumnHeader
                label="Orders linked"
                hint="Distinct Purchases linked from mail"
              />
            ),
            size: 110,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({
              numeric: true,
              menuLabel: "Orders linked",
            }),
            cell: ({ row: { original: row } }) =>
              row.linkedPurchases ? (
                <span className="font-mono tabular-nums">
                  {formatCount(row.linkedPurchases)}
                </span>
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        if (showSparkline) {
          add(
            vendorHelper.accessor(
              (row) =>
                row.weeklyMail?.reduce((sum, count) => sum + count, 0) ?? 0,
              {
                id: "weeklyMail",
                header: () => (
                  <ColumnHeader
                    label={`Mail (${MAIL_COVERAGE_WEEKLY_WEEKS} wk)`}
                    hint={`Emails received per week over the last ${MAIL_COVERAGE_WEEKLY_WEEKS} weeks`}
                  />
                ),
                size: 150,
                sortDescFirst: true,
                meta: attachCubbyColumnMeta<MailCoverageRow>({
                  numeric: true,
                  menuLabel: `Mail (${MAIL_COVERAGE_WEEKLY_WEEKS} wk)`,
                }),
                cell: ({ row: { original: row } }) => {
                  if (!row.weeklyMail) {
                    return <StatusText tone="muted">—</StatusText>;
                  }
                  const total = row.weeklyMail.reduce(
                    (sum, count) => sum + count,
                    0,
                  );
                  return (
                    <InlineSparkCell
                      values={row.weeklyMail}
                      value={formatCount(total)}
                      label={`${row.vendorName}, ${MAIL_COVERAGE_WEEKLY_WEEKS} weeks of received mail, ${formatCount(total)} total`}
                      sparkWidth={64}
                      color="var(--brand-work-running)"
                    />
                  );
                },
              },
            ),
          );
        }
        add(
          vendorHelper.accessor((row) => row.lastSearchedAt ?? "", {
            id: "searches",
            header: () => (
              <ColumnHeader
                label="Gmail searches"
                hint="History searches completed, active runs, and last search time"
              />
            ),
            size: 200,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageRow>({
              menuLabel: "Gmail searches",
            }),
            cell: ({ row }) => (
              <SearchStatusCell
                row={row.original}
                mailbox={mailboxById.get(row.original.mailboxId)}
              />
            ),
          }),
        );
      }),
    [isBoth, mailboxById, members, showSparkline, view],
  );

  const table = useLocalTable({
    rows,
    columns,
    getRowId: (row) => row.key,
    search,
    rowContentVersion: rows,
  });

  return (
    <RTable
      table={table}
      ariaLabel="Mail coverage by Vendor"
      embedded
      currentRowId={currentRowId}
      onRowClick={(row) => onSelectRow(row.original)}
      inspector={inspector}
      emptyState={
        <EmptyState size="inline" description={emptyDescription}>
          {emptyTitle}
        </EmptyState>
      }
    />
  );
}

const shopLeadHelper = createCubbyColumnHelper<OrderCoverageLead>();

export function ShopOrdersTable({
  leads,
  allRows,
  isBoth,
  members,
  mailboxById,
  onSearchLead,
  inspector,
  emptyTitle,
  emptyDescription,
}: {
  leads: readonly OrderCoverageLead[];
  allRows: readonly MailCoverageRow[];
  isBoth: boolean;
  members: readonly MemberTarget[];
  mailboxById: ReadonlyMap<string, MailCoverageMailbox>;
  onSearchLead: (row: MailCoverageRow, lead: OrderCoverageLead) => void;
  inspector: InspectorConfig;
  emptyTitle: string;
  emptyDescription: string;
}) {
  const rowByVendorAndMember = useMemo(() => {
    const map = new Map<string, MailCoverageRow>();
    for (const row of allRows) {
      const key = `${row.vendorId}:${row.memberId}`;
      if (!map.has(key)) map.set(key, row);
    }
    return map;
  }, [allRows]);

  const search = useMemo(
    () => ({
      text: (lead: OrderCoverageLead) =>
        [
          lead.vendorName ?? "",
          lead.vendorDomain ?? "",
          lead.orderRef,
          lead.placedDate ?? "",
        ].join(" "),
      placeholder: "Search Shop orders or Vendors…",
    }),
    [],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<OrderCoverageLead>((add) => {
        add(
          createImageColumn(shopLeadHelper, {
            imageRef: (lead) =>
              lead.vendorId
                ? { entityKind: "vendor", entityId: lead.vendorId }
                : null,
          }),
        );
        add(
          shopLeadHelper.accessor(
            (lead) => lead.vendorName ?? lead.vendorDomain ?? "",
            {
              id: "vendor",
              header: "Vendor",
              size: 210,
              meta: attachCubbyColumnMeta<OrderCoverageLead>({}),
              cell: ({ row: { original: lead } }) =>
                lead.vendorId && lead.vendorName ? (
                  <EntityRefLink
                    entity="vendor"
                    id={lead.vendorId}
                    name={lead.vendorName}
                  />
                ) : (
                  <span className="truncate">
                    {lead.vendorName ?? lead.vendorDomain ?? "Unknown vendor"}
                  </span>
                ),
            },
          ),
        );
        if (isBoth) {
          add(
            shopLeadHelper.accessor(
              (lead) =>
                members.find((m) => m.shortcode === lead.memberId)?.name ??
                "Household",
              {
                id: "whose",
                header: "Whose",
                size: 120,
                meta: attachCubbyColumnMeta<OrderCoverageLead>({}),
                cell: ({ row: { original: lead } }) => (
                  <OwnerCell memberId={lead.memberId} members={members} />
                ),
              },
            ),
          );
        }
        add(
          shopLeadHelper.accessor((lead) => lead.placedDate ?? "", {
            id: "ordered",
            header: "Ordered",
            size: 125,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<OrderCoverageLead>({
              valueKind: "date",
            }),
            cell: ({ row: { original: lead } }) =>
              lead.placedDate ? (
                <span className="font-mono tabular-nums">
                  {formatCalendarDay(lead.placedDate, "dateShort")}
                </span>
              ) : (
                <StatusText tone="muted">—</StatusText>
              ),
          }),
        );
        add(
          shopLeadHelper.accessor("orderRef", {
            id: "shopOrder",
            header: () => (
              <ColumnHeader
                label="Shop order"
                hint="Shop order record without a linked Purchase"
              />
            ),
            size: 210,
            meta: attachCubbyColumnMeta<OrderCoverageLead>({
              code: true,
              menuLabel: "Shop order",
            }),
            cell: ({ row: { original: lead } }) => (
              <EntityRefLink
                entity="shopOrder"
                id={lead.shopOrderId}
                name={lead.orderRef}
              />
            ),
          }),
        );
        add(
          shopLeadHelper.display({
            id: "nextStep",
            header: "Next step",
            size: 210,
            enableSorting: false,
            meta: attachCubbyColumnMeta<OrderCoverageLead>({
              entityColumnRole: "action",
            }),
            cell: ({ row: { original: lead } }) => {
              const matchedRow = lead.vendorId
                ? rowByVendorAndMember.get(`${lead.vendorId}:${lead.memberId}`)
                : undefined;
              if (!matchedRow) {
                return (
                  <StatusText tone="muted">
                    {lead.vendorId ? "No connected mailbox" : "No Vendor match"}
                  </StatusText>
                );
              }
              const mailbox = mailboxById.get(matchedRow.mailboxId);
              if (mailbox && !mailbox.canControl) {
                return <StatusText tone="muted">Owner control only</StatusText>;
              }
              const label =
                mailbox && !mailbox.isSelf
                  ? `Search ${firstNameOf(mailbox.memberName)}’s mail`
                  : "Search mail near this date";
              return (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={(event) => {
                    event.stopPropagation();
                    onSearchLead(matchedRow, lead);
                  }}
                >
                  {label}
                </Button>
              );
            },
          }),
        );
      }),
    [isBoth, mailboxById, members, onSearchLead, rowByVendorAndMember],
  );

  const table = useLocalTable({
    rows: leads,
    columns,
    getRowId: (lead) => lead.shopOrderId,
    search,
    initialSorting: [{ id: "ordered", desc: true }],
    rowContentVersion: leads,
  });

  return (
    <RTable
      table={table}
      ariaLabel="Shop orders without a Purchase"
      embedded
      onRowClick={(row) => {
        const lead = row.original;
        const matchedRow = lead.vendorId
          ? rowByVendorAndMember.get(`${lead.vendorId}:${lead.memberId}`)
          : undefined;
        if (matchedRow) onSearchLead(matchedRow, lead);
      }}
      inspector={inspector}
      emptyState={
        <EmptyState size="inline" description={emptyDescription}>
          {emptyTitle}
        </EmptyState>
      }
    />
  );
}

const senderHelper = createCubbyColumnHelper<MailCoverageSenderRow>();

export function UnknownSendersTable({
  senders,
  isBoth,
  members,
  mailboxById,
  currentRowId,
  onSelectSender,
  inspector,
  emptyTitle,
  emptyDescription,
}: {
  senders: readonly MailCoverageSenderRow[];
  isBoth: boolean;
  members: readonly MemberTarget[];
  mailboxById: ReadonlyMap<string, MailCoverageMailbox>;
  currentRowId?: string;
  onSelectSender: (row: MailCoverageSenderRow) => void;
  inspector: InspectorConfig;
  emptyTitle: string;
  emptyDescription: string;
}) {
  const search = useMemo(
    () => ({
      text: (row: MailCoverageSenderRow) =>
        [
          row.sender,
          mailCoverageLabel(row.attribution.state),
          mailboxById.get(row.mailboxId)?.label ?? "",
        ].join(" "),
      placeholder: "Search sender addresses…",
    }),
    [mailboxById],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<MailCoverageSenderRow>((add) => {
        add(
          senderHelper.accessor("sender", {
            id: "sender",
            header: "Sender",
            size: 280,
            meta: attachCubbyColumnMeta<MailCoverageSenderRow>({
              mono: true,
            }),
            cell: ({ row: { original: row } }) => (
              <span className="truncate font-mono text-xs">{row.sender}</span>
            ),
          }),
        );
        if (isBoth) {
          add(
            senderHelper.accessor(
              (row) => {
                const memberId = mailboxById.get(row.mailboxId)?.memberId;
                return (
                  members.find((m) => m.shortcode === memberId)?.name ??
                  "Household"
                );
              },
              {
                id: "whose",
                header: "Whose",
                size: 120,
                meta: attachCubbyColumnMeta<MailCoverageSenderRow>({}),
                cell: ({ row: { original: row } }) => (
                  <OwnerCell
                    memberId={mailboxById.get(row.mailboxId)?.memberId}
                    members={members}
                  />
                ),
              },
            ),
          );
        }
        add(
          senderHelper.accessor((row) => row.attribution.state, {
            id: "status",
            header: () => (
              <ColumnHeader
                label="Status"
                hint="Why this sender is not matched to a single Vendor"
              />
            ),
            size: 110,
            meta: attachCubbyColumnMeta<MailCoverageSenderRow>({
              menuLabel: "Status",
            }),
            cell: ({ row: { original: row } }) => (
              <Badge
                variant={
                  row.attribution.state === "disputed" ? "warning" : "outline"
                }
                size="sm"
              >
                {mailCoverageLabel(row.attribution.state)}
              </Badge>
            ),
          }),
        );
        add(
          senderHelper.accessor("sellerUnresolved", {
            id: "unresolved",
            header: () => (
              <ColumnHeader
                label="Emails, no Vendor"
                hint="Retained emails from this sender with no resolved Vendor"
              />
            ),
            size: 150,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageSenderRow>({
              numeric: true,
              menuLabel: "Emails, no Vendor",
            }),
            cell: ({ row: { original: row } }) => (
              <StatusText
                tone={row.sellerUnresolved > 0 ? "warning" : "muted"}
                className="font-mono tabular-nums"
              >
                {formatCount(row.sellerUnresolved)}
              </StatusText>
            ),
          }),
        );
        add(
          senderHelper.accessor("scanned", {
            id: "scanned",
            header: () => (
              <ColumnHeader
                label="Known emails"
                hint="Emails from this sender Cubby has seen"
              />
            ),
            size: 120,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MailCoverageSenderRow>({
              numeric: true,
              menuLabel: "Known emails",
            }),
            cell: ({ row: { original: row } }) => (
              <span className="font-mono tabular-nums">
                {formatCount(row.scanned)}
              </span>
            ),
          }),
        );
        add(
          senderHelper.display({
            id: "nextStep",
            header: "Next step",
            size: 120,
            enableSorting: false,
            meta: attachCubbyColumnMeta<MailCoverageSenderRow>({
              entityColumnRole: "action",
            }),
            cell: ({ row: { original: row } }) => (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectSender(row);
                }}
              >
                Set Vendor
              </Button>
            ),
          }),
        );
      }),
    [isBoth, mailboxById, members, onSelectSender],
  );

  const table = useLocalTable({
    rows: senders,
    columns,
    getRowId: (row) => `${row.mailboxId}/${row.sender}`,
    search,
    initialSorting: [{ id: "unresolved", desc: true }],
    rowContentVersion: senders,
  });

  return (
    <RTable
      table={table}
      ariaLabel="Unknown email senders"
      embedded
      withoutImages="Senders have no matched Vendor record yet."
      currentRowId={currentRowId}
      onRowClick={(row) => onSelectSender(row.original)}
      inspector={inspector}
      emptyState={
        <EmptyState size="inline" description={emptyDescription}>
          {emptyTitle}
        </EmptyState>
      }
    />
  );
}
