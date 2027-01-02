import type {
  HouseholdContributionAllocationBasis,
  HouseholdContributionExpenseEvidenceRowOut,
  HouseholdContributionLedgerOut,
  HouseholdContributionTerm,
  HouseholdContributionTermEvidenceOut,
  HouseholdContributionTransferEvidenceRowOut,
} from "@cubby/schemas/household-contribution";
import { formatRangeBounds } from "@cubby/schemas/values/filter";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCurrency } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { formatSignedPosition } from "./household-contribution-format";

const CONTRIBUTION_TERM_META: Record<
  HouseholdContributionTerm,
  {
    title: string;
    inspectLabel: string;
    noun: string;
    emptyVerb: string;
  }
> = {
  funded: {
    title: "Initial funding",
    inspectLabel: "Funded evidence",
    noun: "expense",
    emptyVerb: "funded expenses",
  },
  consumed: {
    title: "Consumption",
    inspectLabel: "Consumed evidence",
    noun: "expense",
    emptyVerb: "consumed expenses",
  },
  transfers_sent: {
    title: "Transfers sent",
    inspectLabel: "Sent transfers",
    noun: "transfer",
    emptyVerb: "transfers sent",
  },
  transfers_received: {
    title: "Transfers received",
    inspectLabel: "Received transfers",
    noun: "transfer",
    emptyVerb: "transfers received",
  },
};

const ALLOCATION_BASIS_LABELS: Record<
  HouseholdContributionAllocationBasis,
  string
> = {
  recorded: "Recorded",
  derived_from_payment: "Payment",
  derived_from_purchaser: "Purchaser",
  assumed_solo_purchaser: "Solo purchaser",
  assumed_household: "Assumed household",
  unowned_account: "Unowned account",
  not_yet_paid: "Not yet paid",
  not_charged: "Not charged",
  unknown: "Unattributed",
};

/** Exact integer-cent currency formatting (e.g. $12.34, -$5.00). */
function formatExactCents(cents: number): string {
  return formatCurrency(cents / 100, 2, { fixedCents: true });
}

/** Unitless fixed-cents money for interior table cells (boundary declares `$`). */
function formatUnitlessCents(cents: number): string {
  return formatExactCents(cents).replace("$", "");
}

function isExpenseRow(
  row: HouseholdContributionTermEvidenceOut["rows"][number],
): row is HouseholdContributionExpenseEvidenceRowOut {
  return row.kind === "expense";
}

function isTransferRow(
  row: HouseholdContributionTermEvidenceOut["rows"][number],
): row is HouseholdContributionTransferEvidenceRowOut {
  return row.kind === "transfer";
}

/**
 * Role-scoped evidence table for one term of a party's household contribution
 * equation (`funded`, `consumed`, `transfers_sent`, or `transfers_received`).
 */
export function ContributionTermEvidenceTable({
  evidence,
  expectedAmountCents,
  onClose,
  onLoadMore,
  isFetchingMore = false,
}: {
  evidence: HouseholdContributionTermEvidenceOut;
  expectedAmountCents: number;
  onClose?: () => void;
  onLoadMore?: () => void;
  isFetchingMore?: boolean;
}) {
  const meta = CONTRIBUTION_TERM_META[evidence.term];
  const dateRangeLabel = evidence.since
    ? `${evidence.since} – ${evidence.asOf}`
    : `Through ${evidence.asOf}`;
  const isExpenseTerm =
    evidence.term === "funded" || evidence.term === "consumed";
  const reconciles = evidence.totalCents === expectedAmountCents;

  const expenseRows = isExpenseTerm ? evidence.rows.filter(isExpenseRow) : [];
  const transferRows = !isExpenseTerm
    ? evidence.rows.filter(isTransferRow)
    : [];

  const dateColumn = <Row extends { date: string }>(
    noun: "row" | "transfer",
  ): StaticTableColumn<Row> => ({
    id: "date",
    header: "Date",
    headClassName: "w-28",
    cellClassName:
      "font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums",
    cell: (row) => row.date,
    footerClassName: "text-xs font-medium",
    footer: evidence.hasMore
      ? `Authoritative total (all ${countLabel(evidence.rowCount, noun)})`
      : "Authoritative total",
  });

  const expenseColumns: StaticTableColumn<HouseholdContributionExpenseEvidenceRowOut>[] =
    [
      dateColumn("row"),
      {
        id: "expense",
        header: "Expense",
        cellClassName: "min-w-0",
        cell: (row) => (
          <div className="flex flex-wrap items-center gap-1.5">
            <EntityRefLink
              entity="expense"
              id={row.expenseId}
              name={row.expenseName}
            />
            {row.purchaseId ? (
              <EntityRefLink
                entity="purchase"
                id={row.purchaseId}
                name={row.purchaseLabel}
                bare
                className="text-2xs text-muted-foreground hover:text-link hover:underline"
              />
            ) : null}
          </div>
        ),
      },
      {
        id: "basis",
        header: "Basis",
        headClassName: "w-32",
        cell: (row) => (
          <Badge variant="secondary" size="xs">
            {ALLOCATION_BASIS_LABELS[row.basis]}
          </Badge>
        ),
      },
      {
        id: "fullExpense",
        header: "Full expense",
        unit: "$",
        headClassName: "w-32",
        numeric: true,
        cellClassName: "text-xs",
        cell: (row) => (
          <span className="inline-flex items-center justify-end gap-1.5">
            {row.isSplit ? (
              <Badge variant="outline" size="xs">
                Split
              </Badge>
            ) : null}
            <span className={cn(!row.isSplit && "text-muted-foreground")}>
              {formatUnitlessCents(row.expenseTotalCents)}
            </span>
          </span>
        ),
      },
      {
        id: "share",
        header: evidence.term === "funded" ? "Funded share" : "Consumed share",
        unit: "$",
        headClassName: "w-32",
        numeric: true,
        cellProps: (row) => ({
          className: cn(
            "text-xs font-medium",
            row.allocatedCents < 0 && "text-positive",
          ),
        }),
        cell: (row) => formatUnitlessCents(row.allocatedCents),
        footerClassName: "text-xs font-semibold",
        footer: formatUnitlessCents(evidence.totalCents),
      },
    ];

  const transferColumns: StaticTableColumn<HouseholdContributionTransferEvidenceRowOut>[] =
    [
      dateColumn("transfer"),
      {
        id: "transfer",
        header: "Transfer",
        cellClassName: "min-w-0",
        cell: (row) => (
          <EntityRefLink
            entity="ledgerTransfer"
            id={row.transferId}
            name={
              row.notes?.trim() || `${row.fromParty.name} → ${row.toParty.name}`
            }
          />
        ),
      },
      {
        id: "counterparty",
        header: evidence.term === "transfers_sent" ? "To" : "From",
        headClassName: "w-40",
        cell: (row) => (
          <EntityRefLink
            entity="ledgerParty"
            id={row.counterparty.id}
            name={row.counterparty.name}
          />
        ),
      },
      {
        id: "evidence",
        header: "Evidence",
        headClassName: "w-32",
        cellClassName: "text-xs text-muted-foreground",
        cell: (row) =>
          row.evidenceCount === 1 ? (
            <Badge variant="secondary" size="xs">
              1 leg
            </Badge>
          ) : (
            countLabel(row.evidenceCount, "leg")
          ),
      },
      {
        id: "amount",
        header: "Amount",
        unit: "$",
        headClassName: "w-28",
        numeric: true,
        cellClassName: "text-xs font-medium",
        cell: (row) => formatUnitlessCents(row.amountCents),
        footerClassName: "text-xs font-semibold",
        footer: formatUnitlessCents(evidence.totalCents),
      },
    ];

  return (
    <Panel tone="default" flush className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-sheet px-3.5 py-2">
        <Stack gap="tight" className="min-w-0">
          <Row align="center" wrap gap="xs">
            <span className="text-xs font-semibold text-foreground-strong">
              {evidence.party.name} · {meta.title}
            </span>
            <Badge
              variant={reconciles ? "positive" : "warning"}
              size="xs"
              radius="full"
            >
              {reconciles ? (
                <SuccessIcon className="mr-1 size-3" aria-hidden="true" />
              ) : (
                <WarningIcon className="mr-1 size-3" aria-hidden="true" />
              )}
              {reconciles
                ? "Reconciles"
                : `Ledger ${formatExactCents(expectedAmountCents)}`}
            </Badge>
          </Row>
          <span className="text-2xs text-muted-foreground">
            {dateRangeLabel} ·{" "}
            {countLabel(evidence.distinctRecordCount, meta.noun)}
            {evidence.rowCount !== evidence.distinctRecordCount
              ? ` (${countLabel(evidence.rowCount, "allocation row")})`
              : ""}
            {!isExpenseTerm ? " · Excludes internal moves" : ""}
          </span>
        </Stack>

        <Row align="center" gap="sm" className="shrink-0">
          <span className="font-mono text-xs font-semibold text-foreground-strong tabular-nums">
            {formatExactCents(evidence.totalCents)}
          </span>
          {onClose ? (
            <Button type="button" variant="ghost" size="xs" onClick={onClose}>
              Hide
            </Button>
          ) : null}
        </Row>
      </div>

      {evidence.rows.length === 0 ? (
        <div className="px-3.5 py-3 text-xs text-muted-foreground">
          No {meta.emptyVerb} for {evidence.party.name} ({dateRangeLabel}).
        </div>
      ) : isExpenseTerm ? (
        <div className="overflow-x-auto">
          <StaticTable
            rows={expenseRows}
            columns={expenseColumns}
            rowKey={(row) =>
              `${row.expenseId}:${row.basis}:${row.allocatedCents}`
            }
          />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <StaticTable
            rows={transferRows}
            columns={transferColumns}
            rowKey={(row) => row.transferId}
          />
        </div>
      )}

      {evidence.hasMore ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-sheet px-3.5 py-2 text-2xs text-muted-foreground">
          <span>
            Showing {evidence.rows.length} of {evidence.rowCount} rows · Total
            reflects all {evidence.rowCount} rows
          </span>
          {onLoadMore ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={isFetchingMore}
              onClick={onLoadMore}
            >
              {isFetchingMore ? "Loading…" : "Show more"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}

export type ContributionTermEvidenceRenderProps = {
  partyId: string;
  term: HouseholdContributionTerm;
  since: string | null;
  asOf: string;
  expectedAmountCents: number;
  onClose: () => void;
};

/** Expandable equation breakdown for one party with role-scoped evidence drills. */
export function PartyEquationBreakdown({
  row,
  since,
  asOf,
  renderEvidence,
}: {
  row: HouseholdContributionLedgerOut["parties"][number];
  since: string | null;
  asOf: string;
  renderEvidence: (props: ContributionTermEvidenceRenderProps) => ReactNode;
}) {
  const [activeTerm, setActiveTerm] =
    useState<HouseholdContributionTerm | null>(null);

  const toggleTerm = (term: HouseholdContributionTerm) =>
    setActiveTerm((prev) => (prev === term ? null : term));

  const termAmount = {
    funded: row.initiallyOutlaid,
    consumed: row.consumed,
    transfers_sent: row.transfersSent,
    transfers_received: row.transfersReceived,
  } satisfies Record<HouseholdContributionTerm, number>;

  const renderTerm = (term: HouseholdContributionTerm, sign = "") => {
    const { title, inspectLabel } = CONTRIBUTION_TERM_META[term];
    const active = activeTerm === term;
    return (
      <div
        className={cn(
          "flex items-center justify-between gap-2 rounded-control border bg-sheet px-3 py-2 transition-colors",
          active ? "border-primary bg-fill-1" : "border-border",
        )}
      >
        <dt className="space-y-0.5">
          <span className="block text-muted-foreground">
            {sign}
            {title}
          </span>
          <button
            type="button"
            aria-pressed={active}
            onClick={() => toggleTerm(term)}
            className="text-2xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {active
              ? `Hide ${inspectLabel.toLowerCase()}`
              : `${inspectLabel} ›`}
          </button>
        </dt>
        <dd className="font-mono font-medium tabular-nums">
          {formatCurrency(termAmount[term], 2, { fixedCents: true })}
        </dd>
      </div>
    );
  };

  const positionCents = Math.round(row.position * 100);

  return (
    <div className="space-y-2.5 bg-well/40 px-4 py-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground-strong">
          How {row.party.name}&apos;s position is derived
        </span>
        <EntityRefLink
          entity="ledgerParty"
          id={row.party.id}
          name={`Open ${row.party.name}`}
          bare
          className="text-xs font-medium text-link hover:underline"
        />
      </div>

      <dl className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
        {renderTerm("funded")}
        {renderTerm("transfers_sent", "+ ")}
        {renderTerm("transfers_received", "− ")}

        <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-sheet px-3 py-2">
          <dt className="space-y-0.5">
            <span className="block font-medium text-foreground-strong">
              = Net contribution
            </span>
            <span className="text-2xs text-muted-foreground">
              Funding + sent − received
            </span>
          </dt>
          <dd className="font-mono font-semibold text-foreground-strong tabular-nums">
            {formatCurrency(row.netContribution, 2, { fixedCents: true })}
          </dd>
        </div>

        {renderTerm("consumed", "− ")}

        <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-sheet px-3 py-2">
          <dt className="space-y-0.5">
            <span className="block font-medium text-foreground-strong">
              = Position
            </span>
            <span className="text-2xs text-muted-foreground">
              Contribution − consumption
            </span>
          </dt>
          <dd className="font-mono font-semibold tabular-nums">
            <span
              className={cn(
                positionCents > 0 && "text-positive",
                positionCents < 0 && "text-destructive",
                positionCents === 0 && "text-muted-foreground",
              )}
            >
              {formatSignedPosition(row.position)}
            </span>
          </dd>
        </div>
      </dl>

      {activeTerm
        ? renderEvidence({
            partyId: row.party.id,
            term: activeTerm,
            since,
            asOf,
            expectedAmountCents: Math.round(termAmount[activeTerm] * 100),
            onClose: () => setActiveTerm(null),
          })
        : null}

      {row.internalMoves.count > 0 ? (
        <p className="my-0 text-2xs text-muted-foreground">
          Excludes {countLabel(row.internalMoves.count, "internal move")} (
          {formatCurrency(row.internalMoves.amount, 2, { fixedCents: true })})
          between {row.party.name}&apos;s own accounts.{" "}
          <Link
            to="/ledger-transfers"
            search={{
              fromPartyId: row.party.id,
              toPartyId: row.party.id,
              date: formatRangeBounds(since ?? undefined, asOf),
              view: "table",
            }}
            className="font-medium text-link hover:underline"
          >
            View internal moves ›
          </Link>
        </p>
      ) : null}
    </div>
  );
}
