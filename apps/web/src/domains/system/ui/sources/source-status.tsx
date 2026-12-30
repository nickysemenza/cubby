import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import {
  MemberCell,
  type MemberScope,
  HouseholdTag,
} from "~/domains/ledger-party/ui/member-scope";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { StackedValue } from "~/ui/data-ink/stacked-value";
import { StateBadge } from "~/ui/domain/state-badge";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";

import type { UnifiedSourceRow } from "./source-rows";

function overdueLabel(days: number | null): string {
  if (days === null) return "Overdue";
  return days === 1
    ? "Overdue by 1 day"
    : `Overdue by ${formatCount(days)} days`;
}

function StatusBadge({ row }: { row: UnifiedSourceRow }) {
  const status = row.primaryStatus;
  switch (status.kind) {
    case "auth":
      return (
        <Badge variant="destructive" size="sm">
          <WarningIcon aria-hidden weight="bold" />
          {status.label}
        </Badge>
      );
    case "rate_limited":
    case "delayed":
      return (
        <StateBadge
          option={{ label: status.label, stage: "waiting" }}
          phase="active"
        />
      );
    case "failed":
      return (
        <Badge variant="warning" size="sm">
          <WarningIcon aria-hidden weight="bold" />
          {status.label}
        </Badge>
      );
    case "cap":
      return (
        <Badge
          variant={status.destructive ? "destructive" : "warning"}
          size="sm"
        >
          <WarningIcon aria-hidden weight="bold" />
          {status.label}
        </Badge>
      );
    case "overdue":
      return (
        <Badge variant="urgency" size="sm">
          <WarningIcon aria-hidden weight="bold" />
          {overdueLabel(status.days)}
        </Badge>
      );
    case "due":
      return (
        <Badge variant="warning" size="sm">
          <CalendarIcon aria-hidden weight="bold" />
          Due today
        </Badge>
      );
    case "not_connected":
      return (
        <StateBadge
          option={{ label: "Not connected", stage: "ended" }}
          phase="finished"
        />
      );
    case "never":
      return (
        <StateBadge
          option={{ label: "None recorded yet", stage: "waiting" }}
          phase="active"
        />
      );
    case "up_to_date":
      return (
        <StateBadge
          option={{ label: "Up to date", stage: "done" }}
          phase="finished"
        />
      );
    case "healthy":
      return (
        <StateBadge
          option={{ label: "Healthy", stage: "done" }}
          phase="finished"
        />
      );
    case "probe":
      return (
        <Badge variant="slate" size="sm">
          Checked on request
        </Badge>
      );
    case "ok_quiet":
      return <span className="text-muted-foreground">—</span>;
  }
}

/** Why a source needs attention, whose problem it is, and the quickest fix. */
export function SourceProblem({
  row,
  scope,
}: {
  row: UnifiedSourceRow;
  scope: MemberScope;
}) {
  const owners = scope.isBoth
    ? row.problemOwners.filter((owner) => scope.includes(owner))
    : [];
  const reconnect = row.id === "google_calendar" && row.authIssue;
  if (
    !row.reason &&
    owners.length === 0 &&
    !row.household.problem &&
    !reconnect
  )
    return null;
  return (
    <span className="flex max-w-80 min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs whitespace-normal text-muted-foreground">
      {owners.map((owner) => (
        <MemberCell key={owner} ledgerPartyId={owner} members={scope.members} />
      ))}
      {row.household.problem ? <HouseholdTag /> : null}
      {row.reason ? (
        <span className="line-clamp-2 min-w-0 break-words" title={row.reason}>
          {row.reason}
        </span>
      ) : null}
      {reconnect ? (
        <Link
          to="/settings/purchases"
          hash="purchase-email"
          className="text-link underline-offset-2 hover:underline"
        >
          Reconnect Google
        </Link>
      ) : null}
    </span>
  );
}

export function SourceStatusCell({
  row,
  problem,
}: {
  row: UnifiedSourceRow;
  /** The problem line, unless a phone row prints it across its full width. */
  problem: ReactNode;
}) {
  return (
    <span className="flex min-w-0 flex-col items-start gap-0.5 py-0.5">
      <StatusBadge row={row} />
      {problem}
    </span>
  );
}

/** How long ago the source last worked; the exact time shows on hover. */
export function LastSyncedCell({
  row,
  nowMs,
}: {
  row: UnifiedSourceRow;
  nowMs: number;
}) {
  const synced = row.sourceStatus?.lastSuccessfulCheckAt;
  const reported = row.sourceStatus?.lastReportedAt;
  const at = synced ?? reported;
  if (!at) return <span className="text-muted-foreground">—</span>;
  const relative = formatCompactRelative(at, nowMs);
  return (
    <span className="flex flex-col items-start gap-0.5">
      <time
        dateTime={at}
        title={`${synced ? "Last synced" : "Last reported"} ${formatInstant(at, "timestampExact")}`}
        suppressHydrationWarning
      >
        {synced ? (
          relative
        ) : (
          <StackedValue primary={relative} secondary="reported" />
        )}
      </time>
      {row.household.sync ? <HouseholdTag /> : null}
    </span>
  );
}
