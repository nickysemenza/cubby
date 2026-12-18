import type { EChartsCoreOption } from "echarts/core";
import { useMemo, useState } from "react";

import {
  CHART_PALETTE_VARS,
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  tooltipSwatchHtml,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";

import type {
  PlotRankingEvolution,
  PlotRankingSession,
  PlotRankingTrack,
} from "../../../../../../../packages/schemas/src/plot-rankings";

function sessionAxisLabel(session: PlotRankingSession): string {
  return `S${session.sessionIndex} · ${formatCalendarDay(session.date, "monthDay")}`;
}

function trackColorVar(index: number): string {
  return CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length]!;
}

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
  const activeId = highlightedId ?? hoveredId;

  const { sessions, tracks } = evolution;

  const maxRank = useMemo(() => {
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

  const option: EChartsCoreOption = useMemo(() => {
    const base = orchardBaseOption(tokens);
    const axis = orchardAxisStyle(tokens);
    const xLabels = sessions.map(sessionAxisLabel);

    const series = tracks.map((track, index) => {
      const color = tokens.resolveColor(trackColorVar(index));
      const isActive = activeId === null || activeId === track.target.id;
      const isFocused = activeId === track.target.id;

      return {
        name: track.target.label,
        type: "line" as const,
        connectNulls: false,
        smooth: 0.15,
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
            .filter((entry) => entry.point?.rank !== null)
            .toSorted((a, b) => (a.point?.rank ?? 999) - (b.point?.rank ?? 999))
            .slice(0, 10)
            .map(({ track, idx, point }) => {
              const color = tokens.resolveColor(trackColorVar(idx));
              const scoreText =
                evolution.scaleKind === "show_stars" && point?.stars != null
                  ? `${point.stars.toFixed(1)}★`
                  : point?.theta != null
                    ? `${point.theta >= 0 ? "+" : "−"}${Math.abs(point.theta).toFixed(2)}`
                    : "—";
              return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px"><span>${tooltipSwatchHtml(color)}#${point?.rank} ${escapeTooltipHtml(track.target.label)}</span><span style="font-family:var(--font-mono);opacity:0.85">${scoreText}</span></div>`;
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
  }, [activeId, evolution.scaleKind, maxRank, sessions, tokens, tracks]);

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
          label: track.target.label,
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
    [highlightedId, onHighlight, tracks],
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
      rows={rows}
      rowsLabel="Tracked items and current rank"
      total={null}
      legend={
        <div className="pt-2" onMouseLeave={() => setHoveredId(null)}>
          <ChartInlineLegend
            items={tracks.slice(0, 8).map((track, idx) => ({
              key: track.target.id,
              label: (
                <button
                  type="button"
                  onClick={() =>
                    onHighlight(
                      highlightedId === track.target.id
                        ? null
                        : track.target.id,
                    )
                  }
                  onMouseEnter={() => setHoveredId(track.target.id)}
                  className={
                    activeId === null || activeId === track.target.id
                      ? "cursor-pointer text-left transition-opacity hover:text-foreground"
                      : "cursor-pointer text-left opacity-40 transition-opacity hover:opacity-80"
                  }
                >
                  #{track.currentRank} {track.target.label}
                </button>
              ),
              color: trackColorVar(idx),
            }))}
          />
        </div>
      }
      footer={
        <p className="text-2xs text-muted-foreground">
          {evolution.historyDisclosure} Gaps indicate the item had not yet
          entered the eligible pool.
        </p>
      }
    >
      <div className="h-[300px] w-full">
        <EChart
          option={option}
          ariaLabel={`Retrospective rank bump chart across ${sessions.length} comparison sessions for ${tracks.length} items`}
        />
      </div>
    </ChartCard>
  );
}
