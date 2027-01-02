import type {
  PlotRankingEvolution,
  PlotRankingSession,
  PlotRankingTrack,
} from "@cubby/schemas/plot";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo, useState } from "react";

import {
  CHART_PALETTE_VARS,
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  tooltipSwatchHtml,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatDecimal } from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { EChart, type EChartClickEvent } from "~/ui/data-ink/echarts";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Row } from "~/ui/surfaces/row";

function sessionAxisLabel(session: PlotRankingSession): string {
  return `S${session.sessionIndex} · ${formatCalendarDay(session.date, "monthDay")}`;
}

const ZOOM_RANK_CAP = 12;

function trackColorVar(index: number): string {
  return CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length]!;
}

function disambiguateTrackLabel(
  track: PlotRankingTrack,
  duplicateLabels: ReadonlySet<string>,
): string {
  if (!duplicateLabels.has(track.target.label)) return track.target.label;
  const suffix =
    track.target.subtitle ||
    (track.target.date
      ? formatCalendarDay(track.target.date, "monthYearCompact")
      : null);
  return suffix ? `${track.target.label} (${suffix})` : track.target.label;
}

// The response's s1/s2 IDs are positional and can be reused across requests.
const sessionKey = (session: { startedAt: string; endedAt: string }) =>
  JSON.stringify([session.startedAt, session.endedAt]);

/**
 * Retrospective rank bump chart: rank 1 sits at the top (inverted Y-axis),
 * gaps remain open where an item was not yet in the eligible pool, and clicking
 * a legend item or row highlights that track without changing totals or axes.
 */
export function RankingBumpChart({
  evolution,
  highlightedId,
  onHighlight,
}: {
  evolution: PlotRankingEvolution;
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
}) {
  const tokens = useChartTokens();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pinnedSessionKey, setPinnedSessionKey] = useState<string | null>(null);
  const [showFullSpan, setShowFullSpan] = useState(false);
  const activeId = highlightedId ?? hoveredId;

  const { sessions, tracks } = evolution;
  const duplicateLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const track of tracks) {
      counts.set(track.target.label, (counts.get(track.target.label) ?? 0) + 1);
    }
    return new Set(
      [...counts.entries()].filter(([, c]) => c > 1).map(([label]) => label),
    );
  }, [tracks]);
  const displayLabel = useCallback(
    (track: PlotRankingTrack) => disambiguateTrackLabel(track, duplicateLabels),
    [duplicateLabels],
  );
  const pinnedSessionIndex = sessions.findIndex(
    (session) => sessionKey(session) === pinnedSessionKey,
  );
  const pinnedSession = sessions[pinnedSessionIndex] ?? null;

  const handleChartClick = useCallback(
    (event: EChartClickEvent) => {
      const seriesIdx =
        typeof event.seriesIndex === "number" ? event.seriesIndex : -1;
      const track = tracks[seriesIdx];
      if (track) {
        onHighlight(highlightedId === track.target.id ? null : track.target.id);
      }
      if (typeof event.dataIndex === "number" && sessions[event.dataIndex]) {
        setPinnedSessionKey(sessionKey(sessions[event.dataIndex]!));
      }
    },
    [highlightedId, onHighlight, sessions, tracks],
  );

  const fullMaxRank = useMemo(() => {
    let highest = 1;
    for (const track of tracks) {
      highest = Math.max(highest, track.currentRank);
      for (const point of track.points) {
        if (point.rank !== null && point.rank > highest) {
          highest = point.rank;
        }
      }
    }
    return Math.max(highest, tracks.length, 2);
  }, [tracks]);
  const canZoom = fullMaxRank > ZOOM_RANK_CAP;
  const maxRank = canZoom && !showFullSpan ? ZOOM_RANK_CAP : fullMaxRank;

  const option: EChartsCoreOption = useMemo(() => {
    const base = orchardBaseOption(tokens);
    const axis = orchardAxisStyle(tokens);
    const xLabels = sessions.map(sessionAxisLabel);

    const series = tracks.map((track, index) => {
      const color = tokens.resolveColor(trackColorVar(index));
      const isActive = activeId === null || activeId === track.target.id;
      const isFocused = activeId === track.target.id;

      return {
        name: displayLabel(track),
        type: "line" as const,
        connectNulls: false,
        smooth: false,
        showSymbol: sessions.length <= 16 || isFocused,
        symbolSize: isFocused ? 8 : 5,
        lineStyle: {
          width: isFocused ? 3 : isActive ? 2 : 1,
          color,
          opacity: isActive ? 1 : 0.2,
        },
        itemStyle: {
          color,
          opacity: isActive ? 1 : 0.2,
        },
        emphasis: {
          focus: "series" as const,
          lineStyle: { width: 3 },
        },
        data: track.points.map((point) => point.rank),
      };
    });

    return {
      ...base,
      grid: { top: 20, right: 20, bottom: 36, left: 44, containLabel: false },
      tooltip: {
        ...base.tooltip,
        trigger: "axis",
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [];
          if (items.length === 0) return "";
          const first = items[0] as { dataIndex?: number };
          const sessionIdx = first.dataIndex ?? 0;
          const session = sessions[sessionIdx];
          if (!session) return "";

          const header = `<div style="font-weight:600;margin-bottom:4px">Session ${session.sessionIndex} · ${escapeTooltipHtml(formatCalendarDay(session.date, "dateShort"))}</div>`;
          const meta = `<div style="font-size:11px;opacity:0.75;margin-bottom:6px">${formatCount(session.activeComparisons)} active · pool ${formatCount(session.eligiblePoolSize)}${session.poolDelta > 0 ? ` (+${formatCount(session.poolDelta)})` : ""}</div>`;

          const rankedLines = tracks
            .map((track, idx) => ({
              track,
              idx,
              point: track.points[sessionIdx],
            }))
            .filter((entry) => entry.point?.rank != null)
            .toSorted((a, b) => (a.point?.rank ?? 999) - (b.point?.rank ?? 999))
            .slice(0, 10)
            .map(({ track, idx, point }) => {
              const color = tokens.resolveColor(trackColorVar(idx));
              const scoreText =
                evolution.scaleKind === "show_stars" && point?.stars != null
                  ? `${formatDecimal(point.stars, 1)}★`
                  : point?.theta != null
                    ? `${point.theta >= 0 ? "+" : "−"}${formatDecimal(Math.abs(point.theta), 2)}`
                    : "—";
              return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px"><span>${tooltipSwatchHtml(color)}#${point?.rank} ${escapeTooltipHtml(displayLabel(track))}</span><span style="font-family:var(--font-mono);opacity:0.85">${scoreText}</span></div>`;
            })
            .join("");

          return `${header}${meta}${rankedLines}`;
        },
      },
      xAxis: {
        type: "category",
        data: xLabels,
        boundaryGap: sessions.length === 1,
        ...axis,
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        inverse: true,
        min: 1,
        max: maxRank,
        minInterval: 1,
        ...axis,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (val: number) => `#${Math.round(val)}`,
        },
      },
      series,
    };
  }, [
    activeId,
    displayLabel,
    evolution.scaleKind,
    maxRank,
    sessions,
    tokens,
    tracks,
  ]);

  const rows: ChartRowsDatum[] = useMemo(
    () =>
      tracks.map((track: PlotRankingTrack, idx: number) => {
        const deltaText =
          track.netMovement === null
            ? "no prior session"
            : track.netMovement === 0
              ? "steady"
              : track.netMovement > 0
                ? `climbed ${track.netMovement}`
                : `dropped ${Math.abs(track.netMovement)}`;
        return {
          key: track.target.id,
          label: displayLabel(track),
          value: track.currentRank,
          formatValue: (v) => (v === null ? "—" : `#${Math.round(v)}`),
          color: trackColorVar(idx),
          detail: `${formatCount(track.comparisons)} comparisons · ${deltaText}`,
          onSelect: () =>
            onHighlight(
              highlightedId === track.target.id ? null : track.target.id,
            ),
        };
      }),
    [displayLabel, highlightedId, onHighlight, tracks],
  );

  const pinnedStandings = useMemo(() => {
    if (!pinnedSession) return [];
    return tracks
      .map((track) => ({
        track,
        point: track.points.find(
          (point) => point.sessionId === pinnedSession.id,
        ),
      }))
      .filter((entry) => entry.point?.rank != null)
      .toSorted((a, b) => (a.point?.rank ?? 999) - (b.point?.rank ?? 999));
  }, [pinnedSession, tracks]);

  const highlightedTrack = useMemo(
    () => tracks.find((track) => track.target.id === highlightedId) ?? null,
    [highlightedId, tracks],
  );

  if (sessions.length === 0 || tracks.length === 0) {
    return (
      <EmptyState
        size="page"
        description="Record pairwise comparisons in Rankings to reconstruct session-by-session rank movement."
      >
        No comparison sessions to plot yet
      </EmptyState>
    );
  }

  return (
    <ChartCard
      title="How did the rankings move across sessions?"
      meta={
        <span className="inline-flex flex-wrap items-center gap-2">
          <Badge variant="outline" size="sm">
            Retrospective replay
          </Badge>
          <span>
            {formatCount(sessions.length)} sessions · top{" "}
            {formatCount(tracks.length)} tracked
          </span>
        </span>
      }
      controls={
        <Row align="center" gap="xs">
          {canZoom ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setShowFullSpan((prev) => !prev)}
            >
              {showFullSpan
                ? `Zoom to top ${ZOOM_RANK_CAP}`
                : `Show full rank span (#${formatCount(fullMaxRank)})`}
            </Button>
          ) : null}
          {highlightedTrack ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onHighlight(null)}
            >
              Clear highlight ({displayLabel(highlightedTrack)})
            </Button>
          ) : null}
        </Row>
      }
      rows={rows}
      rowsLabel="Tracked items and current rank"
      total={null}
      legend={
        <div className="space-y-2 pt-2" onMouseLeave={() => setHoveredId(null)}>
          <ChartInlineLegend
            items={tracks.map((track, idx) => ({
              key: track.target.id,
              label: (
                <button
                  type="button"
                  aria-pressed={highlightedId === track.target.id}
                  onClick={() =>
                    onHighlight(
                      highlightedId === track.target.id
                        ? null
                        : track.target.id,
                    )
                  }
                  onMouseEnter={() => setHoveredId(track.target.id)}
                  onFocus={() => setHoveredId(track.target.id)}
                  onBlur={() => setHoveredId(null)}
                  className={
                    activeId === null || activeId === track.target.id
                      ? "cursor-pointer text-left transition-opacity hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      : "cursor-pointer text-left opacity-40 transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  }
                >
                  #{track.currentRank} {displayLabel(track)}
                </button>
              ),
              color: trackColorVar(idx),
            }))}
          />
          {pinnedSession ? (
            <output className="block rounded-well border border-border bg-well/50 px-3 py-2 text-xs">
              <Row
                justify="between"
                align="center"
                className="mb-1 flex-wrap gap-2"
              >
                <span className="font-medium text-foreground">
                  Session {pinnedSession.sessionIndex} ·{" "}
                  {formatCalendarDay(pinnedSession.date, "dateShort")}
                  {pinnedSession.inWindow ? "" : " (prior to window)"}
                </span>
                <Row align="center" gap="xs">
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCount(pinnedSession.activeComparisons)} active · pool{" "}
                    {formatCount(pinnedSession.eligiblePoolSize)}
                    {pinnedSession.poolDelta > 0
                      ? ` (+${formatCount(pinnedSession.poolDelta)})`
                      : ""}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setPinnedSessionKey(null)}
                  >
                    Dismiss
                  </Button>
                </Row>
              </Row>
              <p className="font-mono text-2xs text-muted-foreground tabular-nums">
                {pinnedStandings
                  .map(
                    ({ track, point }) =>
                      `#${point?.rank} ${displayLabel(track)}`,
                  )
                  .join(" · ")}
              </p>
            </output>
          ) : null}
        </div>
      }
      footer={
        <p className="text-2xs text-muted-foreground">
          {evolution.historyDisclosure} Gaps indicate the item had not yet
          entered the eligible pool. Click any track or use arrow keys to
          inspect a session without hover.
        </p>
      }
    >
      <div className="h-[300px] w-full">
        <EChart
          option={option}
          interactive
          onClick={handleChartClick}
          activeBucketIndex={pinnedSessionIndex < 0 ? null : pinnedSessionIndex}
          keyboardNavigation={{
            bucketCount: sessions.length,
            label: "Comparison sessions",
            describeBucket: (index) => {
              const session = sessions[index];
              if (!session) return "";
              return `Session ${session.sessionIndex}, ${formatCalendarDay(session.date, "dateShort")}: ${formatCount(session.activeComparisons)} active comparisons, eligible pool ${formatCount(session.eligiblePoolSize)}`;
            },
            onSelectBucket: (index) => {
              const session = index === null ? null : sessions[index];
              setPinnedSessionKey(session ? sessionKey(session) : null);
            },
            onClear: () => {
              setPinnedSessionKey(null);
              onHighlight(null);
            },
          }}
          ariaLabel={`Retrospective rank bump chart across ${sessions.length} comparison sessions for ${tracks.length} items`}
          ariaDescription="Rank 1 is at the top. Gaps show sessions before an item entered the eligible pool. Arrow keys step through sessions, Enter pins a session readout, and Escape clears."
        />
      </div>
    </ChartCard>
  );
}
