import { useState } from "react";

import {
  formatRecord,
  formatStars,
  formatTheta,
} from "~/domains/ranking/ui/ranking-format";
import { MovementPill } from "~/domains/ranking/ui/ranking-table-parts";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Badge } from "~/ui/primitives/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { PlotRankingsOutput } from "../../../../../../../packages/schemas/src/plot-rankings";
import { RankingBumpChart } from "./bump-chart";
import { HeadToHeadEvidenceMatrix } from "./evidence-matrix";

function evolutionTakeaway(data: PlotRankingsOutput): string {
  const { evolution } = data;
  if (evolution.coverage.sessionCount === 0) {
    return `No pairwise comparisons recorded yet for ${data.member.name}; rankings currently reflect initial priors only.`;
  }
  const topMover = evolution.movers[0];
  if (topMover) {
    const verb = topMover.movement > 0 ? "climbed" : "dropped";
    const places = Math.abs(topMover.movement);
    return `${topMover.target.label} ${verb} ${formatCount(places)} ${places === 1 ? "place" : "places"} to #${topMover.toRank} across ${formatCount(evolution.coverage.sessionCount)} comparison sessions.`;
  }
  const leader = evolution.tracks[0];
  return leader
    ? `${leader.target.label} leads #1 across ${formatCount(evolution.coverage.activeComparisons)} active comparisons in ${formatCount(evolution.coverage.sessionCount)} sessions.`
    : `${formatCount(evolution.coverage.activeComparisons)} active comparisons across ${formatCount(evolution.coverage.sessionCount)} sessions.`;
}

/** Report 7: Ranking evolution — retrospective bump chart, movers, session activity, and head-to-head matrix. */
export function RankingEvolutionView({ data }: { data: PlotRankingsOutput }) {
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const { evolution } = data;
  const { coverage } = evolution;
  const isShows = evolution.scaleKind === "show_stars";

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <p className="text-sm font-medium text-foreground">
            {evolutionTakeaway(data)}
          </p>
          <Badge variant="outline" size="sm">
            {isShows ? "Show star scale" : "Recipe ordinal scale"}
          </Badge>
        </Row>
        <KeyNumbers
          layout="strip"
          label="Ranking evolution coverage"
          items={[
            {
              id: "pool",
              label: "Eligible pool",
              value: formatCount(coverage.totalEligible),
              context: `${formatCount(coverage.comparedCount)} compared (${formatPercent(coverage.coverageRatio, { maximumFractionDigits: 0 })})`,
            },
            {
              id: "sessions",
              label: "Sessions",
              value: formatCount(coverage.sessionCount),
              context: `${formatCount(coverage.windowSessionCount)} in window`,
            },
            {
              id: "active",
              label: "Active judgements",
              value: formatCount(coverage.activeComparisons),
              context:
                coverage.skips > 0 || coverage.voids > 0
                  ? `${formatCount(coverage.skips)} skipped · ${formatCount(coverage.voids)} voided`
                  : "No skips or voids",
            },
            {
              id: "uncompared",
              label: "Uncompared",
              value: formatCount(coverage.uncomparedCount),
              context: "Anchored by prior",
            },
          ]}
        />
      </Stack>

      <RankingBumpChart
        evolution={evolution}
        highlightedId={highlightedId}
        onHighlight={setHighlightedId}
      />

      {evolution.movers.length > 0 ? (
        <Panel padding="md">
          <Stack gap="sm">
            <Row justify="between" align="center" className="flex-wrap gap-2">
              <h3 className="text-sm font-medium text-foreground">
                Biggest movers
              </h3>
              <span className="text-xs text-muted-foreground">
                {evolution.movers[0]?.basis === "window"
                  ? "Across sessions in selected window"
                  : "Latest session versus prior session"}
              </span>
            </Row>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead className="text-right">From</TableHead>
                    <TableHead className="text-right">To</TableHead>
                    <TableHead className="text-right">Move</TableHead>
                    <TableHead className="text-right">Δ Strength</TableHead>
                    <TableHead className="text-right">
                      Judgements added
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {evolution.movers.map((mover) => (
                    <TableRow
                      key={mover.target.id}
                      className={
                        highlightedId === mover.target.id
                          ? "bg-well/60"
                          : undefined
                      }
                      onMouseEnter={() => setHighlightedId(mover.target.id)}
                      onMouseLeave={() => setHighlightedId(null)}
                    >
                      <TableCell>
                        <div className="flex min-w-0 flex-col">
                          {mover.target.entityRef ? (
                            <EntityRefLink
                              entity={mover.target.entityKind}
                              id={mover.target.entityRef}
                              name={mover.target.label}
                            />
                          ) : (
                            <span className="font-medium text-foreground">
                              {mover.target.label}
                            </span>
                          )}
                          {mover.target.subtitle ? (
                            <span className="truncate text-2xs text-muted-foreground">
                              {mover.target.subtitle}
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                        #{mover.fromRank}
                      </TableCell>
                      <TableCell className="text-right font-mono font-medium tabular-nums">
                        #{mover.toRank}
                      </TableCell>
                      <TableCell className="text-right">
                        <MovementPill movement={mover.movement} />
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {mover.thetaDelta >= 0 ? "+" : "−"}
                        {Math.abs(mover.thetaDelta).toFixed(2)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                        +{formatCount(mover.comparisonsAdded)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Stack>
        </Panel>
      ) : null}

      {evolution.sessions.length > 0 ? (
        <Panel padding="md">
          <Stack gap="sm">
            <h3 className="text-sm font-medium text-foreground">
              Session activity and eligible pool
            </h3>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Session</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead className="text-right">Active</TableHead>
                    <TableHead className="text-right">Draws</TableHead>
                    <TableHead className="text-right">Skips</TableHead>
                    <TableHead className="text-right">Voids</TableHead>
                    <TableHead className="text-right">Eligible pool</TableHead>
                    <TableHead className="text-right">Cumulative</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {evolution.sessions.map((session) => (
                    <TableRow
                      key={session.id}
                      className={!session.inWindow ? "opacity-65" : undefined}
                    >
                      <TableCell className="font-mono text-xs">
                        S{session.sessionIndex}
                        {session.inWindow ? null : (
                          <span className="ml-1.5 text-2xs text-muted-foreground">
                            (prior)
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        {formatCalendarDay(session.date, "dateShort")}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {formatCount(session.activeComparisons)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                        {formatCount(session.draws)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                        {formatCount(session.skips)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                        {formatCount(session.voids)}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {formatCount(session.eligiblePoolSize)}
                        {session.poolDelta > 0 ? (
                          <span className="ml-1 text-2xs text-positive">
                            +{formatCount(session.poolDelta)}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                        {formatCount(session.cumulativeComparisons)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Stack>
        </Panel>
      ) : null}

      <HeadToHeadEvidenceMatrix
        items={evolution.matrix.items}
        cells={evolution.matrix.cells}
        highlightedId={highlightedId}
        onHighlight={setHighlightedId}
      />

      {evolution.tracks.length > 0 ? (
        <Panel padding="md">
          <Stack gap="sm">
            <h3 className="text-sm font-medium text-foreground">
              Tracked standings
            </h3>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Rank</TableHead>
                    <TableHead>Item</TableHead>
                    {isShows ? (
                      <TableHead className="text-right">Stars</TableHead>
                    ) : null}
                    <TableHead className="text-right">Strength (θ)</TableHead>
                    <TableHead className="text-right">W–L–D</TableHead>
                    <TableHead className="text-right">Latest move</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {evolution.tracks.map((track) => (
                    <TableRow
                      key={track.target.id}
                      className={
                        highlightedId === track.target.id
                          ? "bg-well/60"
                          : undefined
                      }
                    >
                      <TableCell className="font-mono font-medium tabular-nums">
                        #{track.currentRank}
                      </TableCell>
                      <TableCell>
                        {track.target.entityRef ? (
                          <EntityRefLink
                            entity={track.target.entityKind}
                            id={track.target.entityRef}
                            name={track.target.label}
                          />
                        ) : (
                          <span>{track.target.label}</span>
                        )}
                      </TableCell>
                      {isShows ? (
                        <TableCell className="text-right font-mono tabular-nums">
                          {track.displayStars != null
                            ? formatStars(track.displayStars)
                            : "—"}
                        </TableCell>
                      ) : null}
                      <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                        {formatTheta(track.theta, track.se)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {formatRecord(track)}
                      </TableCell>
                      <TableCell className="text-right">
                        <MovementPill movement={track.latestSessionMovement} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Stack>
        </Panel>
      ) : null}
    </Stack>
  );
}
