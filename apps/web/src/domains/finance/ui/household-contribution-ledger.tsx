import { type HouseholdContributionLedgerOut } from "@cubby/schemas/household-contribution";
import type { LedgerPartyKind } from "@cubby/schemas/ledger-party";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { hashKey, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment, useId, useState } from "react";

import { FieldEnumValue } from "~/domains/fields/ui/field-enum-value";
import {
  ContributionGapsTable,
  groupContributionGaps,
} from "~/domains/finance/ui/household-contribution-format";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { formatCurrency } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { FailureIcon } from "~/ui/icons/failure.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { LedgerPartyIcon } from "~/ui/icons/ledger-party.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

function PartyIdentityIcon({
  kind,
  className = "size-3.5 shrink-0 text-muted-foreground",
}: {
  kind: LedgerPartyKind;
  className?: string;
}) {
  if (kind === "member") {
    return <PersonIcon className={className} aria-hidden="true" />;
  }
  if (kind === "household") {
    return <HouseIcon className={className} aria-hidden="true" />;
  }
  return <LedgerPartyIcon className={className} aria-hidden="true" />;
}

function CheckMark({ ok }: { ok: boolean }) {
  return ok ? (
    <SuccessIcon
      className="size-3.5 shrink-0 text-positive"
      aria-hidden="true"
    />
  ) : (
    <FailureIcon
      className="size-3.5 shrink-0 text-warning-ink"
      aria-hidden="true"
    />
  );
}

/** The report's frame: the Insights page's gutter, wide enough for seven columns. */
const FRAME = "mx-auto w-full max-w-6xl px-4 py-4 md:px-6";

const AMOUNT_CELL = "text-right font-mono text-xs tabular-nums";

/** Signed exact currency for party positions (+$X.XX, −$X.XX, $0.00). */
export function formatSignedPosition(value: number): string {
  const cents = Math.round(value * 100);
  if (cents === 0) return formatCurrency(0, 2, { fixedCents: true });
  const abs = formatCurrency(Math.abs(cents) / 100, 2, { fixedCents: true });
  return cents > 0 ? `+${abs}` : `−${abs}`;
}

/** A ledger column figure: blank when unknown, quiet at zero so movement stands out. */
function ledgerAmount(value: number | undefined) {
  if (value === undefined) return null;
  const text = formatCurrency(value, 2, { fixedCents: true });
  return Math.round(value * 100) === 0 ? (
    <span className="text-muted-foreground">{text}</span>
  ) : (
    text
  );
}

function signedPositionCell(value: number) {
  const cents = Math.round(value * 100);
  return (
    <span
      className={cn(
        cents > 0 && "text-positive",
        cents < 0 && "text-destructive",
        cents === 0 && "text-muted-foreground",
      )}
    >
      {formatSignedPosition(value)}
    </span>
  );
}

export type AccountingCheck = {
  label: string;
  ok: boolean;
  value: string;
  detail: string;
};

export function accountingChecks(
  data: HouseholdContributionLedgerOut,
): AccountingCheck[] {
  const consumptionComplete =
    Math.round(
      (data.checks.consumedTotal + data.unattributed.consumption) * 100,
    ) === Math.round(data.checks.expenseTotal * 100);
  const fundingComplete =
    Math.round((data.checks.fundedTotal + data.unattributed.funding) * 100) ===
    Math.round(data.checks.expenseTotal * 100);
  const transfersNet = Math.round(data.checks.transferNet * 100) === 0;
  const positionMatches =
    Math.round(data.checks.positionNet * 100) ===
    Math.round((data.checks.fundedTotal - data.checks.consumedTotal) * 100);
  return [
    {
      label: "Consumption equation",
      ok: consumptionComplete,
      value: consumptionComplete ? "Matches" : "Mismatch",
      detail: `Attributed + unattributed = ${formatCurrency(data.checks.expenseTotal, 2, { fixedCents: true })}`,
    },
    {
      label: "Funding equation",
      ok: fundingComplete,
      value: fundingComplete ? "Matches" : "Mismatch",
      detail: `Attributed + unattributed = ${formatCurrency(data.checks.expenseTotal, 2, { fixedCents: true })}`,
    },
    {
      label: "Transfers net to zero",
      ok: transfersNet,
      value: formatCurrency(data.checks.transferNet, 2, { fixedCents: true }),
      detail: "Sent transfers equal received transfers",
    },
    {
      label: "Positions reconcile",
      ok: positionMatches,
      value: formatSignedPosition(data.checks.positionNet),
      detail: "Sum of positions = funded − consumed",
    },
  ];
}

/** Synthesizes the one-line takeaway for the Contributions report header. */
export function buildContributionTakeaway(
  data: HouseholdContributionLedgerOut,
): string {
  const sorted = [...data.parties].sort((a, b) => b.position - a.position);
  const highest = sorted[0];
  const lowest = sorted.at(-1);
  if (
    !highest ||
    !lowest ||
    (Math.round(highest.position * 100) === 0 &&
      Math.round(lowest.position * 100) === 0)
  ) {
    return `${formatCurrency(data.checks.expenseTotal)} tracked across ${countLabel(data.parties.length, "party")} — all positions are settled at $0`;
  }
  const parts: string[] = [];
  if (Math.round(highest.position * 100) > 0) {
    parts.push(
      `${highest.party.name} is ${formatSignedPosition(highest.position)} ahead`,
    );
  }
  if (Math.round(lowest.position * 100) < 0) {
    parts.push(
      `${lowest.party.name} is ${formatSignedPosition(lowest.position)} behind`,
    );
  }
  return parts.length > 0
    ? `${formatCurrency(data.checks.expenseTotal)} tracked — ${parts.join(", ")}`
    : `${formatCurrency(data.checks.expenseTotal)} tracked across ${countLabel(data.parties.length, "party")}`;
}

/** Diverging party positions on a common zero baseline with exact figures. */
function DivergingPartyPositions({
  parties,
  positionNet,
  expandedPartyId,
  onSelectParty,
}: {
  parties: HouseholdContributionLedgerOut["parties"];
  positionNet: number;
  expandedPartyId: string | null;
  onSelectParty: (partyId: string) => void;
}) {
  const sorted = [...parties].sort((a, b) => b.position - a.position);
  const maxAbs = Math.max(1, ...sorted.map((row) => Math.abs(row.position)));
  const hasMovement = sorted.some(
    (row) => Math.round(row.position * 100) !== 0,
  );

  return (
    <Panel tone="default" flush className="overflow-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-hairline px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
            Party positions
          </h2>
          <p className="my-0 text-xs text-muted-foreground">
            Common $0 baseline · right paid more than consumed, left consumed
            more than paid · click a party to expand its equation
          </p>
        </div>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          Net of positions: {formatSignedPosition(positionNet)}
        </span>
      </div>

      {!hasMovement ? (
        <div className="px-4 py-4 text-xs text-muted-foreground">
          All {countLabel(sorted.length, "party")} sit at $0.00 for this range.
        </div>
      ) : (
        <figure
          className="m-0 px-4 py-3"
          aria-label="Diverging party positions around zero"
        >
          <figcaption className="sr-only">
            {sorted
              .map(
                (row) =>
                  `${row.party.name}: ${formatSignedPosition(row.position)}`,
              )
              .join("; ")}
          </figcaption>
          <div className="space-y-2">
            {sorted.map((row) => {
              const cents = Math.round(row.position * 100);
              const pct = Math.min(
                100,
                Math.max(
                  cents === 0 ? 0 : 2,
                  (Math.abs(row.position) / maxAbs) * 100,
                ),
              );
              const isSelected = expandedPartyId === row.party.id;
              return (
                <button
                  key={row.party.id}
                  type="button"
                  aria-expanded={isSelected}
                  onClick={() => onSelectParty(row.party.id)}
                  className={cn(
                    "grid w-full grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)_auto] items-center gap-3 rounded-control px-2 py-1.5 text-left transition-colors hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    isSelected && "bg-fill-2",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <PartyIdentityIcon kind={row.party.kind} />
                    <span className="truncate text-xs font-medium text-foreground-strong">
                      {row.party.name}
                    </span>
                  </span>

                  <span
                    aria-hidden="true"
                    className="relative grid h-5 grid-cols-2 items-center"
                  >
                    <span className="flex h-full items-center justify-end pr-1.5">
                      {cents < 0 ? (
                        <span
                          className="h-3 rounded-l-[3px] bg-destructive/85"
                          style={{ width: `${pct}%` }}
                        />
                      ) : null}
                    </span>
                    <span className="flex h-full items-center justify-start pl-1.5">
                      {cents > 0 ? (
                        <span
                          className="h-3 rounded-r-[3px] bg-positive/85"
                          style={{ width: `${pct}%` }}
                        />
                      ) : null}
                    </span>
                    <span className="bg-border-strong pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2" />
                  </span>

                  <span className="flex shrink-0 items-center gap-2 text-right font-mono text-xs tabular-nums">
                    <span
                      className={cn(
                        "font-semibold",
                        cents > 0 && "text-positive",
                        cents < 0 && "text-destructive",
                        cents === 0 && "text-muted-foreground",
                      )}
                    >
                      {formatSignedPosition(row.position)}
                    </span>
                    <span className="hidden w-24 text-left font-sans text-2xs text-muted-foreground sm:inline">
                      {cents > 0
                        ? "paid more"
                        : cents < 0
                          ? "consumed more"
                          : "settled"}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </figure>
      )}
    </Panel>
  );
}

/** Expandable equation breakdown for one party with direct record links. */
function PartyEquationBreakdown({
  row,
  since,
  asOf,
}: {
  row: HouseholdContributionLedgerOut["parties"][number];
  since: string | null;
  asOf: string;
}) {
  const expenseSearch = {
    ledgerPartyId: row.party.id,
    ...(since ? { dateFrom: since } : {}),
    dateTo: asOf,
    future: "false",
    view: "table" as const,
  };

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
        <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-sheet px-3 py-2">
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">Initial funding</span>
            <Link
              to="/finance/expenses"
              search={expenseSearch}
              className="text-2xs font-medium text-link hover:underline"
            >
              Funded expenses ›
            </Link>
          </dt>
          <dd className="font-mono font-medium tabular-nums">
            {formatCurrency(row.initiallyOutlaid, 2, { fixedCents: true })}
          </dd>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-sheet px-3 py-2">
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">
              + Transfers sent
            </span>
            <Link
              to="/ledger-transfers"
              search={{ fromPartyId: row.party.id, view: "table" }}
              className="text-2xs font-medium text-link hover:underline"
            >
              Sent transfers ›
            </Link>
          </dt>
          <dd className="font-mono font-medium tabular-nums">
            {formatCurrency(row.transfersSent, 2, { fixedCents: true })}
          </dd>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-sheet px-3 py-2">
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">
              − Transfers received
            </span>
            <Link
              to="/ledger-transfers"
              search={{ toPartyId: row.party.id, view: "table" }}
              className="text-2xs font-medium text-link hover:underline"
            >
              Received transfers ›
            </Link>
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

        <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-sheet px-3 py-2">
          <dt className="space-y-0.5">
            <span className="block text-muted-foreground">− Consumption</span>
            <Link
              to="/finance/expenses"
              search={expenseSearch}
              className="text-2xs font-medium text-link hover:underline"
            >
              Consumed expenses ›
            </Link>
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
            {signedPositionCell(row.position)}
          </dd>
        </div>
      </dl>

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

function AccountingChecks({ checks }: { checks: readonly AccountingCheck[] }) {
  return (
    <StaticTable
      containerClassName="border border-border"
      rows={checks}
      rowKey={(check) => check.label}
      columns={[
        {
          id: "column-0",
          header: "Invariant",
          cell: (check) => (
            <Stack gap="tight">
              <Row align="center" gap="xs">
                <CheckMark ok={check.ok} />
                <span
                  className={
                    check.ok
                      ? "font-medium text-foreground-strong"
                      : "font-medium text-warning-ink"
                  }
                >
                  {check.label}
                </span>
              </Row>
              <span className="text-2xs text-muted-foreground">
                {check.detail}
              </span>
            </Stack>
          ),
        },
        {
          id: "column-1",
          header: "Status",
          headClassName: "w-36 text-right",
          cellClassName: "text-right font-mono text-xs tabular-nums",
          cell: (check) => (
            <Badge
              variant={check.ok ? "positive" : "warning"}
              size="xs"
              radius="full"
            >
              {check.value}
            </Badge>
          ),
        },
      ]}
    />
  );
}

function UnattributedAmountsPanel({
  data,
}: {
  data: HouseholdContributionLedgerOut;
}) {
  const consumptionCents = Math.round(data.unattributed.consumption * 100);
  const fundingCents = Math.round(data.unattributed.funding * 100);
  const allAttributed = consumptionCents === 0 && fundingCents === 0;
  const unattributedSearch = {
    ledgerPartyId: "__none__",
    ...(data.since ? { dateFrom: data.since } : {}),
    dateTo: data.asOf,
    future: "false",
    view: "table" as const,
  };

  if (allAttributed) {
    return (
      <Alert>
        <SuccessIcon className="size-3.5 text-positive" aria-hidden="true" />
        <AlertTitle>All spend is attributed</AlertTitle>
        <AlertDescription>
          No unattributed consumption or initial funding in this date range.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Panel
      tone="default"
      flush
      className="divide-y divide-border overflow-hidden"
    >
      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
        <div className="flex items-start gap-2">
          {consumptionCents !== 0 ? (
            <WarningIcon
              className="mt-0.5 size-3.5 shrink-0 text-warning-ink"
              aria-hidden="true"
            />
          ) : (
            <SuccessIcon
              className="mt-0.5 size-3.5 shrink-0 text-positive"
              aria-hidden="true"
            />
          )}
          <div>
            <span className="block font-medium text-foreground-strong">
              Unattributed consumption
            </span>
            <span className="text-2xs text-muted-foreground">
              Expenses missing a beneficiary share
            </span>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span
            className={cn(
              "font-mono font-medium tabular-nums",
              consumptionCents !== 0
                ? "text-warning-ink"
                : "text-muted-foreground",
            )}
          >
            {formatCurrency(data.unattributed.consumption, 2, {
              fixedCents: true,
            })}
          </span>
          {consumptionCents !== 0 ? (
            <Link
              to="/finance/expenses"
              search={unattributedSearch}
              className="font-medium text-link hover:underline"
            >
              Review ›
            </Link>
          ) : null}
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
        <div className="flex items-start gap-2">
          {fundingCents !== 0 ? (
            <WarningIcon
              className="mt-0.5 size-3.5 shrink-0 text-warning-ink"
              aria-hidden="true"
            />
          ) : (
            <SuccessIcon
              className="mt-0.5 size-3.5 shrink-0 text-positive"
              aria-hidden="true"
            />
          )}
          <div>
            <span className="block font-medium text-foreground-strong">
              Unattributed initial funding
            </span>
            <span className="text-2xs text-muted-foreground">
              Expenses missing an original funder or account owner
            </span>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span
            className={cn(
              "font-mono font-medium tabular-nums",
              fundingCents !== 0 ? "text-warning-ink" : "text-muted-foreground",
            )}
          >
            {formatCurrency(data.unattributed.funding, 2, { fixedCents: true })}
          </span>
          {fundingCents !== 0 ? (
            <Link
              to="/finance/expenses"
              search={unattributedSearch}
              className="font-medium text-link hover:underline"
            >
              Review ›
            </Link>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}

function HouseholdContributionLedgerReport({
  data,
}: {
  data: HouseholdContributionLedgerOut;
}) {
  const [expandedPartyId, setExpandedPartyId] = useState<string | null>(null);
  const checks = accountingChecks(data);
  const passing = checks.filter((check) => check.ok).length;
  const gapGroups = groupContributionGaps(data.gaps);
  const actionableGapCount = gapGroups
    .filter((group) => group.actionable)
    .reduce((sum, group) => sum + group.recordCount, 0);

  const toggleParty = (partyId: string) =>
    setExpandedPartyId((prev) => (prev === partyId ? null : partyId));

  const dateRangeLabel = data.since
    ? `${data.since} – ${data.asOf}`
    : `Through ${data.asOf}`;

  return (
    <Stack gap="lg">
      <div className="space-y-1.5 border-b border-border pb-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold tracking-[-0.02em] text-foreground-strong">
            {buildContributionTakeaway(data)}
          </h2>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {dateRangeLabel}
          </span>
        </div>
        <p className="my-0 text-xs text-muted-foreground">
          {passing}/{checks.length} accounting checks pass
          {" · "}
          {actionableGapCount > 0
            ? `${countLabel(actionableGapCount, "item")} to reconcile`
            : "No actionable reconciliation gaps"}
        </p>
        <Disclosure summary="How calculated" className="text-xs">
          <dl className="grid gap-1.5 pt-1 text-xs text-muted-foreground sm:grid-cols-[auto_1fr] sm:gap-x-4">
            <dt className="font-medium text-foreground">Formula</dt>
            <dd>
              Net contribution = initial funding + transfers sent − transfers
              received. Position = net contribution − consumption. Positive
              positions paid more than consumed; negative positions consumed
              more than paid.
            </dd>
            <dt className="font-medium text-foreground">
              Date basis &amp; units
            </dt>
            <dd>
              Settled expense dates and transfer dates in household USD (
              {dateRangeLabel}).
            </dd>
            <dt className="font-medium text-foreground">Exclusions</dt>
            <dd>
              Future committed expenses are excluded. Internal moves (transfers
              from a party to itself) are excluded from sent/received totals and
              noted separately.
            </dd>
            <dt className="font-medium text-foreground">Records</dt>
            <dd>
              Expand any party to open its funded expenses, consumed expenses,
              or transfers. Manage parties on{" "}
              <Link to="/ledger-parties" className="text-link hover:underline">
                Parties
              </Link>{" "}
              and transfers on{" "}
              <Link
                to="/ledger-transfers"
                className="text-link hover:underline"
              >
                Transfers
              </Link>
              .
            </dd>
          </dl>
        </Disclosure>
      </div>

      <KeyNumbers
        layout="strip"
        label="Contribution totals"
        items={[
          {
            label: "Whole-group cost",
            value: formatCurrency(data.checks.expenseTotal),
            money: true,
            context: dateRangeLabel,
          },
          {
            label: "Attributed consumption",
            value: formatCurrency(data.checks.consumedTotal),
            money: true,
            context:
              Math.round(data.unattributed.consumption * 100) === 0
                ? "100% attributed"
                : `${formatCurrency(data.unattributed.consumption)} unattributed`,
          },
          {
            label: "Initial outlays",
            value: formatCurrency(data.checks.fundedTotal),
            money: true,
            context:
              Math.round(data.unattributed.funding * 100) === 0
                ? "100% attributed"
                : `${formatCurrency(data.unattributed.funding)} unattributed`,
          },
          {
            label: "Net position",
            value: formatSignedPosition(data.checks.positionNet),
            money: true,
            context: `Across ${countLabel(data.parties.length, "party")}`,
          },
        ]}
      />

      <DivergingPartyPositions
        parties={data.parties}
        positionNet={data.checks.positionNet}
        expandedPartyId={expandedPartyId}
        onSelectParty={toggleParty}
      />

      <Section
        headingAs="h2"
        title="Contribution by party"
        count={data.parties.length}
        caption="Expand a party to inspect funding + sent − received = contribution, minus consumption, with links to records."
        actions={
          <>
            <Link to="/ledger-parties">Parties</Link>
            <Link to="/ledger-transfers">Transfers</Link>
          </>
        }
      >
        <Panel tone="default" flush className="overflow-hidden">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="sticky left-0 z-10 w-48 bg-sheet">
                    Party
                  </TableHead>
                  <TableHead className="w-28 text-right">
                    Initial outlay
                  </TableHead>
                  <TableHead className="w-24 text-right">Sent</TableHead>
                  <TableHead className="w-24 text-right">Received</TableHead>
                  <TableHead className="w-32 border-s border-border text-right">
                    Contribution
                  </TableHead>
                  <TableHead className="w-28 text-right">Consumed</TableHead>
                  <TableHead className="w-28 text-right">Position</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.parties.map((row) => {
                  const isOpen = expandedPartyId === row.party.id;
                  return (
                    <Fragment key={row.party.id}>
                      <TableRow
                        onClick={() => toggleParty(row.party.id)}
                        className="cursor-pointer hover:bg-fill-1"
                      >
                        <TableCell className="sticky left-0 z-10 bg-sheet">
                          <div className="flex items-start gap-2">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-expanded={isOpen}
                              aria-label={`${isOpen ? "Collapse" : "Expand"} ${row.party.name} breakdown`}
                              onClick={(event) => {
                                event.stopPropagation();
                                toggleParty(row.party.id);
                              }}
                              className="mt-0.5 shrink-0"
                            >
                              {isOpen ? (
                                <ChevronDownIcon
                                  className="size-3.5"
                                  aria-hidden="true"
                                />
                              ) : (
                                <ChevronRightIcon
                                  className="size-3.5"
                                  aria-hidden="true"
                                />
                              )}
                            </Button>
                            <Stack gap="tight" className="min-w-0">
                              <Row align="center" gap="xs" className="min-w-0">
                                <PartyIdentityIcon kind={row.party.kind} />
                                <span
                                  className="truncate font-medium text-foreground-strong"
                                  title={row.party.name}
                                >
                                  {row.party.name}
                                </span>
                              </Row>
                              <FieldEnumValue
                                entity="ledgerParty"
                                field="kind"
                                value={row.party.kind}
                              />
                              {row.internalMoves.count > 0 ? (
                                <span className="text-2xs text-muted-foreground tabular-nums">
                                  {countLabel(
                                    row.internalMoves.count,
                                    "internal move",
                                  )}{" "}
                                  · {formatCurrency(row.internalMoves.amount)}
                                </span>
                              ) : null}
                            </Stack>
                          </div>
                        </TableCell>
                        <TableCell className={AMOUNT_CELL}>
                          {ledgerAmount(row.initiallyOutlaid)}
                        </TableCell>
                        <TableCell className={AMOUNT_CELL}>
                          {ledgerAmount(row.transfersSent)}
                        </TableCell>
                        <TableCell className={AMOUNT_CELL}>
                          {ledgerAmount(row.transfersReceived)}
                        </TableCell>
                        <TableCell
                          className={`${AMOUNT_CELL} border-s border-border font-semibold text-foreground-strong`}
                        >
                          {ledgerAmount(row.netContribution)}
                        </TableCell>
                        <TableCell className={AMOUNT_CELL}>
                          {ledgerAmount(row.consumed)}
                        </TableCell>
                        <TableCell className={`${AMOUNT_CELL} font-semibold`}>
                          {signedPositionCell(row.position)}
                        </TableCell>
                      </TableRow>
                      {isOpen ? (
                        <TableRow className="hover:bg-transparent">
                          <TableCell colSpan={7} className="p-0">
                            <PartyEquationBreakdown
                              row={row}
                              since={data.since}
                              asOf={data.asOf}
                            />
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </Panel>
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section
          headingAs="h2"
          title="Accounting checks"
          count={`${passing}/${checks.length} pass`}
          caption="Mathematical invariants: equations, transfer balance, and position reconciliation."
        >
          <AccountingChecks checks={checks} />
        </Section>

        <Section
          headingAs="h2"
          title="Unattributed amounts"
          caption="Spend without recorded beneficiaries or original funders — distinct from accounting errors."
        >
          <UnattributedAmountsPanel data={data} />
        </Section>
      </div>

      <Section
        headingAs="h2"
        title="Reconciliation work"
        count={
          actionableGapCount > 0
            ? `${countLabel(actionableGapCount, "actionable")} · ${gapGroups.length} ${gapGroups.length === 1 ? "group" : "groups"}`
            : data.gaps.length
        }
        caption="Grouped by reason and dollar amount. Expand a group to open the matching records."
        actions={
          data.gapsTruncated ? (
            <Badge variant="warning">First 200 shown</Badge>
          ) : undefined
        }
      >
        {data.gaps.length === 0 ? (
          <Alert>
            <SuccessIcon className="size-3.5 text-positive" />
            <AlertTitle>Nothing needs reconciliation</AlertTitle>
            <AlertDescription>
              {data.since
                ? `Every recorded gap category is clear from ${data.since} through ${data.asOf}.`
                : `Every recorded gap category is clear as of ${data.asOf}.`}
            </AlertDescription>
          </Alert>
        ) : (
          <ContributionGapsTable
            gaps={data.gaps}
            since={data.since}
            asOf={data.asOf}
          />
        )}
      </Section>
    </Stack>
  );
}

/** The household-wide report, streamed beneath its date-range controls. */
export function HouseholdContributionLedger({
  since: controlledSince,
  asOf: controlledAsOf,
  onRangeChange,
}: {
  since?: string | null;
  asOf?: string | null;
  onRangeChange?: (next: {
    since?: string | null;
    asOf?: string | null;
  }) => void;
} = {}) {
  const sinceId = useId();
  const asOfId = useId();
  const [localSince, setLocalSince] = useState<string | null>(null);
  const [localAsOf, setLocalAsOf] = useState<string | null>(null);
  const since = onRangeChange ? (controlledSince ?? null) : localSince;
  const asOf = onRangeChange ? (controlledAsOf ?? null) : localAsOf;

  const updateRange = (next: {
    since?: string | null;
    asOf?: string | null;
  }) => {
    if (onRangeChange) {
      onRangeChange(next);
      return;
    }
    if (next.since !== undefined) setLocalSince(next.since);
    if (next.asOf !== undefined) setLocalAsOf(next.asOf);
  };

  const handleSinceChange = (nextSince: string | null) => {
    if (nextSince && asOf && nextSince > asOf) {
      updateRange({ since: nextSince, asOf: nextSince });
    } else {
      updateRange({ since: nextSince });
    }
  };

  const handleAsOfChange = (nextAsOf: string | null) => {
    if (nextAsOf && since && nextAsOf < since) {
      updateRange({ since: nextAsOf, asOf: nextAsOf });
    } else {
      updateRange({ asOf: nextAsOf });
    }
  };

  const options = householdContribution.ledger.queryOptions({
    ...(since ? { since } : {}),
    ...(asOf ? { asOf } : {}),
  });

  return (
    <Stack gap="lg" className={FRAME}>
      <Row align="end" wrap gap="sm" className="border-b border-border pb-3">
        <label className="grid gap-1 text-xs" htmlFor={sinceId}>
          <span className="text-muted-foreground">From</span>
          <DatePickerInput
            id={sinceId}
            value={since}
            onChange={handleSinceChange}
            clearable
            placeholder="All time"
          />
        </label>
        <label className="grid gap-1 text-xs" htmlFor={asOfId}>
          <span className="text-muted-foreground">As of</span>
          <DatePickerInput
            id={asOfId}
            value={asOf}
            onChange={handleAsOfChange}
            clearable={false}
            placeholder="Today"
          />
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => updateRange({ since: null })}
          disabled={since === null}
        >
          All time
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => updateRange({ asOf: null })}
          disabled={asOf === null}
        >
          <TransferIcon className="size-3" />
          Today
        </Button>
      </Row>

      <QuerySection
        key={hashKey(options.queryKey)}
        title="the contribution ledger"
        fallback={<LedgerSkeleton />}
      >
        <LedgerRead options={options} />
      </QuerySection>
    </Stack>
  );
}

function LedgerRead({
  options,
}: {
  options: ReturnType<typeof householdContribution.ledger.queryOptions>;
}) {
  const { data, isError, error, refetch } = useSuspenseQuery(options);
  return (
    <Stack gap="sm">
      {isError && (
        <ErrorDisplay
          error={error}
          title="the contribution ledger"
          onRetry={() => void refetch()}
        />
      )}
      <HouseholdContributionLedgerReport data={data} />
    </Stack>
  );
}

const LEDGER_SECTIONS = [
  "Party positions",
  "Contribution by party",
  "Accounting checks",
  "Reconciliation work",
];

/** The report's figures and section rules, with static boxes for its rows. */
function LedgerSkeleton() {
  return (
    <Stack
      gap="lg"
      aria-busy="true"
      aria-label="Loading household contribution ledger"
    >
      <KeyNumbers
        layout="strip"
        label="Contribution totals"
        items={[]}
        loadingCount={4}
      />
      {LEDGER_SECTIONS.map((title, index) => (
        <Section key={title} headingAs="h2" title={title}>
          <div className="border border-border px-3">
            {Array.from({ length: index === 2 ? 4 : 3 }, (_, row) => (
              <div
                key={row}
                className="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-4 border-b border-border py-2.5 last:border-b-0"
              >
                <Skeleton className={row % 2 ? "h-3 w-2/5" : "h-3 w-3/5"} />
                <Skeleton className="h-3 w-full" />
              </div>
            ))}
          </div>
        </Section>
      ))}
    </Stack>
  );
}
