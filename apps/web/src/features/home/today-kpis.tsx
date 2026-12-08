import { useQuery } from "@tanstack/react-query";
import { Link, type LinkProps } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCompactCurrency, formatCount } from "~/lib/number-format";
import { RunningPulse } from "~/ui/machinery/running-pulse";
import { Skeleton } from "~/ui/primitives/skeleton";
import { DomainDot } from "~/ui/surfaces/sunroom";

import type { HomeAsOfWindow } from "./home-as-of-window";
import { useHouseholdPulse } from "./household-pulse";
import { useNeedsYou } from "./needs-you";

/**
 * The capsule's visible words are its accessible name, so speech users can
 * say what they see; an `sr-only` tail adds context after them.
 */
function Capsule({
  to,
  children,
}: {
  to: LinkProps["to"];
  children: ReactNode;
}) {
  return (
    <li>
      <Link
        to={to}
        className="flex h-9 items-center gap-2 rounded-full border border-border bg-card px-3 text-xs whitespace-nowrap text-foreground-secondary shadow-(--shadow-sheet) hover:border-hairline-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {children}
      </Link>
    </li>
  );
}

function Figure({
  value,
  className,
}: {
  value: string | undefined;
  className?: string;
}) {
  if (value === undefined)
    return <Skeleton className="h-3.5 w-10 rounded-full" />;
  return (
    <span
      className={cn(
        "font-mono text-sm font-semibold text-foreground-strong tabular-nums",
        className,
      )}
    >
      {value}
    </span>
  );
}

/**
 * Today's KPI capsules, each an existing read the page also shows in full
 * below or in Work: Needs-you holds, recorded pantry value by location, this
 * month's recorded spend, and Cubby's running and handled work. Figures stay
 * placeholders until hydration, so server and client markup agree.
 */
export function TodayKpis({ asOf }: { asOf: HomeAsOfWindow }) {
  const hydrated = useHydrated();
  const needsYou = useNeedsYou();
  const pantry = useQuery(location.valuationSummary.queryOptions());
  const spend = useQuery(
    expense.monthlySummary.queryOptions(asOf.spend.filters),
  );
  const work = useQuery({
    ...machinery.backgroundWork.queryOptions({}),
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
  const pulse = useHouseholdPulse();

  const month = asOf.spend.months.at(-1);
  const monthNet = spend.data?.find((row) => row.month === month)?.net ?? 0;
  const running = work.data?.groups
    .filter((group) => group.state === "active")
    .reduce((sum, group) => sum + group.count, 0);
  const handled = pulse.data?.data?.handledDigest.items.reduce(
    (sum, item) => sum + item.count,
    0,
  );
  const ready = <T,>(read: { data: T | undefined }) =>
    hydrated ? read.data : undefined;

  const needsCount = ready(needsYou)?.count;
  const pantryRead = ready(pantry);
  const spendRead = ready(spend);
  return (
    <ul
      aria-label="Household at a glance"
      className="flex min-w-0 flex-wrap items-center gap-2"
    >
      <Capsule to="/work">
        {needsCount === undefined ? (
          <Skeleton className="h-5 w-7 rounded-full" />
        ) : (
          <span
            className={cn(
              "rounded-full px-2 font-mono text-xs leading-5 font-semibold tabular-nums",
              needsCount > 0
                ? "bg-signal text-signal-ink"
                : "bg-well text-muted-foreground",
            )}
          >
            {formatCount(needsCount)}
          </span>
        )}
        <span>{needsCount === 1 ? "Needs you" : "Need you"}</span>
      </Capsule>
      <Capsule to="/inventory">
        <DomainDot domain="pantry" />
        <Figure
          value={
            pantryRead ? formatCompactCurrency(pantryRead.total) : undefined
          }
        />
        <span>
          {pantryRead
            ? `in ${formatCount(pantryRead.locations.length)} ${pantryRead.locations.length === 1 ? "location" : "locations"}`
            : "pantry"}
        </span>
        {pantryRead ? (
          <span className="sr-only">, recorded pantry value</span>
        ) : null}
      </Capsule>
      <Capsule to="/finance/expenses">
        <DomainDot domain="finance" />
        <Figure
          value={spendRead ? formatCompactCurrency(monthNet) : undefined}
        />
        <span>
          {month ? formatCalendarDay(`${month}-01`, "monthShort") : "Month"}{" "}
          spend
        </span>
        {spendRead ? <span className="sr-only">, recorded so far</span> : null}
      </Capsule>
      <Capsule to="/work">
        <RunningPulse active={Boolean(hydrated && running)} />
        <Figure
          value={
            hydrated && running !== undefined ? formatCount(running) : undefined
          }
          className={running ? "text-running" : undefined}
        />
        <span>
          active<span className="sr-only"> jobs</span>
        </span>
        {handled !== undefined ? (
          <>
            <span aria-hidden="true" className="text-muted-foreground">
              ·
            </span>
            <span className="sr-only">,</span>
            <span className="font-mono font-semibold text-foreground-strong tabular-nums">
              {formatCount(handled)}
            </span>
            <span>handled</span>
          </>
        ) : null}
      </Capsule>
    </ul>
  );
}
