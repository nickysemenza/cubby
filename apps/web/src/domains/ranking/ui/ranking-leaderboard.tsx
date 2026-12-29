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

import { EntityRefLink } from "~/entity/components/entity-ref-link";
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
import { SortableHead, type SortState } from "~/ui/primitives/sortable-head";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- interactive sortable leaderboard headers
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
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
  recencyShifted,
  sortLeaderboard,
  targetImage,
} from "./ranking-format";
import { MovementPill } from "./ranking-table-parts";

/** Coverage strip shared by the member leaderboard and the arena. */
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

/** One leaderboard target: its link, plus the outing and venue a show carries. */
function TargetCell({ entry }: { entry: RankingLeaderboardEntryOut }) {
  const { target } = entry;
  // Shows carry "Outing · Place"; the date has its own column.
  const detail = target.subtitle;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 py-1">
      <span className="min-w-0 truncate">
        {target.entityRef ? (
          <EntityRefLink
            entity={target.entityKind}
            id={target.entityRef}
            name={target.label}
            displayImage={targetImage(target)}
          />
        ) : (
          <span className="font-medium text-foreground">{target.label}</span>
        )}
      </span>
      {detail ? (
        <span className="truncate text-2xs text-muted-foreground">
          {detail}
        </span>
      ) : null}
    </div>
  );
}

function StarsCell({ entry }: { entry: RankingLeaderboardEntryOut }) {
  const shown = entry.displayStars ?? entry.stars;
  if (shown === null) return <span className="text-muted-foreground">—</span>;
  const shifted = recencyShifted(entry);
  return (
    <span
      className="inline-flex flex-col items-end leading-tight"
      title={
        shifted && entry.stars !== null
          ? `${formatStars(entry.stars)}★ before recency`
          : undefined
      }
    >
      <span className="font-medium text-foreground">{formatStars(shown)}★</span>
      {shifted && entry.stars !== null ? (
        <span className="text-2xs text-muted-foreground">
          raw {formatStars(entry.stars)}
        </span>
      ) : null}
    </span>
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
            <TableCell className="font-medium text-foreground">
              {formatCount(entry.rank)}
            </TableCell>
            <TableCell>
              <MovementPill movement={entry.movement} />
            </TableCell>
            <TableCell className="max-w-96 whitespace-normal">
              <TargetCell entry={entry} />
            </TableCell>
            {shows ? (
              <>
                <TableCell className="text-muted-foreground">
                  {entry.target.date ? formatPlainDate(entry.target.date) : "—"}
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
                <UndoIcon aria-hidden />
                Undo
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
            action={emptyAction ?? <Link to={browse.to}>{browse.label}</Link>}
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
