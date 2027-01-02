import type {
  RankingCoverageStatsOut,
  RankingLeaderboardEntryOut,
  RankingLeaderboardOut,
  rankingLeaderboardInput,
} from "@cubby/schemas/ranking";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import type { z } from "zod";

import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { formatCompactRelative, formatPlainDate } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { NoneValue } from "~/ui/primitives/none-value";
import { SortableHead, type SortState } from "~/ui/primitives/sortable-head";
import { Spinner } from "~/ui/primitives/spinner";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- interactive sortable leaderboard headers
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  averageComparisons,
  formatRecord,
  formatStars,
  formatTheta,
  type LeaderboardSortKey,
  nextSort,
  RANKING_BROWSE,
  RANKING_ITEM_LABEL,
  sortLeaderboard,
} from "./ranking-format";
import { MovementPill, TargetCell } from "./ranking-table-parts";

function CoverageStats({
  stats,
  entries,
}: {
  stats: RankingCoverageStatsOut;
  entries: readonly { comparisons: number }[];
}) {
  return (
    <KeyNumbers
      layout="strip"
      label="Ranking coverage"
      items={[
        { id: "items", label: "Items", value: formatCount(stats.totalItems) },
        {
          id: "compared",
          label: "Compared",
          value: formatCount(stats.totalItems - stats.uncomparedCount),
          context: `${formatPercent(stats.coverageRatio, { maximumFractionDigits: 0 })} covered`,
        },
        {
          id: "comparisons",
          label: "Active comparisons",
          value: formatCount(stats.activeComparisons),
          context:
            stats.skips > 0 ? `${formatCount(stats.skips)} skipped` : undefined,
        },
        {
          id: "average",
          label: "Avg per item",
          value: formatCount(averageComparisons(entries), 1),
          context: `target ${formatCount(stats.targetComparisonsPerItem)}`,
        },
      ]}
    />
  );
}

function StarsCell({ entry }: { entry: RankingLeaderboardEntryOut }) {
  const shown = entry.displayStars ?? entry.stars;
  if (shown === null) return <NoneValue />;
  const displayed = formatStars(shown);
  const raw = entry.stars === null ? null : formatStars(entry.stars);
  const beforeRecency = raw !== displayed ? raw : null;
  const content = (
    <span className="inline-flex flex-col items-end leading-tight">
      <span className="font-medium text-foreground">{displayed}★</span>
      {beforeRecency !== null ? (
        <span className="text-2xs text-muted-foreground">
          raw {beforeRecency}
        </span>
      ) : null}
    </span>
  );
  if (beforeRecency === null) return content;
  return (
    <LazyTooltip content={`${beforeRecency}★ before recency`}>
      <button
        type="button"
        className="inline-flex cursor-default rounded-chip text-right outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {content}
      </button>
    </LazyTooltip>
  );
}

function LeaderboardTable({
  data,
  itemLabel,
  sort,
  onSort,
}: {
  data: RankingLeaderboardOut;
  itemLabel?: string;
  sort: SortState<LeaderboardSortKey>;
  onSort: (key: LeaderboardSortKey) => void;
}) {
  const shows = data.scope === "outing_sets:shows";
  const rows = sortLeaderboard(data.entries, sort);
  return (
    <Table aria-label="Leaderboard">
      <TableHeader>
        <TableRow>
          <SortableHead
            column="rank"
            label="Rank"
            sort={sort}
            onSort={onSort}
            className="sticky left-0 z-20 border-r border-hairline-soft bg-card"
          />
          <TableHead>Move</TableHead>
          <TableHead>{itemLabel ?? RANKING_ITEM_LABEL[data.scope]}</TableHead>
          {shows ? (
            <>
              <SortableHead
                column="date"
                label="Date"
                sort={sort}
                onSort={onSort}
              />
              <SortableHead
                column="stars"
                label="Stars"
                sort={sort}
                onSort={onSort}
                align="end"
              />
            </>
          ) : null}
          <SortableHead
            column="theta"
            label="Strength"
            sort={sort}
            onSort={onSort}
            align="end"
          />
          <SortableHead
            column="comparisons"
            label="Compared"
            sort={sort}
            onSort={onSort}
            align="end"
          />
          <SortableHead
            column="wins"
            label="W–L–D"
            sort={sort}
            onSort={onSort}
            align="end"
          />
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((entry) => (
          <TableRow key={entry.target.id}>
            <TableCell className="sticky left-0 z-10 border-r border-hairline-soft bg-card font-medium text-foreground">
              {formatCount(entry.rank)}
            </TableCell>
            <TableCell>
              <MovementPill movement={entry.movement} />
            </TableCell>
            <TableCell className="max-w-96 whitespace-normal">
              <TargetCell target={entry.target} />
            </TableCell>
            {shows ? (
              <>
                <TableCell className="text-muted-foreground">
                  {entry.target.date ? (
                    formatPlainDate(entry.target.date)
                  ) : (
                    <NoneValue />
                  )}
                </TableCell>
                <TableCell className="text-right">
                  <StarsCell entry={entry} />
                </TableCell>
              </>
            ) : null}
            <TableCell className="text-right font-mono text-2xs">
              {formatTheta(entry.theta, entry.se)}
            </TableCell>
            <TableCell className="text-right">
              {formatCount(entry.comparisons)}
            </TableCell>
            <TableCell className="text-right">{formatRecord(entry)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function RecentComparisons({
  comparisons,
  canUndo,
}: {
  comparisons: RankingLeaderboardOut["recentComparisons"];
  canUndo: boolean;
}) {
  const undo = useMutation(ranking.undoComparison.mutationOptions());
  const pendingComparisonId = undo.isPending
    ? undo.variables?.comparisonId
    : undefined;
  if (comparisons.length === 0)
    return <EmptyState size="inline">No comparisons yet.</EmptyState>;
  return (
    <ul className="flex flex-col" aria-label="Recent comparisons">
      {comparisons.map((comparison) => {
        const winner =
          comparison.outcome === "a"
            ? comparison.targetALabel
            : comparison.outcome === "b"
              ? comparison.targetBLabel
              : null;
        const loser =
          comparison.outcome === "a"
            ? comparison.targetBLabel
            : comparison.targetALabel;
        return (
          <li
            key={comparison.id}
            className="flex min-h-(--table-row-height) items-center gap-2 border-b border-hairline-soft py-1 text-xs"
          >
            <span className="min-w-0 flex-1 truncate">
              {winner ? (
                <>
                  <span className="font-medium text-foreground">{winner}</span>
                  <span className="text-muted-foreground"> over </span>
                  <span>{loser}</span>
                </>
              ) : (
                <>
                  <span>{comparison.targetALabel}</span>
                  <span className="text-muted-foreground">
                    {comparison.outcome === "draw" ? " drew with " : " vs "}
                  </span>
                  <span>{comparison.targetBLabel}</span>
                  {comparison.outcome === "skip" ? (
                    <span className="text-muted-foreground"> · skipped</span>
                  ) : null}
                </>
              )}
            </span>
            {comparison.isRecheck ? (
              <Badge variant="info" size="sm">
                Recheck
              </Badge>
            ) : null}
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
              {formatCompactRelative(comparison.createdAt)}
            </span>
            {canUndo ? (
              <Button
                variant="ghost"
                size="xs"
                disabled={undo.isPending}
                aria-label={`Undo ${comparison.targetALabel} vs ${comparison.targetBLabel}`}
                onClick={() => undo.mutate({ comparisonId: comparison.id })}
              >
                {pendingComparisonId === comparison.id ? (
                  <>
                    <Spinner size="sm" />
                    Undoing…
                  </>
                ) : (
                  <>
                    <UndoIcon aria-hidden />
                    Undo
                  </>
                )}
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A member's fitted leaderboard for one scope. `readOnly` is another member's
 * board: it shows their standings but offers no undo.
 */
export function RankingLeaderboard({
  input,
  readOnly,
  itemLabel,
  emptyAction,
}: {
  input: z.input<typeof rankingLeaderboardInput>;
  readOnly: boolean;
  /** What the category calls its Products; defaults to the scope's noun. */
  itemLabel?: string;
  emptyAction?: ReactNode;
}) {
  const [sort, setSort] = useState<SortState<LeaderboardSortKey>>({
    key: "rank",
    direction: "asc",
  });
  const query = useQuery({
    ...ranking.leaderboard.queryOptions(input),
    placeholderData: keepPreviousData,
  });
  if (query.isPending)
    return <ListLoadingSkeleton count={6} label="Loading leaderboard…" />;
  if (query.isError)
    return <QueryError query={query} title="the leaderboard" />;
  const { data } = query;
  const browse = RANKING_BROWSE[data.scope];
  return (
    <Stack gap="md">
      <CoverageStats stats={data.stats} entries={data.entries} />
      <Section
        headingAs="h2"
        title="Leaderboard"
        count={formatCount(data.entries.length)}
        ruled
      >
        {data.entries.length === 0 ? (
          <EmptyState
            size="inline"
            action={
              emptyAction ?? (
                <Button
                  variant="outline"
                  size="sm"
                  nativeButton={false}
                  render={<Link to={browse.to} />}
                >
                  {browse.label}
                </Button>
              )
            }
          >
            Nothing is ranked yet.
          </EmptyState>
        ) : (
          <LeaderboardTable
            data={data}
            itemLabel={itemLabel}
            sort={sort}
            onSort={(key) => setSort((current) => nextSort(current, key))}
          />
        )}
      </Section>
      <Section
        headingAs="h2"
        title="Recent comparisons"
        count={formatCount(data.recentComparisons.length)}
        ruled
      >
        <RecentComparisons
          comparisons={data.recentComparisons}
          canUndo={!readOnly}
        />
      </Section>
    </Stack>
  );
}
