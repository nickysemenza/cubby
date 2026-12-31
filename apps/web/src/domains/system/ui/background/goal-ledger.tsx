import type {
  ActiveWorkRun,
  BackgroundGoalAccount,
  BackgroundGoalEntry,
  BackgroundGoalSource,
  BackgroundGoalTrend,
  BackgroundRecentEvent,
  RunsByHourBucket,
} from "@cubby/schemas/background-overview";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  formatCalendarDay,
  formatCompactRelative,
  formatInstant,
} from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { InsightsIcon } from "~/ui/icons/insights.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Input } from "~/ui/primitives/input";
import type { SortState } from "~/ui/primitives/sortable-head";

import { GoalProgressCell, GoalStateBadge } from "./goal-progress";
import {
  defaultSortForKind,
  FallbackSourcesTable,
  MeasuredSourceSection,
  SortMailGoalTable,
} from "./goal-section-table";
import {
  type GoalTableSortColumn,
  isNeedsYouGoal,
  isSortMailGoal,
  latestEventForGoal,
  type SortMailColumn,
  sourceAccountsTableKind,
} from "./goal-table-model";
import { RunsByHourStrip } from "./runs-by-hour-strip";

type GoalFilter =
  | "all"
  | "running"
  | "stuck"
  | "needsYou"
  | "waiting"
  | "done"
  | "unknown";

const MAX_ACTIVE_RUN_LINES = 2;

function matchesFilter(goal: BackgroundGoalEntry, filter: GoalFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "running":
      return goal.state === "running";
    case "stuck":
      return goal.state === "failed" || goal.state === "paused";
    case "needsYou":
      return isNeedsYouGoal(goal);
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

function sourceOwnMatchesQuery(
  source: BackgroundGoalSource,
  needle: string,
): boolean {
  return `${source.label} ${source.stateLabel} ${source.reason} ${source.blocker ?? ""} ${source.progress.label}`
    .toLowerCase()
    .includes(needle);
}

function sourceMatchesQuery(
  source: BackgroundGoalSource,
  needle: string,
): boolean {
  if (sourceOwnMatchesQuery(source, needle)) return true;
  return source.accounts.some((account) =>
    accountMatchesQuery(account, needle),
  );
}

function goalOwnMatchesQuery(
  goal: BackgroundGoalEntry,
  needle: string,
): boolean {
  return `${goal.label} ${goal.target} ${goal.stateLabel} ${goal.reason} ${goal.nextItemRule} ${goal.schedule ?? ""} ${goal.blocker?.summary ?? ""} ${goal.progress.label}`
    .toLowerCase()
    .includes(needle);
}

function goalMatchesQuery(goal: BackgroundGoalEntry, needle: string): boolean {
  if (goalOwnMatchesQuery(goal, needle)) return true;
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

function GoalTrendLine({ trend }: { trend: BackgroundGoalTrend }) {
  const delta =
    trend.doneChange > 0
      ? `+${formatCount(trend.doneChange)}`
      : formatCount(trend.doneChange);
  return (
    <p className="font-mono text-2xs leading-4 text-muted-foreground tabular-nums">
      <span>
        {delta} since {formatCalendarDay(trend.sinceDay, "monthDay")}
      </span>
      {trend.estimatedFinishDay ? (
        <span>
          {" · "}about {formatCalendarDay(trend.estimatedFinishDay, "monthDay")}{" "}
          at this pace
        </span>
      ) : null}
    </p>
  );
}

function ActiveRunsSummary({
  goalLabel,
  items,
  now,
}: {
  goalLabel: string;
  items: readonly ActiveWorkRun[];
  now: number | undefined;
}) {
  if (items.length === 0) return null;
  const shown = items.slice(0, MAX_ACTIVE_RUN_LINES);
  const extra = items.length - shown.length;

  return (
    <RecordPillHost host="prose">
      <ul
        aria-label={`Active runs for ${goalLabel}`}
        className="mt-1 flex min-w-0 flex-col gap-1 border-t border-hairline-soft pt-1"
      >
        {shown.map((item) => (
          <li
            key={item.runId}
            className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs leading-4"
          >
            <div className="flex max-w-full min-w-0 items-center">
              <EntityRefLink entity="run" id={item.runId} name={item.subject} />
            </div>
            {item.stalled ? (
              <Badge variant="warning" size="xs">
                Stalled
              </Badge>
            ) : null}
            {item.reason ? (
              <span className="min-w-0 truncate text-muted-foreground">
                {item.reason}
              </span>
            ) : null}
            {item.startedAt ? (
              <span
                className="shrink-0 font-mono text-muted-foreground tabular-nums"
                title={formatInstant(item.startedAt, "timestampExact")}
              >
                {now === undefined
                  ? formatInstant(item.startedAt, "clock")
                  : formatCompactRelative(item.startedAt, now)}
              </span>
            ) : null}
          </li>
        ))}
        {extra > 0 ? (
          <li>
            <Link
              to="/system/runs"
              className="rounded-chip text-2xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              +{formatCount(extra)} more
            </Link>
          </li>
        ) : null}
      </ul>
    </RecordPillHost>
  );
}

function LatestEventStrip({
  event,
  now,
  onOpen,
}: {
  event: BackgroundRecentEvent;
  now: number | undefined;
  onOpen: (eventId: string) => void;
}) {
  const outcome = event.outcome ?? event.error;
  const when =
    now === undefined
      ? formatInstant(event.at, "dateShortTime")
      : formatCompactRelative(event.at, now);

  return (
    <div className="flex min-w-0 items-center">
      <button
        type="button"
        onClick={() => onOpen(event.id)}
        className="group flex max-w-full min-w-0 items-baseline gap-1.5 rounded-chip px-1 py-0.5 text-left text-xs text-muted-foreground hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 max-md:items-center pointer-coarse:min-h-11 pointer-coarse:items-center"
      >
        <span className="shrink-0 font-medium text-foreground-secondary">
          Latest:
        </span>
        <span className="min-w-0 truncate">
          <span className="font-medium text-foreground group-hover:text-link group-hover:underline">
            {event.subject}
          </span>
          {outcome ? (
            <span className="text-foreground-secondary"> · {outcome}</span>
          ) : null}
          <span
            className="font-mono text-2xs text-muted-foreground tabular-nums"
            title={formatInstant(event.at, "timestampExact")}
          >
            {" · "}
            {when}
          </span>
        </span>
      </button>
    </div>
  );
}

const GOAL_GRID_COLS =
  "md:grid md:grid-cols-[minmax(13rem,1.25fr)_minmax(12rem,1.15fr)_minmax(14rem,1.35fr)_minmax(12rem,1.1fr)_minmax(10rem,0.95fr)] md:items-start md:gap-4";

export function GoalLedger({
  goals,
  runsByHour,
  activeItems = [],
  recentEvents = [],
  selectedAccountId,
  onSelectAccount,
  onOpenWhyEvent,
  defaultExpandedGoalIds = [],
}: {
  goals: readonly BackgroundGoalEntry[];
  runsByHour: readonly RunsByHourBucket[];
  activeItems?: readonly ActiveWorkRun[];
  recentEvents?: readonly BackgroundRecentEvent[];
  selectedAccountId: VendorAccountShortcode | null;
  onSelectAccount: (accountId: VendorAccountShortcode) => void;
  onOpenWhyEvent?: (eventId: string) => void;
  defaultExpandedGoalIds?: readonly string[];
}) {
  const now = useDisplayNow();
  const [filter, setFilter] = useState<GoalFilter>("all");
  const [query, setQuery] = useState("");
  const [showRunsChart, setShowRunsChart] = useState(false);
  const [expandedGoals, setExpandedGoals] = useState<ReadonlySet<string>>(
    () => new Set(defaultExpandedGoalIds),
  );
  const [collapsedSources, setCollapsedSources] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [sortByTable, setSortByTable] = useState<
    Record<string, SortState<GoalTableSortColumn>>
  >({});
  const [showAllTables, setShowAllTables] = useState<ReadonlySet<string>>(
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
      needsYou: 0,
      waiting: 0,
      done: 0,
      unknown: 0,
    };
    for (const goal of goals) {
      if (isNeedsYouGoal(goal)) out.needsYou += 1;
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

  const activeByGoal = useMemo(() => {
    const map = new Map<BackgroundGoalEntry["id"], ActiveWorkRun[]>();
    for (const item of activeItems) {
      const list = map.get(item.goalId) ?? [];
      list.push(item);
      map.set(item.goalId, list);
    }
    return map;
  }, [activeItems]);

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

  const toggleSourceCollapsed = (sourceId: string) => {
    setCollapsedSources((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  };

  const toggleShowAll = (tableKey: string) => {
    setShowAllTables((prev) => {
      const next = new Set(prev);
      if (next.has(tableKey)) next.delete(tableKey);
      else next.add(tableKey);
      return next;
    });
  };

  const setTableSort = (
    tableKey: string,
    next: SortState<GoalTableSortColumn>,
  ) => {
    setSortByTable((prev) => ({ ...prev, [tableKey]: next }));
  };

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedGoals(new Set());
      return;
    }
    setExpandedGoals(new Set(expandableGoalIds));
    setCollapsedSources(new Set());
  };

  const filterChips: readonly { id: GoalFilter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "running", label: "Running" },
    { id: "stuck", label: "Stuck" },
    { id: "needsYou", label: "Needs you" },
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

      <div
        data-testid="goal-ledger"
        className="overflow-hidden rounded-sheet bg-sheet shadow-sheet"
      >
        <div
          aria-hidden
          className={cn(
            "hidden border-b border-border px-3 py-1.5 text-2xs font-medium text-muted-foreground",
            GOAL_GRID_COLS,
          )}
        >
          <span>Goal and target</span>
          <span>Progress</span>
          <span>Happening now</span>
          <span>Next and rule</span>
          <span>Blocker</span>
        </div>

        {visibleGoals.length === 0 ? (
          <div className="px-4 py-4">
            <EmptyState size="inline">
              No goals match the current filter.
            </EmptyState>
          </div>
        ) : (
          <ul
            aria-label="Background work goals"
            className="divide-y divide-border"
          >
            {visibleGoals.map((goal) => {
              const hasSources = goal.sources.length > 0;
              const isOpen =
                hasSources && (expandedGoals.has(goal.id) || Boolean(needle));
              const goalActiveRuns =
                goal.state === "running"
                  ? (activeByGoal.get(goal.id) ?? [])
                  : [];
              const latestEvent = isOpen
                ? latestEventForGoal(recentEvents, goal.id)
                : null;
              const ownMatched = !needle || goalOwnMatchesQuery(goal, needle);
              const matchingSources = needle
                ? goal.sources.filter(
                    (source) =>
                      ownMatched || sourceMatchesQuery(source, needle),
                  )
                : goal.sources;
              const sortMail = isSortMailGoal(goal);
              const measuredSources = matchingSources.filter(
                (source) => sourceAccountsTableKind(source) !== null,
              );
              const fallbackSources = matchingSources.filter(
                (source) => sourceAccountsTableKind(source) === null,
              );

              return (
                <li
                  key={goal.id}
                  data-goal-id={goal.id}
                  data-goal-state={goal.state}
                  className="min-w-0"
                >
                  <div
                    className={cn(
                      "flex flex-col gap-2 px-3 py-2.5",
                      GOAL_GRID_COLS,
                    )}
                  >
                    {/* 1. Goal and target */}
                    <div className="flex min-w-0 items-start gap-2">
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
                            <ChevronRightIcon
                              aria-hidden
                              className="size-3.5"
                            />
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

                    {/* 2. Progress + trend + oldestWaitingAt */}
                    <div className="flex min-w-0 flex-col gap-1.5 pl-7 md:pl-0">
                      <GoalProgressCell
                        progress={goal.progress}
                        state={goal.state}
                      />
                      {goal.trend ? <GoalTrendLine trend={goal.trend} /> : null}
                      {goal.oldestWaitingAt ? (
                        <p
                          className="text-2xs leading-4 text-muted-foreground"
                          title={formatInstant(
                            goal.oldestWaitingAt,
                            "timestampExact",
                          )}
                        >
                          Oldest waiting email received{" "}
                          <span className="font-mono tabular-nums">
                            {formatInstant(goal.oldestWaitingAt, "dateShort")}
                          </span>
                        </p>
                      ) : null}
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

                    {/* 3. Happening now + active runs */}
                    <div className="flex min-w-0 flex-col gap-1 pl-7 md:pl-0">
                      <div>
                        <GoalStateBadge
                          state={goal.state}
                          label={goal.stateLabel}
                        />
                      </div>
                      <p className="text-xs leading-4 text-foreground-secondary">
                        {goal.reason}
                      </p>
                      <ActiveRunsSummary
                        goalLabel={goal.label}
                        items={goalActiveRuns}
                        now={now}
                      />
                    </div>

                    {/* 4. Next and rule */}
                    <div className="flex min-w-0 flex-col gap-1 pl-7 md:pl-0">
                      {formatNextAt(goal.nextAt)}
                      {goal.schedule ? (
                        <span className="text-2xs font-medium text-foreground-secondary">
                          {goal.schedule}
                        </span>
                      ) : null}
                      <p className="text-2xs leading-4 text-muted-foreground">
                        {goal.nextItemRule}
                      </p>
                    </div>

                    {/* 5. Blocker */}
                    <div className="flex min-w-0 flex-col gap-0.5 pl-7 md:pl-0">
                      {goal.blocker ? (
                        <>
                          <span
                            className={cn(
                              "text-xs leading-4 font-medium",
                              goal.blocker.actor === "chrome"
                                ? "text-destructive"
                                : goal.blocker.actor === "provider" ||
                                    goal.blocker.actor === "member"
                                  ? "text-warning-ink"
                                  : "text-foreground-secondary",
                            )}
                          >
                            {goal.blocker.summary}
                          </span>
                          {goal.blocker.untilLabel ? (
                            <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                              {goal.blocker.untilLabel}
                            </span>
                          ) : goal.blocker.untilAt ? (
                            <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                              Until{" "}
                              {formatInstant(
                                goal.blocker.untilAt,
                                "monthDayTime",
                              )}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-xs text-muted-foreground max-md:hidden">
                          —
                        </span>
                      )}
                    </div>
                  </div>

                  {isOpen ? (
                    <div className="flex min-w-0 flex-col gap-2.5 border-t border-border bg-well/25 px-3 py-2.5 sm:px-4">
                      {latestEvent && onOpenWhyEvent ? (
                        <LatestEventStrip
                          event={latestEvent}
                          now={now}
                          onOpen={onOpenWhyEvent}
                        />
                      ) : null}

                      {sortMail ? (
                        <SortMailGoalTable
                          goal={goal}
                          sources={matchingSources}
                          sort={
                            (sortByTable[goal.id] as
                              | SortState<SortMailColumn>
                              | undefined) ??
                            (defaultSortForKind(
                              "sort_mail",
                            ) as SortState<SortMailColumn>)
                          }
                          onSort={(next) => setTableSort(goal.id, next)}
                          expanded={showAllTables.has(goal.id)}
                          onToggleExpanded={() => toggleShowAll(goal.id)}
                        />
                      ) : (
                        <>
                          {measuredSources.map((source) => {
                            const kind = sourceAccountsTableKind(source)!;
                            const filteredAccounts = needle
                              ? source.accounts.filter((account) =>
                                  accountMatchesQuery(account, needle),
                                )
                              : source.accounts;
                            const accounts =
                              filteredAccounts.length > 0
                                ? filteredAccounts
                                : source.accounts;
                            const isSourceOpen =
                              !collapsedSources.has(source.id) ||
                              Boolean(needle);
                            return (
                              <MeasuredSourceSection
                                key={source.id}
                                goal={goal}
                                source={source}
                                accounts={accounts}
                                isOpen={isSourceOpen}
                                onToggleOpen={() =>
                                  toggleSourceCollapsed(source.id)
                                }
                                sort={
                                  sortByTable[source.id] ??
                                  defaultSortForKind(kind)
                                }
                                onSort={(next) => setTableSort(source.id, next)}
                                showAll={showAllTables.has(source.id)}
                                onToggleShowAll={() => toggleShowAll(source.id)}
                                selectedAccountId={selectedAccountId}
                                onSelectAccount={onSelectAccount}
                              />
                            );
                          })}

                          {fallbackSources.length > 0 ? (
                            <FallbackSourcesTable
                              goal={goal}
                              sources={fallbackSources}
                            />
                          ) : null}
                        </>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
