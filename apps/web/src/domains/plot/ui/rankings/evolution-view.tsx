import type { PlotRankingsOutput } from "@cubby/schemas/plot";
import { useMemo, useState } from "react";

import {
  formatRecord,
  formatStars,
  formatTheta,
} from "~/domains/ranking/ui/ranking-format";
import { MovementPill } from "~/domains/ranking/ui/ranking-table-parts";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatDecimal, formatPercent } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CalculationDisclosure } from "../calculation-disclosure";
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
export function RankingEvolutionView({
  data,
  highlightedRowKeys,
}: {
  data: PlotRankingsOutput;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const { evolution } = data;
  const { coverage } = evolution;
  const isShows = evolution.scaleKind === "show_stars";

  const targetById = useMemo(() => {
    const map = new Map<
      string,
      {
        label: string;
        entityRef: (typeof evolution.tracks)[number]["target"]["entityRef"];
        entityKind: (typeof evolution.tracks)[number]["target"]["entityKind"];
      }
    >();
    for (const track of evolution.tracks) {
      map.set(track.target.id, {
        label: track.target.label,
        entityRef: track.target.entityRef,
        entityKind: track.target.entityKind,
      });
    }
    for (const item of evolution.matrix.items) {
      if (!map.has(item.id)) {
        map.set(item.id, {
          label: item.label,
          entityRef: item.entityRef,
          entityKind: item.entityKind,
        });
      }
    }
    return map;
  }, [evolution.matrix.items, evolution.tracks]);

  const selectedSession = useMemo(
    () =>
      selectedSessionId
        ? (evolution.sessions.find((s) => s.id === selectedSessionId) ?? null)
        : null,
    [evolution.sessions, selectedSessionId],
  );

  const toggleHighlight = (id: string) =>
    setHighlightedId((current) => (current === id ? null : id));

  const lowCoverage =
    coverage.totalEligible > 0 && coverage.coverageRatio < 0.25;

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
        {lowCoverage ? (
          <Panel tone="muted" className="text-xs text-muted-foreground">
            Low comparison coverage (
            {formatPercent(coverage.coverageRatio, {
              maximumFractionDigits: 0,
            })}
            ): {formatCount(coverage.uncomparedCount)} of{" "}
            {formatCount(coverage.totalEligible)} eligible items have no active
            comparisons yet and remain anchored by their initial prior.
          </Panel>
        ) : null}
      </Stack>

      <RankingBumpChart
        evolution={evolution}
        highlightedId={highlightedId}
        onHighlight={setHighlightedId}
      />

      {evolution.movers.length > 0 ? (
        <Panel tone="default">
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
            <StaticTable
              rows={evolution.movers}
              rowKey={(mover) => mover.target.id}
              rowClassName={(mover) =>
                highlightedId === mover.target.id ? "bg-well/60" : undefined
              }
              columns={
                [
                  {
                    id: "item",
                    header: "Item",
                    cell: (mover) => {
                      const isHighlighted = highlightedId === mover.target.id;
                      return (
                        <div className="flex min-w-0 items-start gap-1.5">
                          <button
                            type="button"
                            aria-label={`Highlight ${mover.target.label}`}
                            aria-pressed={isHighlighted}
                            onClick={() => toggleHighlight(mover.target.id)}
                            className="mt-0.5 shrink-0 rounded-chip px-1 font-mono text-2xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            title={`Highlight ${mover.target.label}`}
                          >
                            #{mover.toRank}
                          </button>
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
                        </div>
                      );
                    },
                  },
                  {
                    id: "from",
                    header: "From",
                    numeric: true,
                    cellClassName: "text-muted-foreground",
                    cell: (mover) => `#${mover.fromRank}`,
                  },
                  {
                    id: "to",
                    header: "To",
                    numeric: true,
                    cellClassName: "font-medium",
                    cell: (mover) => `#${mover.toRank}`,
                  },
                  {
                    id: "move",
                    header: "Move",
                    align: "right",
                    cell: (mover) => <MovementPill movement={mover.movement} />,
                  },
                  {
                    id: "delta",
                    header: "Δ Strength",
                    numeric: true,
                    cell: (mover) =>
                      `${mover.thetaDelta >= 0 ? "+" : "−"}${formatDecimal(Math.abs(mover.thetaDelta), 2)}`,
                  },
                  {
                    id: "added",
                    header: "Judgements added",
                    numeric: true,
                    cellClassName: "text-muted-foreground",
                    cell: (mover) => `+${formatCount(mover.comparisonsAdded)}`,
                  },
                ] satisfies StaticTableColumn<
                  (typeof evolution.movers)[number]
                >[]
              }
            />
          </Stack>
        </Panel>
      ) : null}

      {evolution.sessions.length > 0 ? (
        <Panel tone="default">
          <Stack gap="sm">
            <Row justify="between" align="center" className="flex-wrap gap-2">
              <h3 className="text-sm font-medium text-foreground">
                Session activity and eligible pool
              </h3>
              <span className="text-xs text-muted-foreground">
                Select a session to inspect newly entered items and rechecks
              </span>
            </Row>
            <StaticTable
              rows={evolution.sessions}
              rowKey={(session) => session.id}
              rowClassName={(session) =>
                selectedSessionId === session.id ||
                highlightedRowKeys?.has(session.id)
                  ? "bg-well/60"
                  : !session.inWindow
                    ? "opacity-65"
                    : undefined
              }
              columns={
                [
                  {
                    id: "session",
                    header: "Session",
                    cellClassName: "font-mono text-xs",
                    cell: (session) => {
                      const isSelected = selectedSessionId === session.id;
                      return (
                        <>
                          <button
                            type="button"
                            aria-expanded={isSelected}
                            onClick={() =>
                              setSelectedSessionId(
                                isSelected ? null : session.id,
                              )
                            }
                            className="rounded-chip px-1 py-0.5 font-mono text-xs hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          >
                            S{session.sessionIndex}
                          </button>
                          {session.inWindow ? null : (
                            <span className="ml-1 text-2xs text-muted-foreground">
                              (prior)
                            </span>
                          )}
                        </>
                      );
                    },
                  },
                  {
                    id: "date",
                    header: "Date",
                    cell: (session) =>
                      formatCalendarDay(session.date, "dateShort"),
                  },
                  {
                    id: "active",
                    header: "Active",
                    numeric: true,
                    cell: (session) => formatCount(session.activeComparisons),
                  },
                  {
                    id: "draws",
                    header: "Draws",
                    numeric: true,
                    cellClassName: "text-muted-foreground",
                    cell: (session) => formatCount(session.draws),
                  },
                  {
                    id: "skips",
                    header: "Skips",
                    numeric: true,
                    cellClassName: "text-muted-foreground",
                    cell: (session) => formatCount(session.skips),
                  },
                  {
                    id: "voids",
                    header: "Voids",
                    numeric: true,
                    cellClassName: "text-muted-foreground",
                    cell: (session) => formatCount(session.voids),
                  },
                  {
                    id: "pool",
                    header: "Eligible pool",
                    numeric: true,
                    cell: (session) => (
                      <>
                        {formatCount(session.eligiblePoolSize)}
                        {session.poolDelta > 0 ? (
                          <span className="ml-1 text-2xs text-positive">
                            +{formatCount(session.poolDelta)}
                          </span>
                        ) : null}
                      </>
                    ),
                  },
                  {
                    id: "cumulative",
                    header: "Cumulative",
                    numeric: true,
                    cellClassName: "text-muted-foreground",
                    cell: (session) =>
                      formatCount(session.cumulativeComparisons),
                  },
                ] satisfies StaticTableColumn<
                  (typeof evolution.sessions)[number]
                >[]
              }
            />
            {selectedSession ? (
              <output className="block rounded-well border border-border bg-well/50 px-3 py-2 text-xs">
                <Row
                  justify="between"
                  align="center"
                  className="mb-1 flex-wrap gap-2"
                >
                  <span className="font-medium text-foreground">
                    Session {selectedSession.sessionIndex} ·{" "}
                    {formatCalendarDay(selectedSession.date, "dateShort")}
                    {selectedSession.inWindow
                      ? " (in window)"
                      : " (prior history)"}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setSelectedSessionId(null)}
                  >
                    Close
                  </Button>
                </Row>
                <p className="text-muted-foreground">
                  {formatCount(selectedSession.activeComparisons)} active ·{" "}
                  {formatCount(selectedSession.draws)} draws ·{" "}
                  {formatCount(selectedSession.rechecks)} rechecks ·{" "}
                  {formatCount(selectedSession.skips)} skipped ·{" "}
                  {formatCount(selectedSession.voids)} voided · pool{" "}
                  {formatCount(selectedSession.eligiblePoolSize)}
                </p>
                {selectedSession.newlyEnteredIds.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-2xs font-medium text-muted-foreground">
                      Entered pool (
                      {formatCount(selectedSession.newlyEnteredIds.length)}):
                    </span>
                    {selectedSession.newlyEnteredIds.map((entryId) => {
                      const target = targetById.get(entryId);
                      if (!target) {
                        return (
                          <Badge key={entryId} variant="outline" size="sm">
                            Untracked item
                          </Badge>
                        );
                      }
                      return target.entityRef ? (
                        <EntityRefLink
                          key={entryId}
                          entity={target.entityKind}
                          id={target.entityRef}
                          name={target.label}
                        />
                      ) : (
                        <Badge key={entryId} variant="outline" size="sm">
                          {target.label}
                        </Badge>
                      );
                    })}
                  </div>
                ) : (
                  <p className="mt-1 text-2xs text-muted-foreground">
                    No new items entered the eligible pool in this session.
                  </p>
                )}
              </output>
            ) : null}
          </Stack>
        </Panel>
      ) : null}

      <HeadToHeadEvidenceMatrix
        items={evolution.matrix.items}
        cells={evolution.matrix.cells}
        targets={evolution.tracks.map((track) => ({
          id: track.target.id,
          subtitle: track.target.subtitle,
          date: track.target.date,
        }))}
        highlightedId={highlightedId}
        onHighlight={setHighlightedId}
      />

      {evolution.tracks.length > 0 ? (
        <Panel tone="default">
          <Stack gap="sm">
            <h3 className="text-sm font-medium text-foreground">
              Tracked standings
            </h3>
            <StaticTable
              rows={evolution.tracks}
              rowKey={(track) => track.target.id}
              rowClassName={(track) =>
                highlightedId === track.target.id ? "bg-well/60" : undefined
              }
              columns={
                [
                  {
                    id: "rank",
                    header: "Rank",
                    cellClassName: "font-mono font-medium tabular-nums",
                    cell: (track) => {
                      const isHighlighted = highlightedId === track.target.id;
                      return (
                        <button
                          type="button"
                          aria-label={`Highlight #${track.currentRank} ${track.target.label}`}
                          aria-pressed={isHighlighted}
                          onClick={() => toggleHighlight(track.target.id)}
                          className="rounded-chip px-1 py-0.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          #{track.currentRank}
                        </button>
                      );
                    },
                  },
                  {
                    id: "item",
                    header: "Item",
                    cell: (track) =>
                      track.target.entityRef ? (
                        <EntityRefLink
                          entity={track.target.entityKind}
                          id={track.target.entityRef}
                          name={track.target.label}
                        />
                      ) : (
                        <span>{track.target.label}</span>
                      ),
                  },
                  {
                    id: "stars",
                    header: "Stars",
                    numeric: true,
                    hidden: !isShows,
                    cell: (track) =>
                      track.displayStars != null
                        ? formatStars(track.displayStars)
                        : "—",
                  },
                  {
                    id: "theta",
                    header: "Strength (θ)",
                    numeric: true,
                    cellClassName: "text-xs text-muted-foreground",
                    cell: (track) => formatTheta(track.theta, track.se),
                  },
                  {
                    id: "record",
                    header: "W–L–D",
                    numeric: true,
                    cellClassName: "text-xs",
                    cell: (track) => formatRecord(track),
                  },
                  {
                    id: "move",
                    header: "Latest move",
                    align: "right",
                    cell: (track) => (
                      <MovementPill movement={track.latestSessionMovement} />
                    ),
                  },
                ] satisfies StaticTableColumn<
                  (typeof evolution.tracks)[number]
                >[]
              }
            />
          </Stack>
        </Panel>
      ) : null}

      <CalculationDisclosure
        entries={[
          {
            term: "Retrospective replay",
            detail: evolution.historyDisclosure,
          },
          {
            term: "Scale & units",
            detail: isShows
              ? "Show star scale (1–10 calibrated from Bradley-Terry logit strength θ ± SE). Kept separate from recipe ordinal rankings."
              : "Recipe ordinal scale (Bradley-Terry logit strength θ ± SE). Kept separate from show star ratings.",
          },
          {
            term: "Date basis & window",
            detail: `Comparison session close timestamps · window ${formatCalendarDay(data.dateFrom, "dateShort")} – ${formatCalendarDay(data.dateTo, "dateShort")} (as of ${formatCalendarDay(data.asOf, "dateShort")}). Prior sessions are included for replay continuity and marked (prior).`,
          },
          {
            term: "Population",
            detail: `${data.member.name} · ${formatCount(coverage.comparedCount)} compared of ${formatCount(coverage.totalEligible)} eligible items.`,
          },
        ]}
        exclusions={[
          `${formatCount(coverage.skips)} skipped and ${formatCount(coverage.voids)} voided comparisons are excluded from Bradley-Terry fits and decisive W–L–D totals.`,
          `${formatCount(coverage.uncomparedCount)} eligible items with zero active comparisons remain anchored by their initial prior.`,
        ]}
      />
    </Stack>
  );
}
