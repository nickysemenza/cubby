import type {
  BackgroundGoalAccount,
  BackgroundGoalEntry,
  BackgroundGoalSource,
  RunsByHourBucket,
} from "@cubby/schemas/background-overview";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { InsightsIcon } from "~/ui/icons/insights.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Input } from "~/ui/primitives/input";

import { GoalProgressCell, GoalStateBadge } from "./goal-progress";
import { RunsByHourStrip } from "./runs-by-hour-strip";

type GoalFilter = "all" | "running" | "stuck" | "waiting" | "done" | "unknown";

type LedgerRow =
  | { kind: "goal"; key: string; goal: BackgroundGoalEntry; isOpen: boolean }
  | { kind: "overlap"; key: string; note: string }
  | {
      kind: "source";
      key: string;
      source: BackgroundGoalSource;
      isOpen: boolean;
    }
  | {
      kind: "account";
      key: string;
      account: BackgroundGoalAccount;
      selected: boolean;
    }
  | {
      kind: "truncated";
      key: string;
      shown: number;
      total: number;
    };

function matchesFilter(goal: BackgroundGoalEntry, filter: GoalFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "running":
      return goal.state === "running";
    case "stuck":
      return goal.state === "failed" || goal.state === "paused";
    case "waiting":
      return goal.state === "waiting" || goal.state === "off";
    case "done":
      // Unknown goals must never appear under Caught up.
      return goal.state === "done";
    case "unknown":
      return goal.state === "unknown";
  }
}

function accountMatchesQuery(
  account: BackgroundGoalAccount,
  needle: string,
): boolean {
  return `${account.label} ${account.stateLabel} ${account.reason} ${account.blocker ?? ""} ${account.progress.label}`
    .toLowerCase()
    .includes(needle);
}

function sourceMatchesQuery(
  source: BackgroundGoalSource,
  needle: string,
): boolean {
  if (
    `${source.label} ${source.stateLabel} ${source.reason} ${source.blocker ?? ""} ${source.progress.label}`
      .toLowerCase()
      .includes(needle)
  ) {
    return true;
  }
  return source.accounts.some((account) =>
    accountMatchesQuery(account, needle),
  );
}

function goalMatchesQuery(goal: BackgroundGoalEntry, needle: string): boolean {
  if (
    `${goal.label} ${goal.target} ${goal.stateLabel} ${goal.reason} ${goal.nextItemRule} ${goal.schedule ?? ""} ${goal.blocker?.summary ?? ""} ${goal.progress.label}`
      .toLowerCase()
      .includes(needle)
  ) {
    return true;
  }
  return goal.sources.some((source) => sourceMatchesQuery(source, needle));
}

function formatNextAt(nextAt: string | null) {
  if (!nextAt) return null;
  return (
    <span
      className="font-mono text-2xs text-foreground tabular-nums"
      title={formatInstant(nextAt, "timestampExact")}
    >
      Next {formatInstant(nextAt, "monthDayTime")}
    </span>
  );
}

export function GoalLedger({
  goals,
  runsByHour,
  selectedAccountId,
  onSelectAccount,
  defaultExpandedGoalIds = [],
}: {
  goals: readonly BackgroundGoalEntry[];
  runsByHour: readonly RunsByHourBucket[];
  selectedAccountId: VendorAccountShortcode | null;
  onSelectAccount: (accountId: VendorAccountShortcode) => void;
  defaultExpandedGoalIds?: readonly string[];
}) {
  const [filter, setFilter] = useState<GoalFilter>("all");
  const [query, setQuery] = useState("");
  const [showRunsChart, setShowRunsChart] = useState(false);
  const [expandedGoals, setExpandedGoals] = useState<ReadonlySet<string>>(
    () => new Set(defaultExpandedGoalIds),
  );
  const [expandedSources, setExpandedSources] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const hasUnknown = useMemo(
    () => goals.some((goal) => goal.state === "unknown"),
    [goals],
  );
  const activeFilter: GoalFilter =
    filter === "unknown" && !hasUnknown ? "all" : filter;

  const counts = useMemo(() => {
    const out: Record<GoalFilter, number> = {
      all: goals.length,
      running: 0,
      stuck: 0,
      waiting: 0,
      done: 0,
      unknown: 0,
    };
    for (const goal of goals) {
      if (goal.state === "running") out.running += 1;
      else if (goal.state === "failed" || goal.state === "paused")
        out.stuck += 1;
      else if (goal.state === "waiting" || goal.state === "off")
        out.waiting += 1;
      else if (goal.state === "done") out.done += 1;
      else if (goal.state === "unknown") out.unknown += 1;
    }
    return out;
  }, [goals]);

  const needle = query.trim().toLowerCase();
  const visibleGoals = useMemo(
    () =>
      goals.filter(
        (goal) =>
          matchesFilter(goal, activeFilter) &&
          (!needle || goalMatchesQuery(goal, needle)),
      ),
    [goals, activeFilter, needle],
  );

  const expandableGoalIds = useMemo(
    () =>
      visibleGoals
        .filter((goal) => goal.sources.length > 0)
        .map((goal) => goal.id),
    [visibleGoals],
  );
  const allExpanded =
    expandableGoalIds.length > 0 &&
    expandableGoalIds.every((id) => expandedGoals.has(id));

  const toggleGoal = (goalId: string) => {
    setExpandedGoals((prev) => {
      const next = new Set(prev);
      if (next.has(goalId)) next.delete(goalId);
      else next.add(goalId);
      return next;
    });
  };

  const toggleSource = (sourceId: string) => {
    setExpandedSources((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  };

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedGoals(new Set());
      setExpandedSources(new Set());
      return;
    }
    setExpandedGoals(new Set(expandableGoalIds));
    const sourceIds: string[] = [];
    for (const goal of visibleGoals) {
      for (const source of goal.sources) {
        if (source.accounts.length > 0) sourceIds.push(source.id);
      }
    }
    setExpandedSources(new Set(sourceIds));
  };

  const ledgerRows = useMemo<readonly LedgerRow[]>(() => {
    const out: LedgerRow[] = [];
    for (const goal of visibleGoals) {
      const hasSources = goal.sources.length > 0;
      const isGoalOpen =
        hasSources && (expandedGoals.has(goal.id) || Boolean(needle));
      out.push({
        kind: "goal",
        key: `goal:${goal.id}`,
        goal,
        isOpen: isGoalOpen,
      });
      if (!isGoalOpen) continue;
      if (goal.overlapNote) {
        out.push({
          kind: "overlap",
          key: `overlap:${goal.id}`,
          note: goal.overlapNote,
        });
      }
      const matchingSources = goal.sources.filter(
        (source) =>
          !needle ||
          goalMatchesQuery({ ...goal, sources: [] }, needle) ||
          sourceMatchesQuery(source, needle),
      );
      for (const source of matchingSources) {
        const hasAccounts = source.accounts.length > 0;
        const isSourceOpen =
          hasAccounts && (expandedSources.has(source.id) || Boolean(needle));
        out.push({
          kind: "source",
          key: `source:${source.id}`,
          source,
          isOpen: isSourceOpen,
        });
        if (!isSourceOpen) continue;
        const matchingAccounts = needle
          ? source.accounts.filter((account) =>
              accountMatchesQuery(account, needle),
            )
          : source.accounts;
        const shownAccounts =
          matchingAccounts.length > 0 ? matchingAccounts : source.accounts;
        shownAccounts.forEach((account, idx) => {
          const accountId = account.vendorAccountId;
          out.push({
            kind: "account",
            key: `account:${source.id}:${accountId ?? account.vendorId ?? idx}`,
            account,
            selected: Boolean(accountId && selectedAccountId === accountId),
          });
        });
        if (source.accountsTruncated) {
          out.push({
            kind: "truncated",
            key: `truncated:${source.id}`,
            shown: source.accounts.length,
            total: source.accountsTotal,
          });
        }
      }
    }
    return out;
  }, [visibleGoals, expandedGoals, expandedSources, needle, selectedAccountId]);

  const columns: readonly StaticTableColumn<LedgerRow>[] = [
    {
      id: "goal",
      header: "Goal and target",
      width: "220px",
      headClassName: "bg-sheet border-r border-border",
      cellProps: (row) => {
        if (row.kind === "overlap") {
          return {
            colSpan: 5,
            className:
              "h-auto border-r-0 bg-well py-2 pl-8 text-2xs leading-4 whitespace-normal text-muted-foreground",
          };
        }
        if (row.kind === "truncated") {
          return {
            colSpan: 5,
            className:
              "h-auto border-r-0 bg-well/20 py-2 pl-12 font-mono text-2xs whitespace-normal text-muted-foreground tabular-nums",
          };
        }
        if (row.kind === "goal") {
          return {
            className:
              "h-auto border-r border-border bg-sheet py-2 align-top whitespace-normal",
          };
        }
        if (row.kind === "source") {
          return {
            className:
              "h-auto border-r border-border bg-sheet py-2 pl-6 align-top whitespace-normal",
          };
        }
        return {
          className: cn(
            "h-auto border-r border-border bg-sheet py-2 pl-12 align-top whitespace-normal",
            row.selected && "bg-selection-surface",
          ),
        };
      },
      cell: (row) => {
        if (row.kind === "overlap") return row.note;
        if (row.kind === "truncated") {
          return `Showing ${formatCount(row.shown)} of ${formatCount(row.total)} accounts`;
        }
        if (row.kind === "goal") {
          const { goal, isOpen } = row;
          const hasSources = goal.sources.length > 0;
          return (
            <div
              data-goal-id={goal.id}
              data-goal-state={goal.state}
              className="flex items-start gap-2"
            >
              {hasSources ? (
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-label={`${isOpen ? "Collapse" : "Expand"} ${goal.label}`}
                  onClick={() => toggleGoal(goal.id)}
                  className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-chip text-muted-foreground hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:relative max-md:after:absolute max-md:after:-inset-2.5"
                >
                  {isOpen ? (
                    <ChevronDownIcon aria-hidden className="size-3.5" />
                  ) : (
                    <ChevronRightIcon aria-hidden className="size-3.5" />
                  )}
                </button>
              ) : (
                <span
                  aria-hidden
                  className="mt-0.5 inline-block size-5 shrink-0"
                />
              )}
              <div className="min-w-0 flex-1">
                {hasSources ? (
                  <button
                    type="button"
                    onClick={() => toggleGoal(goal.id)}
                    className="text-left text-sm leading-5 font-semibold text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {goal.label}
                  </button>
                ) : (
                  <span className="block text-sm leading-5 font-semibold text-foreground">
                    {goal.label}
                  </span>
                )}
                <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
                  {goal.target}
                </p>
              </div>
            </div>
          );
        }
        if (row.kind === "source") {
          const { source, isOpen } = row;
          const hasAccounts = source.accounts.length > 0;
          return (
            <div data-source-id={source.id} className="flex items-start gap-2">
              {hasAccounts ? (
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-label={`${isOpen ? "Collapse" : "Expand"} ${source.label}`}
                  onClick={() => toggleSource(source.id)}
                  className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-chip text-muted-foreground hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:relative max-md:after:absolute max-md:after:-inset-2.5"
                >
                  {isOpen ? (
                    <ChevronDownIcon aria-hidden className="size-3.5" />
                  ) : (
                    <ChevronRightIcon aria-hidden className="size-3.5" />
                  )}
                </button>
              ) : (
                <span
                  aria-hidden
                  className="mt-0.5 inline-block size-5 shrink-0"
                />
              )}
              <div className="min-w-0 flex-1">
                {hasAccounts ? (
                  <button
                    type="button"
                    onClick={() => toggleSource(source.id)}
                    className="text-left text-xs leading-4 font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {source.label}
                  </button>
                ) : (
                  <span className="block text-xs leading-4 font-medium text-foreground">
                    {source.label}
                  </span>
                )}
                {source.accountsTotal > 0 ? (
                  <span className="block font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCount(source.accountsTotal)}{" "}
                    {source.accountsTotal === 1 ? "account" : "accounts"}
                  </span>
                ) : null}
              </div>
            </div>
          );
        }
        const { account, selected } = row;
        const accountId = account.vendorAccountId;
        return (
          <div className="flex flex-wrap items-center gap-2">
            {accountId ? (
              <button
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectAccount(accountId)}
                className="rounded-chip text-left text-xs leading-4 font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:inline-flex max-md:min-h-11 max-md:items-center"
              >
                {account.label}
              </button>
            ) : (
              <span className="text-xs leading-4 font-medium text-foreground">
                {account.label}
              </span>
            )}
            {account.countsShared ? (
              <Badge variant="outline" size="xs">
                Shared
              </Badge>
            ) : null}
          </div>
        );
      },
    },
    {
      id: "progress",
      header: "Progress",
      width: "210px",
      cellProps: (row) =>
        row.kind === "overlap" || row.kind === "truncated"
          ? null
          : { className: "h-auto py-2 align-top whitespace-normal" },
      cell: (row) => {
        if (row.kind === "goal") {
          const { goal } = row;
          return (
            <div className="flex flex-col gap-2">
              <GoalProgressCell progress={goal.progress} state={goal.state} />
              {goal.secondaryMeasure ? (
                <div className="border-t border-hairline-soft pt-1">
                  <span className="block text-2xs text-muted-foreground">
                    {goal.secondaryMeasure.label}
                  </span>
                  <GoalProgressCell
                    progress={goal.secondaryMeasure.progress}
                    compact
                  />
                </div>
              ) : null}
            </div>
          );
        }
        if (row.kind === "source") {
          return (
            <GoalProgressCell
              progress={row.source.progress}
              state={row.source.state}
              compact
            />
          );
        }
        if (row.kind === "account") {
          return (
            <GoalProgressCell
              progress={row.account.progress}
              state={row.account.state}
              compact
            />
          );
        }
        return null;
      },
    },
    {
      id: "now",
      header: "Happening now",
      width: "240px",
      cellProps: (row) =>
        row.kind === "overlap" || row.kind === "truncated"
          ? null
          : { className: "h-auto py-2 align-top whitespace-normal" },
      cell: (row) => {
        if (row.kind === "goal") {
          return (
            <div className="flex flex-col gap-1">
              <div>
                <GoalStateBadge
                  state={row.goal.state}
                  label={row.goal.stateLabel}
                />
              </div>
              <p className="text-xs leading-4 text-foreground-secondary">
                {row.goal.reason}
              </p>
            </div>
          );
        }
        if (row.kind === "source") {
          return (
            <div className="flex flex-col gap-1">
              <div>
                <GoalStateBadge
                  state={row.source.state}
                  label={row.source.stateLabel}
                />
              </div>
              <p className="text-2xs leading-4 text-foreground-secondary">
                {row.source.reason}
              </p>
            </div>
          );
        }
        if (row.kind === "account") {
          return (
            <div className="flex flex-col gap-1">
              <div>
                <GoalStateBadge
                  state={row.account.state}
                  label={row.account.stateLabel}
                />
              </div>
              <p className="text-2xs leading-4 text-foreground-secondary">
                {row.account.reason}
              </p>
            </div>
          );
        }
        return null;
      },
    },
    {
      id: "next",
      header: "Next and rule",
      width: "230px",
      cellProps: (row) =>
        row.kind === "overlap" || row.kind === "truncated"
          ? null
          : { className: "h-auto py-2 align-top whitespace-normal" },
      cell: (row) => {
        if (row.kind === "goal") {
          return (
            <div className="flex flex-col gap-1">
              {formatNextAt(row.goal.nextAt)}
              {row.goal.schedule ? (
                <span className="text-2xs font-medium text-foreground-secondary">
                  {row.goal.schedule}
                </span>
              ) : null}
              <p className="text-2xs leading-4 text-muted-foreground">
                {row.goal.nextItemRule}
              </p>
            </div>
          );
        }
        if (row.kind === "source") {
          return (
            formatNextAt(row.source.nextAt) ?? (
              <span className="text-2xs text-muted-foreground">—</span>
            )
          );
        }
        if (row.kind === "account") {
          return <span className="text-2xs text-muted-foreground">—</span>;
        }
        return null;
      },
    },
    {
      id: "blocker",
      header: "Blocker",
      width: "180px",
      cellProps: (row) =>
        row.kind === "overlap" || row.kind === "truncated"
          ? null
          : { className: "h-auto py-2 align-top whitespace-normal" },
      cell: (row) => {
        if (row.kind === "goal") {
          const { blocker } = row.goal;
          if (!blocker) {
            return <span className="text-xs text-muted-foreground">—</span>;
          }
          return (
            <div className="flex flex-col gap-0.5">
              <span
                className={cn(
                  "text-xs leading-4 font-medium",
                  blocker.actor === "chrome"
                    ? "text-destructive"
                    : blocker.actor === "provider" || blocker.actor === "member"
                      ? "text-warning-ink"
                      : "text-foreground-secondary",
                )}
              >
                {blocker.summary}
              </span>
              {blocker.untilLabel ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {blocker.untilLabel}
                </span>
              ) : blocker.untilAt ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  Until {formatInstant(blocker.untilAt, "monthDayTime")}
                </span>
              ) : null}
            </div>
          );
        }
        if (row.kind === "source") {
          return row.source.blocker ? (
            <span className="text-2xs leading-4 text-foreground-secondary">
              {row.source.blocker}
            </span>
          ) : (
            <span className="text-2xs text-muted-foreground">—</span>
          );
        }
        if (row.kind === "account") {
          return row.account.blocker ? (
            <span className="text-2xs leading-4 text-foreground-secondary">
              {row.account.blocker}
            </span>
          ) : (
            <span className="text-2xs text-muted-foreground">—</span>
          );
        }
        return null;
      },
    },
  ];

  const filterChips: readonly { id: GoalFilter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "running", label: "Running" },
    { id: "stuck", label: "Stuck" },
    { id: "waiting", label: "Waiting" },
    { id: "done", label: "Caught up" },
    ...(hasUnknown ? [{ id: "unknown" as const, label: "Unknown" }] : []),
  ];

  const runsTotal = useMemo(
    () => runsByHour.reduce((sum, bucket) => sum + bucket.count, 0),
    [runsByHour],
  );

  return (
    <section aria-label="Goals" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <fieldset
          aria-label="Filter goals by state"
          className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
        >
          {filterChips.map((chip) => {
            const pressed = activeFilter === chip.id;
            return (
              <Button
                key={chip.id}
                type="button"
                size="sm"
                mobileSize="touch"
                variant={pressed ? "outline" : "ghost"}
                aria-pressed={pressed}
                onClick={() => setFilter(chip.id)}
                className={cn(
                  "gap-1.5",
                  pressed && "bg-sheet font-medium text-foreground",
                )}
              >
                <span>{chip.label}</span>
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatCount(counts[chip.id])}
                </span>
              </Button>
            );
          })}
        </fieldset>

        <div className="flex flex-wrap items-center gap-2 max-md:w-full">
          {runsByHour.length > 0 ? (
            <Button
              type="button"
              size="sm"
              mobileSize="touch"
              variant={showRunsChart ? "secondary" : "outline"}
              aria-expanded={showRunsChart}
              aria-controls="background-runs-by-hour"
              onClick={() => setShowRunsChart((prev) => !prev)}
            >
              <InsightsIcon aria-hidden className="size-3.5" />
              <span>24h pace</span>
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(runsTotal)}
              </span>
            </Button>
          ) : null}

          {expandableGoalIds.length > 0 ? (
            <Button
              type="button"
              size="sm"
              mobileSize="touch"
              variant="outline"
              onClick={toggleExpandAll}
            >
              {allExpanded ? "Collapse all" : "Expand all"}
            </Button>
          ) : null}

          <div className="relative flex min-w-0 flex-auto basis-44 items-center sm:w-56 sm:flex-none">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter goals, sources, accounts…"
              aria-label="Filter goals, sources, or accounts"
              className="h-7 pl-8 text-xs max-md:h-11"
            />
          </div>
        </div>
      </div>

      {showRunsChart ? (
        <div id="background-runs-by-hour">
          <RunsByHourStrip buckets={runsByHour} />
        </div>
      ) : null}

      <div className="overflow-hidden rounded-sheet bg-sheet shadow-sheet">
        <StaticTable
          aria-label="Background work goals"
          rows={ledgerRows}
          columns={columns}
          rowKey={(row) => row.key}
          stickyFirstColumn
          layout="fixed"
          className="min-w-4xl"
          rowClassName={(row) => {
            if (row.kind === "overlap") return "bg-well hover:bg-well";
            if (row.kind === "truncated") return "bg-well/20 hover:bg-well/20";
            if (row.kind === "source") return "bg-well/40 align-top";
            if (row.kind === "account") {
              return cn(
                "bg-well/20 align-top",
                row.selected && "bg-selection-surface",
              );
            }
            return "align-top";
          }}
          emptyMessage={
            <EmptyState size="inline">
              No goals match the current filter.
            </EmptyState>
          }
        />
      </div>
    </section>
  );
}
