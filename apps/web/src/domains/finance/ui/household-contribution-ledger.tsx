import {
  type HouseholdContributionLedgerOut,
  type HouseholdContributionTerm,
} from "@cubby/schemas/household-contribution";
import type { LedgerPartyKind } from "@cubby/schemas/ledger-party";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  keepPreviousData,
  hashKey,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment, useId, useState } from "react";

import {
  ContributionGapReview,
  groupContributionGaps,
} from "~/domains/finance/ui/contribution-gap-summary";
import {
  ContributionTermEvidenceTable,
  PartyEquationBreakdown,
} from "~/domains/finance/ui/household-contribution-evidence";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { formatCurrency, formatPercent } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { FailureIcon } from "~/ui/icons/failure.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { LedgerPartyIcon } from "~/ui/icons/ledger-party.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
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

type PartyRow = HouseholdContributionLedgerOut["parties"][number];

const MEMBER_COLOR_VARS = [
  "var(--series-4)",
  "var(--series-1)",
  "var(--series-3)",
  "var(--series-6)",
  "var(--series-5)",
] as const;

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

/** The report's frame: wide enough for seven aligned ledger columns. */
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

function signedPositionCell(value: number, muted = false) {
  const cents = Math.round(value * 100);
  return (
    <span
      className={cn(
        !muted && cents > 0 && "text-positive",
        !muted && cents < 0 && "text-destructive",
        (muted || cents === 0) && "text-muted-foreground",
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

function partitionPartiesByRole(parties: readonly PartyRow[]) {
  const members = parties
    .filter((row) => row.party.kind === "member")
    .sort((a, b) =>
      b.position === a.position
        ? a.party.name.localeCompare(b.party.name)
        : b.position - a.position,
    );
  const households = parties
    .filter((row) => row.party.kind === "household")
    .sort((a, b) => a.party.name.localeCompare(b.party.name));
  const guests = parties
    .filter((row) => row.party.kind === "guest")
    .sort((a, b) =>
      Math.abs(b.position) === Math.abs(a.position)
        ? a.party.name.localeCompare(b.party.name)
        : Math.abs(b.position) - Math.abs(a.position),
    );
  const activeGuests = guests.filter(
    (row) =>
      Math.round(row.position * 100) !== 0 ||
      Math.round(row.consumed * 100) !== 0 ||
      Math.round(row.initiallyOutlaid * 100) !== 0 ||
      Math.round(row.transfersSent * 100) !== 0 ||
      Math.round(row.transfersReceived * 100) !== 0,
  );
  const settledGuests = guests.filter((row) => !activeGuests.includes(row));
  return { members, households, guests, activeGuests, settledGuests };
}

/**
 * Synthesizes the one-line takeaway for the Contributions report header.
 * Separates Members from the Shared household pool so Household consumption
 * is never framed as a party being "behind."
 */
export function buildContributionTakeaway(
  data: HouseholdContributionLedgerOut,
): string {
  const { members } = partitionPartiesByRole(data.parties);
  const allZero = data.parties.every(
    (row) => Math.round(row.position * 100) === 0,
  );
  if (data.parties.length === 0 || allZero) {
    return `${formatCurrency(data.checks.expenseTotal)} tracked across ${countLabel(data.parties.length, "party")} — all positions are settled at $0`;
  }

  const positiveMembers = members.filter(
    (row) => Math.round(row.position * 100) > 0,
  );
  const negativeMembers = members.filter(
    (row) => Math.round(row.position * 100) < 0,
  );

  // Two or more members jointly funding the shared household pot: lead with the real split.
  if (members.length >= 2 && positiveMembers.length === members.length) {
    const totalShared = members.reduce((sum, row) => sum + row.position, 0);
    const shareParts = members.map(
      (row) =>
        `${row.party.name} ${formatPercent(row.position / totalShared, { maximumFractionDigits: 1 })}`,
    );
    if (members.length === 2) {
      const gap = Math.abs(members[0]!.position - members[1]!.position);
      const gapClause =
        Math.round(gap * 100) === 0
          ? "even 50/50"
          : `${formatCurrency(gap)} apart`;
      return `${shareParts.join(" · ")} of shared funding — ${gapClause}`;
    }
    return `${shareParts.join(" · ")} of shared funding`;
  }

  // Fallback for member-only ledgers with mixed signs (e.g. one ahead, one behind).
  if (positiveMembers.length > 0 || negativeMembers.length > 0) {
    const highest = members[0];
    const lowest = members.at(-1);
    const parts: string[] = [];
    if (highest && Math.round(highest.position * 100) > 0) {
      parts.push(
        `${highest.party.name} is ${formatSignedPosition(highest.position)} ahead`,
      );
    }
    if (lowest && lowest !== highest && Math.round(lowest.position * 100) < 0) {
      parts.push(
        `${lowest.party.name} is ${formatSignedPosition(lowest.position)} behind`,
      );
    }
    if (parts.length > 0) {
      return `${formatCurrency(data.checks.expenseTotal)} tracked — ${parts.join(", ")}`;
    }
  }

  return `${formatCurrency(data.checks.expenseTotal)} tracked across ${countLabel(data.parties.length, "party")}`;
}

/**
 * Shared-Pot Split 2-column hero:
 * - Left: Member share of shared funding (50/50 split bar + clickable member tiles)
 * - Right: Shared household pool (where member contributions go — not a deficit)
 */
function SharedPotSplitHero({
  data,
  members,
  households,
  guests,
  expandedPartyId,
  onSelectParty,
}: {
  data: HouseholdContributionLedgerOut;
  members: readonly PartyRow[];
  households: readonly PartyRow[];
  guests: readonly PartyRow[];
  expandedPartyId: string | null;
  onSelectParty: (partyId: string) => void;
}) {
  const memberSharedTotal = members.reduce((sum, row) => sum + row.position, 0);
  const allMembersPositive =
    members.length > 0 &&
    members.every((row) => Math.round(row.position * 100) > 0);
  const positiveMemberSum = members.reduce(
    (sum, row) => sum + Math.max(0, row.position),
    0,
  );

  const sharedConsumed = households.reduce((sum, row) => sum + row.consumed, 0);
  const sharedNetContribution = households.reduce(
    (sum, row) => sum + row.netContribution,
    0,
  );
  // Household netContribution = outlay + sent - received; negative means shared accounts retained net inflow.
  const sharedRetained = -sharedNetContribution;
  const sharedPoolTotal = households.reduce(
    (sum, row) => sum + Math.abs(row.position),
    0,
  );
  const guestNetTotal = guests.reduce((sum, row) => sum + row.position, 0);
  const activeGuestNames = guests
    .filter((row) => Math.round(row.position * 100) !== 0)
    .map((row) => row.party.name);
  const unattributedOffset =
    data.unattributed.consumption - data.unattributed.funding;
  const hasUnattributedOffset = Math.round(unattributedOffset * 100) !== 0;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <Panel tone="default" flush className="flex flex-col justify-between p-4">
        <div>
          <h2 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
            Member share of shared funding
          </h2>
          <p className="my-0.5 text-xs text-muted-foreground">
            Net contribution above each member&apos;s personal consumption
          </p>
          <p className="mt-2 font-mono text-xl font-medium tracking-[-0.02em] text-foreground-strong tabular-nums">
            {formatCurrency(memberSharedTotal, 2, { fixedCents: true })}
          </p>

          {allMembersPositive && positiveMemberSum > 0 ? (
            <div className="mt-3 space-y-1.5">
              <div className="relative">
                <figure
                  aria-label={members
                    .map(
                      (row) =>
                        `${row.party.name} ${formatPercent(row.position / positiveMemberSum, { maximumFractionDigits: 1 })}`,
                    )
                    .join(", ")}
                  className="m-0 flex h-3.5 w-full gap-0.5 overflow-hidden rounded-control bg-well"
                >
                  {members.map((row, idx) => {
                    const share = row.position / positiveMemberSum;
                    return (
                      <div
                        key={row.party.id}
                        style={{
                          width: `${Math.max(1, share * 100)}%`,
                          backgroundColor:
                            MEMBER_COLOR_VARS[idx % MEMBER_COLOR_VARS.length],
                        }}
                      />
                    );
                  })}
                </figure>
                {members.length === 2 ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-1 -bottom-1 left-1/2 w-0.5 -translate-x-1/2 bg-foreground-strong/45"
                  />
                ) : null}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                {members.map((row, idx) => {
                  const share = row.position / positiveMemberSum;
                  return (
                    <span
                      key={row.party.id}
                      className="inline-flex items-center gap-1.5 font-mono tabular-nums"
                    >
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor:
                            MEMBER_COLOR_VARS[idx % MEMBER_COLOR_VARS.length],
                        }}
                      />
                      <span className="font-medium text-foreground-strong">
                        {formatPercent(share, { maximumFractionDigits: 1 })}
                      </span>
                      <span className="font-sans text-muted-foreground">
                        {row.party.name}
                      </span>
                    </span>
                  );
                })}
                {members.length === 2 ? (
                  <span className="order-none mx-auto hidden text-2xs text-muted-foreground sm:inline">
                    50% mark
                  </span>
                ) : null}
              </div>
            </div>
          ) : members.length === 0 ? (
            <p className="mt-3 text-xs text-muted-foreground">
              No household members recorded for this range.
            </p>
          ) : (
            <p className="mt-3 text-xs text-muted-foreground">
              {members.every((row) => Math.round(row.position * 100) === 0)
                ? "All members are settled at $0.00 for this range."
                : "Click a member below to inspect their full funding and consumption equation."}
            </p>
          )}
        </div>

        {members.length > 0 ? (
          <div
            className={cn(
              "mt-4 grid gap-2.5",
              members.length >= 2 && "sm:grid-cols-2",
            )}
          >
            {members.map((row, idx) => {
              const cents = Math.round(row.position * 100);
              const isSelected = expandedPartyId === row.party.id;
              return (
                <button
                  key={row.party.id}
                  type="button"
                  aria-expanded={isSelected}
                  onClick={() => onSelectParty(row.party.id)}
                  className={cn(
                    "rounded-well border border-hairline bg-well/55 px-3 py-2.5 text-left transition-colors hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    isSelected && "border-foreground-strong bg-fill-2",
                  )}
                >
                  <Row align="center" gap="xs" className="mb-1">
                    <span
                      aria-hidden="true"
                      className="size-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor:
                          MEMBER_COLOR_VARS[idx % MEMBER_COLOR_VARS.length],
                      }}
                    />
                    <span className="truncate text-xs font-semibold text-foreground-strong">
                      {row.party.name}
                    </span>
                  </Row>
                  <div
                    className={cn(
                      "font-mono text-sm font-semibold tabular-nums",
                      cents > 0 && "text-positive",
                      cents < 0 && "text-destructive",
                      cents === 0 && "text-muted-foreground",
                    )}
                  >
                    {formatSignedPosition(row.position)}
                  </div>
                  <div className="mt-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCurrency(row.netContribution)} net −{" "}
                    {formatCurrency(row.consumed)} own
                  </div>
                </button>
              );
            })}
          </div>
        ) : null}
      </Panel>

      <Panel tone="default" flush className="p-4">
        <h2 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
          Shared household pool
        </h2>
        <p className="my-0.5 text-xs text-muted-foreground">
          {households.length > 0
            ? "Where member contributions go — not a deficit"
            : "Whole-group cost and reconciliation summary"}
        </p>
        <p className="mt-2 font-mono text-xl font-medium tracking-[-0.02em] text-foreground-strong tabular-nums">
          {formatCurrency(
            households.length > 0 ? sharedPoolTotal : data.checks.expenseTotal,
            2,
            { fixedCents: true },
          )}
        </p>

        <dl className="mt-3 divide-y divide-hairline text-xs">
          {households.length > 0 ? (
            <>
              <div className="flex items-baseline justify-between gap-3 py-1.5">
                <dt className="text-muted-foreground">
                  Shared household consumption
                </dt>
                <dd className="font-mono text-foreground-strong tabular-nums">
                  {formatCurrency(sharedConsumed, 2, { fixedCents: true })}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 py-1.5">
                <dt className="text-muted-foreground">
                  {sharedRetained >= 0
                    ? "Net retained in shared accounts"
                    : "Net drawn from shared accounts"}
                </dt>
                <dd className="font-mono text-foreground-strong tabular-nums">
                  {formatCurrency(Math.abs(sharedRetained), 2, {
                    fixedCents: true,
                  })}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 py-1.5">
                <dt className="text-muted-foreground">Funded by members</dt>
                <dd className="font-mono font-medium text-positive tabular-nums">
                  {formatCurrency(memberSharedTotal, 2, { fixedCents: true })}
                </dd>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-baseline justify-between gap-3 py-1.5">
                <dt className="text-muted-foreground">
                  Attributed consumption
                </dt>
                <dd className="font-mono text-foreground-strong tabular-nums">
                  {formatCurrency(data.checks.consumedTotal, 2, {
                    fixedCents: true,
                  })}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 py-1.5">
                <dt className="text-muted-foreground">Initial outlays</dt>
                <dd className="font-mono text-foreground-strong tabular-nums">
                  {formatCurrency(data.checks.fundedTotal, 2, {
                    fixedCents: true,
                  })}
                </dd>
              </div>
            </>
          )}

          {Math.round(guestNetTotal * 100) !== 0 ? (
            <div className="flex items-baseline justify-between gap-3 py-1.5">
              <dt className="text-muted-foreground">
                Funded by guests
                {activeGuestNames.length > 0
                  ? ` (${activeGuestNames.join(", ")})`
                  : ""}
              </dt>
              <dd className="font-mono text-foreground-strong tabular-nums">
                {formatSignedPosition(guestNetTotal)}
              </dd>
            </div>
          ) : null}

          {hasUnattributedOffset ? (
            <div className="flex items-baseline justify-between gap-3 py-1.5">
              <dt className="text-muted-foreground">
                Unattributed offset (
                {formatCurrency(data.unattributed.consumption, 2, {
                  fixedCents: true,
                })}{" "}
                −{" "}
                {formatCurrency(data.unattributed.funding, 2, {
                  fixedCents: true,
                })}
                )
              </dt>
              <dd className="font-mono font-medium text-warning-ink tabular-nums">
                {formatSignedPosition(unattributedOffset)}
              </dd>
            </div>
          ) : null}
        </dl>
      </Panel>
    </div>
  );
}

const DEFAULT_EVIDENCE_LIMIT = 50;
const EVIDENCE_PAGE_STEP = 100;
const MAX_EVIDENCE_LIMIT = 500;

/** Loads and renders role-scoped evidence for one party contribution term. */
function ContributionTermEvidencePanel({
  partyId,
  term,
  since,
  asOf,
  expectedAmountCents,
  onClose,
}: {
  partyId: string;
  term: HouseholdContributionTerm;
  since: string | null;
  asOf: string;
  expectedAmountCents: number;
  onClose: () => void;
}) {
  const [limit, setLimit] = useState(DEFAULT_EVIDENCE_LIMIT);

  const query = useQuery({
    ...householdContribution.termEvidence.queryOptions({
      partyId,
      term,
      ...(since ? { since } : {}),
      asOf,
      limit,
      offset: 0,
    }),
    placeholderData: keepPreviousData,
  });

  if (query.isPending) {
    return (
      <Panel tone="default" flush className="space-y-2 p-3.5" aria-busy="true">
        <Skeleton className="h-3.5 w-48" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-5/6" />
        <Skeleton className="h-3 w-4/5" />
      </Panel>
    );
  }

  if (query.isError) {
    return (
      <ErrorDisplay
        error={query.error}
        title="contribution evidence"
        onRetry={() => void query.refetch()}
      />
    );
  }

  const canLoadMore = query.data.hasMore && limit < MAX_EVIDENCE_LIMIT;

  return (
    <ContributionTermEvidenceTable
      evidence={query.data}
      expectedAmountCents={expectedAmountCents}
      onClose={onClose}
      onLoadMore={
        canLoadMore
          ? () =>
              setLimit((prev) =>
                Math.min(MAX_EVIDENCE_LIMIT, prev + EVIDENCE_PAGE_STEP),
              )
          : undefined
      }
      isFetchingMore={query.isFetching}
    />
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

function HouseholdContributionLedgerReport({
  data,
}: {
  data: HouseholdContributionLedgerOut;
}) {
  const [expandedPartyId, setExpandedPartyId] = useState<string | null>(null);
  const [showSettledGuests, setShowSettledGuests] = useState(false);
  const checks = accountingChecks(data);
  const passing = checks.filter((check) => check.ok).length;
  const allChecksPass = passing === checks.length;
  const [checksOpen, setChecksOpen] = useState(!allChecksPass);
  const gapGroups = groupContributionGaps(data.gaps);
  const actionableGapCount = gapGroups
    .filter((group) => group.actionable)
    .reduce((sum, group) => sum + group.recordCount, 0);

  const { members, households, guests, activeGuests, settledGuests } =
    partitionPartiesByRole(data.parties);

  const toggleParty = (partyId: string) =>
    setExpandedPartyId((prev) => (prev === partyId ? null : partyId));

  const dateRangeLabel = data.since
    ? `${data.since} – ${data.asOf}`
    : `Through ${data.asOf}`;

  // Whole-cent transfer needed to equalize 2 positively funding members (1¢ gap is already as even as whole cents permit).
  const distanceFromEvenCents =
    members.length === 2 &&
    Math.round(members[0]!.position * 100) > 0 &&
    Math.round(members[1]!.position * 100) > 0
      ? Math.floor(
          Math.abs(
            Math.round(members[0]!.position * 100) -
              Math.round(members[1]!.position * 100),
          ) / 2,
        )
      : 0;
  const distanceFromEven =
    distanceFromEvenCents > 0 ? distanceFromEvenCents / 100 : null;

  const unattributedFundingCents = Math.round(data.unattributed.funding * 100);
  const unattributedConsumptionCents = Math.round(
    data.unattributed.consumption * 100,
  );
  const unattributedParts: string[] = [];
  if (unattributedFundingCents !== 0) {
    unattributedParts.push(
      `${formatCurrency(data.unattributed.funding, 2, { fixedCents: true })} unattributed funding`,
    );
  }
  if (unattributedConsumptionCents !== 0) {
    unattributedParts.push(
      `${formatCurrency(data.unattributed.consumption, 2, { fixedCents: true })} unattributed consumption`,
    );
  }

  const visibleGuests = showSettledGuests ? guests : activeGuests;
  const roleGroups: Array<{
    key: string;
    label: string;
    rows: readonly PartyRow[];
    mutedPosition?: boolean;
  }> = [
    ...(members.length > 0
      ? [{ key: "members", label: "Members", rows: members }]
      : []),
    ...(households.length > 0
      ? [
          {
            key: "shared",
            label: "Shared pool",
            rows: households,
            mutedPosition: true,
          },
        ]
      : []),
    ...(visibleGuests.length > 0
      ? [{ key: "guests", label: "Guests", rows: visibleGuests }]
      : []),
  ];

  const showChecksExpanded = !allChecksPass || checksOpen;

  return (
    <Stack gap="lg">
      <div className="space-y-1.5 border-b border-border pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-[-0.02em] text-foreground-strong">
            {buildContributionTakeaway(data)}
          </h2>
          <Row align="center" gap="xs" className="flex-wrap">
            <button
              type="button"
              aria-expanded={showChecksExpanded}
              onClick={() => setChecksOpen((prev) => !prev)}
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                allChecksPass
                  ? "bg-positive-surface text-positive hover:opacity-85"
                  : "bg-warning-surface text-warning-ink hover:opacity-85",
              )}
            >
              <CheckMark ok={allChecksPass} />
              <span>
                {passing}/{checks.length} checks pass
              </span>
              <ChevronDownIcon
                className={cn(
                  "size-3 transition-transform",
                  showChecksExpanded && "rotate-180",
                )}
                aria-hidden="true"
              />
            </button>
            {actionableGapCount > 0 ? (
              <a
                href="#reconciliation-work"
                className="inline-flex items-center rounded-full bg-warning-surface px-2.5 py-0.5 text-xs font-medium text-warning-ink hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {countLabel(actionableGapCount, "item")} to reconcile
              </a>
            ) : null}
          </Row>
        </div>

        <p className="my-0 text-xs text-muted-foreground">
          <span className="font-mono tabular-nums">
            {formatCurrency(data.checks.expenseTotal)}
          </span>{" "}
          tracked {dateRangeLabel.toLowerCase()}
          {distanceFromEven !== null && Math.round(distanceFromEven * 100) > 0
            ? ` · ${formatCurrency(distanceFromEven)} from an even 50/50 split`
            : ""}
        </p>

        <Disclosure summary="How calculated" className="text-xs">
          <dl className="grid gap-1.5 pt-1 text-xs text-muted-foreground sm:grid-cols-[auto_1fr] sm:gap-x-4">
            <dt className="font-medium text-foreground">Formula</dt>
            <dd>
              Net contribution = initial funding + transfers sent − transfers
              received. Position = net contribution − consumption. Member
              positions above personal consumption fund the shared household
              pool.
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

        {showChecksExpanded ? (
          <div className="pt-2">
            <AccountingChecks checks={checks} />
          </div>
        ) : null}
      </div>

      <SharedPotSplitHero
        data={data}
        members={members}
        households={households}
        guests={guests}
        expandedPartyId={expandedPartyId}
        onSelectParty={toggleParty}
      />

      <Section
        headingAs="h2"
        title="Contribution ledger by role"
        count={data.parties.length}
        caption="Members first, then shared pool and guests · click any row to inspect its equation and source records."
        actions={
          <Row align="center" gap="sm" className="flex-wrap text-xs">
            {settledGuests.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setShowSettledGuests((prev) => !prev)}
              >
                {showSettledGuests
                  ? `Hide ${countLabel(settledGuests.length, "settled guest")}`
                  : `+${countLabel(settledGuests.length, "settled guest")}${settledGuests.length === 1 ? ` (${settledGuests[0]!.party.name})` : ""}`}
              </Button>
            ) : null}
            <Link to="/ledger-parties" className="text-link hover:underline">
              Parties
            </Link>
            <Link to="/ledger-transfers" className="text-link hover:underline">
              Transfers
            </Link>
          </Row>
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
                {roleGroups.map((group) => (
                  <Fragment key={group.key}>
                    <TableRow className="bg-well/65 hover:bg-well/65">
                      <TableCell
                        colSpan={7}
                        className="py-1.5 text-2xs font-semibold text-muted-foreground"
                      >
                        {group.label}
                      </TableCell>
                    </TableRow>
                    {group.rows.map((row) => {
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
                                  <Row
                                    align="center"
                                    gap="xs"
                                    className="min-w-0"
                                  >
                                    <PartyIdentityIcon kind={row.party.kind} />
                                    <span
                                      className="truncate font-medium text-foreground-strong"
                                      title={row.party.name}
                                    >
                                      {row.party.name}
                                    </span>
                                  </Row>
                                  {row.internalMoves.count > 0 ? (
                                    <span className="text-2xs text-muted-foreground tabular-nums">
                                      {countLabel(
                                        row.internalMoves.count,
                                        "internal move",
                                      )}{" "}
                                      ·{" "}
                                      {formatCurrency(row.internalMoves.amount)}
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
                            <TableCell
                              className={`${AMOUNT_CELL} font-semibold`}
                            >
                              {signedPositionCell(
                                row.position,
                                group.mutedPosition,
                              )}
                            </TableCell>
                          </TableRow>
                          {isOpen ? (
                            <TableRow className="hover:bg-transparent">
                              <TableCell colSpan={7} className="p-0">
                                <PartyEquationBreakdown
                                  row={row}
                                  since={data.since}
                                  asOf={data.asOf}
                                  renderEvidence={(props) => (
                                    <ContributionTermEvidencePanel
                                      key={`${props.partyId}:${props.term}`}
                                      {...props}
                                    />
                                  )}
                                />
                              </TableCell>
                            </TableRow>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          </div>
        </Panel>
      </Section>

      <div id="reconciliation-work">
        <Section
          headingAs="h2"
          title="Reconciliation work"
          count={
            actionableGapCount > 0
              ? `${countLabel(actionableGapCount, "actionable")} · ${gapGroups.length} ${gapGroups.length === 1 ? "group" : "groups"}`
              : data.gaps.length
          }
          caption={
            unattributedParts.length > 0
              ? `${unattributedParts.join(" · ")} · grouped by reason and dollar amount.`
              : "All spend is attributed · grouped by reason and dollar amount."
          }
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
            <ContributionGapReview
              gaps={data.gaps}
              since={data.since}
              asOf={data.asOf}
            />
          )}
        </Section>
      </div>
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

const LEDGER_SECTIONS = ["Contribution ledger by role", "Reconciliation work"];

/** The report's figures and section rules, with static boxes for its rows. */
function LedgerSkeleton() {
  return (
    <Stack
      gap="lg"
      aria-busy="true"
      aria-label="Loading household contribution ledger"
    >
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <Skeleton className="h-[220px] w-full rounded-sheet" />
        <Skeleton className="h-[220px] w-full rounded-sheet" />
      </div>
      {LEDGER_SECTIONS.map((title) => (
        <Section key={title} headingAs="h2" title={title}>
          <div className="border border-border px-3">
            {Array.from({ length: 4 }, (_, row) => (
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
