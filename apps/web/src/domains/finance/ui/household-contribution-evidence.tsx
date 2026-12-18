import type {
  HouseholdContributionAllocationBasis,
  HouseholdContributionExpenseEvidenceRowOut,
  HouseholdContributionLedgerOut,
  HouseholdContributionTerm,
  HouseholdContributionTermEvidenceOut,
  HouseholdContributionTransferEvidenceRowOut,
} from "@cubby/schemas/household-contribution";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCurrency } from "~/lib/number-format";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export const CONTRIBUTION_TERM_META: Record<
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

export const ALLOCATION_BASIS_LABELS: Record<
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
export function formatExactCents(cents: number): string {
  return formatCurrency(cents / 100, 2, { fixedCents: true });
}

function formatSignedPositionLocal(value: number): string {
  const cents = Math.round(value * 100);
  if (cents === 0) return formatCurrency(0, 2, { fixedCents: true });
  const abs = formatCurrency(Math.abs(cents) / 100, 2, { fixedCents: true });
  return cents > 0 ? `+${abs}` : `−${abs}`;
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
  expectedAmountCents?: number;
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
  const reconciles =
    expectedAmountCents === undefined ||
    evidence.totalCents === expectedAmountCents;

  const expenseRows = isExpenseTerm ? evidence.rows.filter(isExpenseRow) : [];
  const transferRows = !isExpenseTerm
    ? evidence.rows.filter(isTransferRow)
    : [];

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
                : `Ledger ${formatExactCents(expectedAmountCents ?? 0)}`}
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
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">Date</TableHead>
                <TableHead>Expense</TableHead>
                <TableHead className="w-32">Basis</TableHead>
                <TableHead className="w-32 text-right">Full expense</TableHead>
                <TableHead className="w-32 text-right">
                  {evidence.term === "funded"
                    ? "Funded share"
                    : "Consumed share"}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {expenseRows.map((row) => (
                <TableRow
                  key={`${row.expenseId}:${row.basis}:${row.allocatedCents}`}
                >
                  <TableCell className="font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                    {row.date}
                  </TableCell>
                  <TableCell className="min-w-0">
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
                  </TableCell>
                  <TableCell>
                    <Badge variant="secondary" size="xs">
                      {ALLOCATION_BASIS_LABELS[row.basis]}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    <span className="inline-flex items-center justify-end gap-1.5">
                      {row.isSplit ? (
                        <Badge variant="outline" size="xs">
                          Split
                        </Badge>
                      ) : null}
                      <span
                        className={cn(!row.isSplit && "text-muted-foreground")}
                      >
                        {formatExactCents(row.expenseTotalCents)}
                      </span>
                    </span>
                  </TableCell>
                  <TableCell
                    className={cn(
                      "text-right font-mono text-xs font-medium tabular-nums",
                      row.allocatedCents < 0 && "text-positive",
                    )}
                  >
                    {formatExactCents(row.allocatedCents)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell colSpan={4} className="text-xs font-medium">
                  Authoritative total
                  {evidence.hasMore
                    ? ` (all ${countLabel(evidence.rowCount, "row")})`
                    : ""}
                </TableCell>
                <TableCell className="text-right font-mono text-xs font-semibold tabular-nums">
                  {formatExactCents(evidence.totalCents)}
                </TableCell>
              </TableRow>
            </TableFooter>
          </Table>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">Date</TableHead>
                <TableHead>Transfer</TableHead>
                <TableHead className="w-40">
                  {evidence.term === "transfers_sent" ? "To" : "From"}
                </TableHead>
                <TableHead className="w-32">Evidence</TableHead>
                <TableHead className="w-28 text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {transferRows.map((row) => (
                <TableRow key={row.transferId}>
                  <TableCell className="font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                    {row.date}
                  </TableCell>
                  <TableCell className="min-w-0">
                    <EntityRefLink
                      entity="ledgerTransfer"
                      id={row.transferId}
                      name={
                        row.notes?.trim() ||
                        `${row.fromParty.name} → ${row.toParty.name}`
                      }
                    />
                  </TableCell>
                  <TableCell>
                    <EntityRefLink
                      entity="ledgerParty"
                      id={row.counterparty.id}
                      name={row.counterparty.name}
                    />
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {row.evidenceCount === 1 ? (
                      <Badge variant="warning" size="xs">
                        1 leg
                      </Badge>
                    ) : (
                      countLabel(row.evidenceCount, "leg")
                    )}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs font-medium tabular-nums">
                    {formatExactCents(row.amountCents)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell colSpan={4} className="text-xs font-medium">
                  Authoritative total
                  {evidence.hasMore
                    ? ` (all ${countLabel(evidence.rowCount, "transfer")})`
                    : ""}
                </TableCell>
                <TableCell className="text-right font-mono text-xs font-semibold tabular-nums">
                  {formatExactCents(evidence.totalCents)}
                </TableCell>
              </TableRow>
            </TableFooter>
          </Table>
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

  const expectedAmountCentsForTerm = (
    term: HouseholdContributionTerm,
  ): number => {
    switch (term) {
      case "funded":
        return Math.round(row.initiallyOutlaid * 100);
      case "consumed":
        return Math.round(row.consumed * 100);
      case "transfers_sent":
        return Math.round(row.transfersSent * 100);
      case "transfers_received":
        return Math.round(row.transfersReceived * 100);
    }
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
        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-control border bg-sheet px-3 py-2 transition-colors",
            activeTerm === "funded"
              ? "border-primary bg-fill-1"
              : "border-border",
          )}
        >
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">Initial funding</span>
            <button
              type="button"
              aria-pressed={activeTerm === "funded"}
              onClick={() => toggleTerm("funded")}
              className="text-2xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {activeTerm === "funded"
                ? "Hide funded evidence"
                : "Funded evidence ›"}
            </button>
          </dt>
          <dd className="font-mono font-medium tabular-nums">
            {formatCurrency(row.initiallyOutlaid, 2, { fixedCents: true })}
          </dd>
        </div>

        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-control border bg-sheet px-3 py-2 transition-colors",
            activeTerm === "transfers_sent"
              ? "border-primary bg-fill-1"
              : "border-border",
          )}
        >
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">
              + Transfers sent
            </span>
            <button
              type="button"
              aria-pressed={activeTerm === "transfers_sent"}
              onClick={() => toggleTerm("transfers_sent")}
              className="text-2xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {activeTerm === "transfers_sent"
                ? "Hide sent transfers"
                : "Sent transfers ›"}
            </button>
          </dt>
          <dd className="font-mono font-medium tabular-nums">
            {formatCurrency(row.transfersSent, 2, { fixedCents: true })}
          </dd>
        </div>

        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-control border bg-sheet px-3 py-2 transition-colors",
            activeTerm === "transfers_received"
              ? "border-primary bg-fill-1"
              : "border-border",
          )}
        >
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">
              − Transfers received
            </span>
            <button
              type="button"
              aria-pressed={activeTerm === "transfers_received"}
              onClick={() => toggleTerm("transfers_received")}
              className="text-2xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {activeTerm === "transfers_received"
                ? "Hide received transfers"
                : "Received transfers ›"}
            </button>
          </dt>
          <dd className="font-mono font-medium tabular-nums">
            {formatCurrency(row.transfersReceived, 2, { fixedCents: true })}
          </dd>
        </div>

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

        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-control border bg-sheet px-3 py-2 transition-colors",
            activeTerm === "consumed"
              ? "border-primary bg-fill-1"
              : "border-border",
          )}
        >
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">− Consumption</span>
            <button
              type="button"
              aria-pressed={activeTerm === "consumed"}
              onClick={() => toggleTerm("consumed")}
              className="text-2xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {activeTerm === "consumed"
                ? "Hide consumed evidence"
                : "Consumed evidence ›"}
            </button>
          </dt>
          <dd className="font-mono font-medium tabular-nums">
            {formatCurrency(row.consumed, 2, { fixedCents: true })}
          </dd>
        </div>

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
              {formatSignedPositionLocal(row.position)}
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
            expectedAmountCents: expectedAmountCentsForTerm(activeTerm),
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
