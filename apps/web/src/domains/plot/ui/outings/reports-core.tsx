import type {
  ArtistHistoryReport,
  FestivalRecapReport,
  OurTasteReport,
  PlacesReport,
  WorthItReport,
  YearInMusicReport,
} from "@cubby/schemas/plot";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo, useState } from "react";

import { tooltipRowsHtml, useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import {
  formatCount,
  formatCurrency,
  formatDecimal,
} from "~/lib/number-format";
import {
  ActivityCalendarCard,
  type ActivityDay,
} from "~/ui/data-ink/activity-calendar-card";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";

import { DumbbellChart } from "./dumbbell-chart";
import { HowCalculatedDisclosure } from "./how-calculated-disclosure";
import { MatrixHeatmapChart } from "./matrix-heatmap-chart";
import {
  countStat,
  decimalOrDash,
  formatMonth,
  paletteColor,
  RecordRef,
  ReportChart,
  reportChartStyle,
  ReportList,
  stackedBar,
} from "./report-kit";
import { VenueMapChart } from "./venue-map-chart";

// ─── 1. My year in music ────────────────────────────────────────────────────

export function YearInMusicView({
  report,
  dateFrom,
  dateTo,
  highlightedRowKeys,
}: {
  report: YearInMusicReport;
  dateFrom?: string;
  dateTo?: string;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const tokens = useChartTokens();
  const { summary, monthly, artists, outings } = report;

  const option = useMemo<EChartsCoreOption>(() => {
    const months = monthly.map((m) => m.month);
    const style = reportChartStyle(tokens);
    const countAxis = (gridIndex: number, name: string) =>
      style.valueAxis({
        gridIndex,
        name,
        nameTextStyle: { ...style.axisName, align: "left" },
        minInterval: 1,
        splitNumber: 2,
      });
    const acts = (
      name: string,
      data: number[],
      slot: number,
      borderRadius: number[],
    ) => ({
      ...stackedBar("acts", name, data, tokens.palette[slot]),
      xAxisIndex: 1,
      yAxisIndex: 1,
      itemStyle: { color: tokens.palette[slot], borderRadius },
    });
    return {
      animation: false,
      grid: [
        { top: 20, right: 16, height: "34%", left: 40 },
        { top: "62%", right: 16, bottom: 28, left: 40 },
      ],
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: style.tooltip("axis"),
      xAxis: [
        style.categoryAxis(months, {
          gridIndex: 0,
          axisTick: { show: false },
          axisLabel: { show: false },
        }),
        style.categoryAxis(months, {
          gridIndex: 1,
          label: { formatter: formatMonth },
        }),
      ],
      yAxis: [countAxis(0, "Sets"), countAxis(1, "Acts")],
      series: [
        {
          name: "Sets seen",
          type: "line",
          xAxisIndex: 0,
          yAxisIndex: 0,
          smooth: false,
          symbolSize: 6,
          data: monthly.map((m) => m.setsCount),
          lineStyle: { color: tokens.palette[2], width: 2 },
          itemStyle: { color: tokens.palette[2] },
        },
        acts(
          "First sightings",
          monthly.map((m) => m.firstSightingsCount),
          0,
          [0, 0, 0, 0],
        ),
        acts(
          "Repeat acts",
          monthly.map((m) => m.repeatsCount),
          1,
          [3, 3, 0, 0],
        ),
      ],
    };
  }, [monthly, tokens]);

  const calendarDays: ActivityDay[] = useMemo(() => {
    const byDate = new Map<string, Set<string>>();
    for (const outing of outings) {
      const seen = byDate.get(outing.startDate) ?? new Set<string>();
      seen.add(outing.id);
      byDate.set(outing.startDate, seen);
    }
    return [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, ids]) => ({
        date,
        count: ids.size,
      }));
  }, [outings]);

  return (
    <div className="space-y-4">
      <KeyNumbers
        layout="strip"
        label="Live music totals"
        items={[
          countStat("Shows", summary.showsCount),
          countStat("Festivals", summary.festivalsCount, "Counted once each"),
          countStat(
            "Sets seen",
            summary.setsCount,
            summary.unconfirmedSetsCount > 0
              ? `${formatCount(summary.unconfirmedSetsCount)} unconfirmed`
              : "Confirmed attendance",
          ),
          countStat("Unique acts", summary.uniqueActsCount),
          countStat(
            "First sightings",
            summary.firstSightingsCount,
            "Across all history",
          ),
          countStat("Repeats", summary.repeatsCount),
        ]}
      />

      <ReportChart
        title="Monthly live music activity"
        meta="First sightings are resolved across all known history before filtering to this period."
        rows={monthly.map((m) => ({
          key: m.month,
          label: m.month,
          value: m.setsCount,
          detail: `${formatCount(m.showsCount)} shows · ${formatCount(m.festivalsCount)} festivals · ${formatCount(m.firstSightingsCount)} first sightings`,
          color: tokens.palette[0],
        }))}
        rowsLabel="Monthly sets and sightings"
        formatValue={(v) => `${formatCount(v)} sets`}
        legend={[
          {
            key: "first",
            label: "First sightings",
            value: formatCount(summary.firstSightingsCount),
            color: paletteColor(tokens, 0),
          },
          {
            key: "repeat",
            label: "Repeats",
            value: formatCount(summary.repeatsCount),
            color: paletteColor(tokens, 1),
          },
          {
            key: "sets",
            label: "Sets seen",
            value: formatCount(summary.setsCount),
            color: paletteColor(tokens, 2),
          },
        ]}
        howCalculated={report.howCalculated}
        empty={
          monthly.length === 0 && "No outings recorded in this date range."
        }
        height="h-[300px]"
        option={option}
        ariaLabel="Monthly sets seen and distinct acts split into first sightings and repeats"
      />

      <ActivityCalendarCard
        title="Attendance calendar"
        meta={`${formatCount(calendarDays.length)} distinct attended outing start ${calendarDays.length === 1 ? "date" : "dates"}`}
        rowsLabel="Attended outing start dates"
        days={calendarDays}
        from={dateFrom}
        to={dateTo}
        formatCount={(count) =>
          `${formatCount(count)} ${count === 1 ? "outing" : "outings"}`
        }
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <ReportList
          title="Artists seen"
          count={artists.length}
          empty="No artist credits recorded in this period."
          emptyClassName="mt-3"
          rows={artists.slice(0, 25)}
          rowKey={(row) => row.artist.id}
        >
          {(row) => (
            <>
              <div className="flex min-w-0 items-center gap-2">
                <RecordRef entity="artist" record={row.artist} />
                {row.isFirstSightingInWindow ? (
                  <Badge size="xs" variant="positive">
                    First sighting
                  </Badge>
                ) : (
                  <Badge size="xs" variant="secondary">
                    Repeat
                  </Badge>
                )}
                {row.groupCreditSetsInWindow > 0 && (
                  <Badge size="xs" variant="outline">
                    +{formatCount(row.groupCreditSetsInWindow)} group
                  </Badge>
                )}
              </div>
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatCount(row.setsInWindow)} in window ·{" "}
                {formatCount(row.totalSetsEver)} total · first{" "}
                {formatCalendarDay(row.firstSeenDate, "dateShort")}
              </span>
            </>
          )}
        </ReportList>

        <ReportList
          title="Outings in period"
          count={outings.length}
          empty="No outings in this period."
          emptyClassName="mt-3"
          rows={outings}
          rowKey={(o) => o.id}
          highlightedRowKeys={highlightedRowKeys}
        >
          {(o, highlightBadge) => (
            <>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <RecordRef entity="outing" record={o} />
                {highlightBadge}
                {o.kind === "festival" && (
                  <Badge size="xs" variant="plum">
                    Festival
                  </Badge>
                )}
                <RecordRef entity="place" record={o.place} />
              </div>
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatCalendarDay(o.startDate, "dateShort")} ·{" "}
                {formatCount(o.setCount)} sets
              </span>
            </>
          )}
        </ReportList>
      </div>
    </div>
  );
}

// ─── 2. Festival recap ──────────────────────────────────────────────────────

const ATTENDANCE_SCOPE = {
  shared: { label: "Shared", variant: "info" },
  individual: { label: "Individual", variant: "outline" },
  unrecorded: { label: "Unrecorded", variant: "secondary" },
} as const;

export function FestivalRecapView({
  report,
  highlightedRowKeys,
}: {
  report: FestivalRecapReport;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const [selectedCell, setSelectedCell] = useState<{
    day: string;
    stage: string;
  } | null>(null);

  const visibleSets = useMemo(() => {
    if (!selectedCell) return report.sets;
    return report.sets.filter(
      (s) => s.date === selectedCell.day && s.stageLabel === selectedCell.stage,
    );
  }, [report.sets, selectedCell]);

  const { selectedFestival, attendanceSummary } = report;
  if (!selectedFestival) {
    return <EmptyState size="page">{attendanceSummary.note}</EmptyState>;
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <RecordRef entity="outing" record={selectedFestival} />
          <RecordRef entity="place" record={selectedFestival.place} />
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatCalendarDay(selectedFestival.startDate, "dateShort")}
            {selectedFestival.endDate
              ? ` – ${formatCalendarDay(selectedFestival.endDate, "dateShort")}`
              : ""}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {attendanceSummary.festivalAttendees.map((member) => (
            <RecordRef key={member.id} entity="ledgerParty" record={member} />
          ))}
        </div>
      </div>

      <KeyNumbers
        layout="strip"
        label="Festival attendance totals"
        items={[
          countStat(
            "Sets recorded",
            report.sets.length,
            attendanceSummary.unrecordedSetsCount > 0
              ? `${formatCount(attendanceSummary.unrecordedSetsCount)} unrecorded`
              : undefined,
          ),
          countStat("Days", report.days.length),
          countStat("Stages", report.stages.length),
          countStat("Shared sets", attendanceSummary.sharedSetsCount),
          countStat("Individual sets", attendanceSummary.individualSetsCount),
          countStat("Discoveries", report.discoveries.length),
        ]}
      />

      <MatrixHeatmapChart
        title="Day × stage attendance"
        meta={attendanceSummary.note}
        xLabels={report.days.map((d) => ({
          key: d,
          label: formatCalendarDay(d, "monthDay"),
        }))}
        yLabels={report.stages.map((s) => ({ key: s, label: s }))}
        cells={report.heatmap.map((cell) => ({
          xKey: cell.day,
          yKey: cell.stage,
          value: cell.setCount,
          detail: `${formatCount(cell.sharedCount)} shared · ${formatCount(cell.individualCount)} individual · ${formatCount(cell.unrecordedCount)} unrecorded`,
        }))}
        valueNoun="sets"
        onSelectCell={(cell) =>
          setSelectedCell((prev) =>
            prev?.day === cell.xKey && prev?.stage === cell.yKey
              ? null
              : { day: cell.xKey, stage: cell.yKey },
          )
        }
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <ReportList
          title="Set list in recorded order"
          count={visibleSets.length}
          className="lg:col-span-2"
          actions={
            selectedCell && (
              <Badge size="xs" variant="info">
                Filtered: {formatCalendarDay(selectedCell.day, "monthDay")} ·{" "}
                {selectedCell.stage}
              </Badge>
            )
          }
          rows={visibleSets}
          rowKey={(setRow) => setRow.setKey}
          highlightedRowKeys={highlightedRowKeys}
        >
          {(setRow, highlightBadge) => (
            <>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCalendarDay(setRow.date, "monthDay")}
                  </span>
                  <Badge size="xs" variant="secondary">
                    {setRow.stageLabel}
                  </Badge>
                  {highlightBadge}
                  {setRow.artists.length > 0 ? (
                    setRow.artists.map((a) => (
                      <RecordRef key={a.id} entity="artist" record={a} />
                    ))
                  ) : (
                    <span className="font-medium text-foreground">
                      {setRow.label}
                    </span>
                  )}
                  {setRow.isDiscovery && (
                    <Badge size="xs" variant="positive">
                      Discovery
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {setRow.attendees.map((att) => (
                    <Badge
                      size="xs"
                      key={att.member.id}
                      variant={
                        att.status === "recorded" ? "outline" : "secondary"
                      }
                    >
                      {att.member.name}:{" "}
                      {att.status === "recorded"
                        ? att.rating !== null
                          ? `${formatDecimal(att.rating, 1)}/10`
                          : "seen"
                        : "unknown"}
                    </Badge>
                  ))}
                </div>
              </div>
              <Badge
                size="xs"
                variant={ATTENDANCE_SCOPE[setRow.attendanceScope].variant}
              >
                {ATTENDANCE_SCOPE[setRow.attendanceScope].label}
              </Badge>
            </>
          )}
        </ReportList>

        <div className="space-y-4">
          <ReportList
            title="Favorites"
            count={report.favorites.length}
            empty="No rated sets recorded for this festival."
            listClassName="mt-2 divide-y divide-border"
            rowClassName="flex items-center justify-between gap-2 py-1.5"
            rows={report.favorites}
            rowKey={(fav) => fav.setKey}
          >
            {(fav) => (
              <>
                <span className="truncate font-medium text-foreground">
                  {fav.label}
                </span>
                <span className="font-mono text-foreground-strong tabular-nums">
                  {decimalOrDash(fav.averageRating)}
                </span>
              </>
            )}
          </ReportList>

          <ReportList
            title="First-time discoveries"
            count={report.discoveries.length}
            empty="Every billed act here had been seen previously."
            listClassName="mt-2 space-y-1.5"
            rowClassName="flex flex-wrap items-center justify-between gap-1.5"
            rows={report.discoveries}
            rowKey={(disc) => `${disc.artist.id}:${disc.setKey}`}
          >
            {(disc) => (
              <>
                <RecordRef entity="artist" record={disc.artist} />
                <span className="text-2xs text-muted-foreground">
                  {disc.stageLabel}
                </span>
              </>
            )}
          </ReportList>
        </div>
      </div>
    </div>
  );
}

// ─── 3. Artist history ──────────────────────────────────────────────────────

export function ArtistHistoryView({
  report,
  highlightedRowKeys,
}: {
  report: ArtistHistoryReport;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const tokens = useChartTokens();
  const { selectedArtist, summary, appearances } = report;

  const option = useMemo<EChartsCoreOption>(() => {
    const chrono = [...appearances].reverse();
    const style = reportChartStyle(tokens);
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 32, left: 40 },
      tooltip: style.tooltip("item"),
      xAxis: style.categoryAxis(
        chrono.map((a) => formatCalendarDay(a.date, "dateShort")),
      ),
      yAxis: style.valueAxis({ min: 1, max: 10 }),
      series: [
        {
          name: "Direct rating",
          type: "line",
          smooth: false,
          symbolSize: 8,
          connectNulls: false,
          data: chrono.map((a) => a.averageDirectRating),
          lineStyle: { color: tokens.palette[0], width: 2 },
          itemStyle: { color: tokens.palette[0] },
        },
      ],
    };
  }, [appearances, tokens]);

  if (!selectedArtist) {
    return (
      <EmptyState size="page">No artist appearances recorded yet.</EmptyState>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <RecordRef entity="artist" record={selectedArtist} />
        <Badge size="xs" variant="secondary">
          {report.creditConvention === "include_group_members"
            ? "Billed + group-member credits"
            : "Billed acts only"}
        </Badge>
        {selectedArtist.aliases.length > 0 && (
          <span className="text-xs text-muted-foreground">
            Aliases: {selectedArtist.aliases.join(", ")}
          </span>
        )}
        {selectedArtist.groups.map((g) => (
          <RecordRef key={g.id} entity="artist" record={g} />
        ))}
        {selectedArtist.members.map((m) => (
          <RecordRef key={m.id} entity="artist" record={m} />
        ))}
      </div>

      <KeyNumbers
        layout="strip"
        label="Performance counts"
        items={[
          countStat("Total sets", summary.totalSets),
          {
            label: "Solo / Joint",
            value: `${formatCount(summary.soloSets)} / ${formatCount(summary.jointBillSets)}`,
            context: "1 set per joint bill",
          },
          {
            label: "Live / DJ / Comedy",
            value: `${formatCount(summary.liveSets)} / ${formatCount(summary.djSets)} / ${formatCount(summary.comedySets)}`,
          },
          {
            label: "Direct / Group",
            value: `${formatCount(summary.directSets)} / ${formatCount(summary.groupCreditSets)}`,
          },
          {
            label: "Avg rating",
            value: decimalOrDash(summary.averageDirectRating),
          },
          {
            label: "First seen",
            value: summary.firstSeenDate
              ? formatCalendarDay(summary.firstSeenDate, "dateShort")
              : "—",
          },
        ]}
      />

      <ReportChart
        title={`Appearance timeline · ${selectedArtist.name}`}
        meta="Each appearance is one distinct set; missing ratings leave gaps rather than interpolating."
        rows={appearances.map((a) => ({
          key: a.setKey,
          label: `${formatCalendarDay(a.date, "dateShort")} · ${a.outing.name}`,
          value: a.averageDirectRating,
          formatValue: (v) =>
            v !== null ? `${formatDecimal(v, 1)}/10` : "Unrated",
          detail: `${a.setType.toUpperCase()} · ${a.isJointBill ? "Joint bill" : "Solo"} · ${a.creditType === "direct" ? "Billed" : "Group credit"}`,
          color: tokens.palette[0],
        }))}
        rowsLabel="Artist appearances"
        total={null}
        howCalculated={report.howCalculated}
        empty={
          appearances.length === 0 &&
          "No appearances under the selected credit convention."
        }
        height="h-[240px]"
        option={option}
        ariaLabel={`Rating timeline for ${selectedArtist.name}`}
      />

      <ReportList
        title="Recorded sets"
        count={appearances.length}
        rows={appearances}
        rowKey={(app) => app.setKey}
        highlightedRowKeys={highlightedRowKeys}
      >
        {(app, highlightBadge) => (
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCalendarDay(app.date, "dateShort")}
              </span>
              <RecordRef entity="outing" record={app.outing} />
              {highlightBadge}
              <RecordRef entity="place" record={app.effectivePlace} />
              <Badge size="xs" variant="secondary">
                {app.setType}
              </Badge>
              <Badge size="xs" variant="outline">
                {app.isJointBill ? "Joint bill" : "Solo"}
              </Badge>
              {app.creditType === "group_member" && (
                <Badge size="xs" variant="plum">
                  Group credit
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-2xs text-muted-foreground tabular-nums">
              {app.ratings.map((r) => (
                <span key={r.member.id}>
                  {r.member.name}: {decimalOrDash(r.directRating)}
                  {r.fittedStars !== null
                    ? ` (fit ${formatDecimal(r.fittedStars, 1)})`
                    : ""}
                </span>
              ))}
            </div>
          </>
        )}
      </ReportList>
    </div>
  );
}

// ─── 4. Our taste (paired set ratings) ──────────────────────────────────────

export function OurTasteView({
  report,
  scoreMode = "direct",
  sortMode = report.sort,
  highlightedRowKeys,
}: {
  report: OurTasteReport;
  scoreMode?: "direct" | "fitted";
  sortMode?: "gap" | "agreement" | "consensus";
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const labelA = report.memberA?.name ?? "Member A";
  const labelB = report.memberB?.name ?? "Member B";
  const { overlap } = report;

  const sortedRows = useMemo(() => {
    const copy = [...report.rows];
    const gapOf = (r: OurTasteReport["rows"][number]) =>
      scoreMode === "direct" ? r.directGap : r.fittedGap;
    copy.sort((a, b) => {
      if (sortMode === "agreement") {
        const ga = gapOf(a) ?? Number.POSITIVE_INFINITY;
        const gb = gapOf(b) ?? Number.POSITIVE_INFINITY;
        return ga - gb || b.date.localeCompare(a.date);
      }
      if (sortMode === "consensus") {
        const ra = a.consensusRank ?? Number.POSITIVE_INFINITY;
        const rb = b.consensusRank ?? Number.POSITIVE_INFINITY;
        return ra - rb || b.date.localeCompare(a.date);
      }
      const ga = gapOf(a) ?? -1;
      const gb = gapOf(b) ?? -1;
      return gb - ga || b.date.localeCompare(a.date);
    });
    return copy;
  }, [report.rows, scoreMode, sortMode]);

  const dumbbellItems = useMemo(
    () =>
      sortedRows
        .filter((r) =>
          scoreMode === "direct"
            ? r.directRatingA !== null || r.directRatingB !== null
            : r.fittedStarsA !== null || r.fittedStarsB !== null,
        )
        .map((r) => ({
          id: r.setKey,
          label: r.label,
          sublabel: `${formatCalendarDay(r.date, "dateShort")} · ${r.outing.name}`,
          valueA: scoreMode === "direct" ? r.directRatingA : r.fittedStarsA,
          valueB: scoreMode === "direct" ? r.directRatingB : r.fittedStarsB,
        })),
    [sortedRows, scoreMode],
  );

  const meanGap = (gap: number | null, none: string) =>
    gap !== null ? `Mean Δ ${formatDecimal(gap, 1)}` : none;
  const evidenceStat = (
    label: string,
    evidence: (typeof overlap)["memberAEvidence"],
  ) =>
    countStat(
      `${label} evidence`,
      evidence.activeComparisonsCount,
      `${formatCount(evidence.directRatingsCount)} direct ratings`,
    );

  return (
    <div className="space-y-4">
      <KeyNumbers
        layout="strip"
        label="Shared attendance totals"
        items={[
          countStat("Shared sets", overlap.sharedSetsCount),
          countStat(
            "Paired direct ratings",
            overlap.sharedDirectRatingsCount,
            meanGap(overlap.meanDirectGap, "No direct pairs"),
          ),
          countStat(
            "Paired fitted stars",
            overlap.sharedRankedSetsCount,
            meanGap(overlap.meanFittedGap, "No fitted pairs"),
          ),
          countStat(
            "Consensus pool",
            overlap.consensusPoolCount,
            `${formatCount(overlap.consensusSufficientCount)} sufficient`,
          ),
          evidenceStat(labelA, overlap.memberAEvidence),
          evidenceStat(labelB, overlap.memberBEvidence),
        ]}
      />

      <DumbbellChart
        title={
          scoreMode === "direct"
            ? `Direct set ratings · ${labelA} vs ${labelB}`
            : `Fitted preference stars · ${labelA} vs ${labelB}`
        }
        meta="Direct ratings, Bradley-Terry fitted preferences, and household consensus are kept separate."
        labelA={labelA}
        labelB={labelB}
        items={dumbbellItems}
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      />

      <ReportList
        title="Shared set ledger"
        count={sortedRows.length}
        empty="No shared sets recorded for this pair in the selected period."
        rowClassName="grid gap-2 py-2 sm:grid-cols-[minmax(0,1.5fr)_auto_auto_auto]"
        rows={sortedRows}
        rowKey={(row) => row.setKey}
        highlightedRowKeys={highlightedRowKeys}
      >
        {(row, highlightBadge) => (
          <>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-foreground-strong">
                  {row.label}
                </span>
                {highlightBadge}
                <RecordRef entity="outing" record={row.outing} />
              </div>
              <p className="font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCalendarDay(row.date, "dateShort")} · {row.setType}
              </p>
            </div>
            <div className="font-mono text-2xs text-foreground tabular-nums">
              <span className="text-muted-foreground">Direct: </span>
              {decimalOrDash(row.directRatingA)} /{" "}
              {decimalOrDash(row.directRatingB)}
              {row.directGap !== null
                ? ` (Δ ${formatDecimal(row.directGap, 1)})`
                : ""}
            </div>
            <div className="font-mono text-2xs text-foreground tabular-nums">
              <span className="text-muted-foreground">Fitted: </span>
              {decimalOrDash(row.fittedStarsA)} /{" "}
              {decimalOrDash(row.fittedStarsB)}
            </div>
            <div className="flex items-center justify-end gap-1.5 font-mono text-2xs tabular-nums">
              {row.consensusRank !== null ? (
                <Badge
                  size="xs"
                  variant={row.consensusSufficient ? "positive" : "secondary"}
                >
                  #{row.consensusRank}
                  {row.consensusStars !== null
                    ? ` · ${formatDecimal(row.consensusStars, 1)}`
                    : ""}
                </Badge>
              ) : (
                <span className="text-muted-foreground">No consensus</span>
              )}
            </div>
          </>
        )}
      </ReportList>
    </div>
  );
}

// ─── 5. Was it worth it? ────────────────────────────────────────────────────

const centsOrDash = (cents: number | null) =>
  cents !== null ? formatCurrency(cents / 100) : "—";

const worthItRowKey = (row: WorthItReport["rows"][number], index: number) =>
  `${row.outing.id}:${row.member?.id ?? index}`;

export function WorthItView({
  report,
  highlightedRowKeys,
}: {
  report: WorthItReport;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const tokens = useChartTokens();
  const { summary, rows } = report;

  const plotted = useMemo(
    () => rows.filter((r) => r.ticketCostCents !== null && r.rating !== null),
    [rows],
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const style = reportChartStyle(tokens);
    const axis = (name: string, range: object = {}) =>
      style.valueAxis({
        name,
        nameTextStyle: style.axisName,
        axisLine: style.axisLine,
        ...range,
      });
    const points = (
      name: string,
      symbolSize: number,
      slot: number,
      isVip: boolean,
    ) => ({
      name,
      type: "scatter",
      symbolSize,
      itemStyle: { color: tokens.palette[slot] },
      data: plotted
        .filter((r) => (r.tier === "vip") === isVip)
        .map((r) => ({
          value: [r.ticketCostCents! / 100, r.rating!],
          name: r.outing.name,
        })),
    });

    return {
      animation: false,
      grid: { top: 16, right: 20, bottom: 32, left: 48 },
      tooltip: {
        ...style.tooltip("item"),
        formatter: (params: {
          data?: { name?: string; value?: [number, number] };
        }) => {
          const d = params.data;
          if (!d?.value) return "";
          return tooltipRowsHtml(
            d.name ?? null,
            [
              { label: "Ticket", value: formatCurrency(d.value[0]) },
              { label: "Rating", value: `${formatDecimal(d.value[1], 1)}/10` },
            ],
            tokens,
          );
        },
      },
      xAxis: axis("Ticket ($)"),
      yAxis: axis("Rating", { min: 1, max: 10 }),
      series: [
        points("GA / Standard", 10, 0, false),
        points("VIP", 12, 1, true),
      ],
    };
  }, [plotted, tokens]);

  return (
    <div className="space-y-4">
      <KeyNumbers
        layout="strip"
        label="Ticket costs"
        items={[
          countStat(
            "Priced & rated",
            summary.pricedAndRatedCount,
            `of ${formatCount(summary.outingsCount)} attendances`,
          ),
          {
            label: "Median ticket",
            value: centsOrDash(summary.medianTicketCostCents),
          },
          {
            label: "Median / set",
            value: centsOrDash(summary.medianCostPerSetCents),
          },
          { label: "Avg rating", value: decimalOrDash(summary.averageRating) },
          countStat(
            "Missing price",
            summary.missingPriceCount,
            "No ticket amount attributed to this attendee",
          ),
          countStat("Incomplete sets", summary.incompleteAttendanceCount),
        ]}
      />

      <ReportChart
        title="Ticket cost vs outing rating"
        meta="Uses member-attributed net ticket shares; never multiplies cost by artist credits."
        rows={rows.map((row, index) => {
          const rating =
            row.rating === null
              ? "Unrated"
              : `Rating ${formatDecimal(row.rating, 1)}/10`;
          let costPerSet = "Cost per set unavailable";
          if (row.costPerAttendedSetCents !== null) {
            costPerSet = `${formatCurrency(row.costPerAttendedSetCents / 100)}/set`;
          } else if (row.ticketCostCents === null) {
            costPerSet = "Missing ticket price";
          } else if (row.attendanceIncomplete) {
            costPerSet = "Incomplete attendance";
          }
          return {
            key: worthItRowKey(row, index),
            label: row.outing.name,
            value:
              row.ticketCostCents !== null ? row.ticketCostCents / 100 : null,
            detail: `${rating} · ${costPerSet}`,
            color: tokens.palette[row.tier === "vip" ? 1 : 0],
          };
        })}
        rowsLabel="Outing ticket cost and rating"
        total={null}
        legend={[
          {
            key: "ga",
            label: "GA / Standard",
            color: paletteColor(tokens, 0),
          },
          { key: "vip", label: "VIP", color: paletteColor(tokens, 1) },
        ]}
        howCalculated={report.howCalculated}
        empty={
          plotted.length === 0 &&
          "No outings have both ticket cost and rating under these filters."
        }
        height="h-[260px]"
        option={option}
        ariaLabel="Scatter plot of ticket cost versus outing rating"
      />

      <ReportList
        title="Outing value breakdown"
        count={rows.length}
        rows={rows}
        rowKey={worthItRowKey}
        highlightedRowKeys={highlightedRowKeys}
      >
        {(row, highlightBadge) => (
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <RecordRef entity="outing" record={row.outing} />
              {highlightBadge}
              <RecordRef entity="ledgerParty" record={row.member} />
              {row.tier && (
                <Badge size="xs" variant="outline">
                  {row.tier.toUpperCase()}
                </Badge>
              )}
              {row.ticketCostCents === null && (
                <Badge size="xs" variant="secondary">
                  Missing price
                </Badge>
              )}
              {row.attendanceIncomplete && (
                <Badge size="xs" variant="warning">
                  Incomplete set attendance
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-3 font-mono tabular-nums">
              <span>
                {row.ticketCostCents !== null ? (
                  <CurrencyValue value={row.ticketCostCents / 100} />
                ) : (
                  "—"
                )}
              </span>
              <span className="text-muted-foreground">
                {row.costPerAttendedSetCents !== null
                  ? `${formatCurrency(row.costPerAttendedSetCents / 100)}/set`
                  : `${formatCount(row.attendedSetCount)}/${formatCount(row.totalOutingSetCount)} sets`}
              </span>
              <span className="font-semibold text-foreground-strong">
                {row.rating !== null
                  ? `${formatDecimal(row.rating, 1)}/10`
                  : "—"}
              </span>
            </div>
          </>
        )}
      </ReportList>
    </div>
  );
}

// ─── 6. Places we've been ───────────────────────────────────────────────────

export function PlacesView({
  report,
  highlightedRowKeys,
}: {
  report: PlacesReport;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const { summary } = report;
  return (
    <div className="space-y-4">
      <KeyNumbers
        layout="strip"
        label="Venue visit totals"
        items={[
          countStat("Total visits", summary.totalVisits),
          countStat(
            "Mapped venues",
            summary.mappedPlacesCount,
            countLabel(summary.clustersCount, "map cluster"),
          ),
          countStat("Unmapped venues", summary.unmappedPlacesCount),
          countStat("Repeat venues", summary.repeatVenuesCount),
          countStat("Cities", summary.citiesCount),
        ]}
      />

      <VenueMapChart
        clusters={report.clusters}
        unmappedCount={summary.unmappedPlacesCount}
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <ReportList
          title="Venue rankings"
          count={report.venues.length}
          rowClassName="flex items-start justify-between gap-3 py-2"
          rows={report.venues}
          rowKey={(v) => v.place.id}
          highlightedRowKeys={highlightedRowKeys}
        >
          {(v, highlightBadge) => (
            <>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <RecordRef entity="place" record={v.place} />
                {highlightBadge}
                {v.parentPlace && (
                  <span className="text-2xs text-muted-foreground">
                    in <RecordRef entity="place" record={v.parentPlace} />
                  </span>
                )}
                {v.childVenueCount > 0 && (
                  <Badge size="xs" variant="secondary">
                    Rolls up {countLabel(v.childVenueCount, "sub-venue")}
                  </Badge>
                )}
                {v.stageOverrideSetCount > 0 && (
                  <Badge size="xs" variant="outline">
                    {countLabel(v.stageOverrideSetCount, "stage override")}
                  </Badge>
                )}
              </div>
              <span className="shrink-0 font-mono whitespace-nowrap text-muted-foreground tabular-nums">
                {countLabel(v.visitCount, "visit")}
                {v.repeatVisitCount > 0
                  ? ` (${formatCount(v.repeatVisitCount)} repeat)`
                  : ""}{" "}
                · {countLabel(v.setCount, "set")}
              </span>
            </>
          )}
        </ReportList>

        <div className="space-y-4">
          <ReportList
            title="City rankings"
            count={report.cities.length}
            rowClassName="flex items-center justify-between gap-3 py-2"
            rows={report.cities}
            rowKey={(c) => c.locality}
          >
            {(c) => (
              <>
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {c.locality}
                </span>
                <span className="shrink-0 font-mono whitespace-nowrap text-muted-foreground tabular-nums">
                  {countLabel(c.visitCount, "visit")} ·{" "}
                  {countLabel(c.venueCount, "venue")} ·{" "}
                  {countLabel(c.setCount, "set")}
                </span>
              </>
            )}
          </ReportList>

          {report.unmappedPlaces.length > 0 && (
            <ReportList
              tone="warning"
              title="Unmapped places"
              count={report.unmappedPlaces.length}
              note={
                <p className="mt-1 text-2xs text-muted-foreground">
                  No recorded or inherited coordinates. Add latitude and
                  longitude on the Place record to plot them offline.
                </p>
              }
              listClassName="mt-2 divide-y divide-border"
              rowClassName="flex items-center justify-between gap-3 py-1.5"
              rows={report.unmappedPlaces}
              rowKey={(u) => u.place.id}
            >
              {(u) => (
                <>
                  <div className="min-w-0 flex-1">
                    <RecordRef entity="place" record={u.place} />
                  </div>
                  <span className="shrink-0 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
                    {countLabel(u.visitCount, "visit")}
                  </span>
                </>
              )}
            </ReportList>
          )}
        </div>
      </div>
    </div>
  );
}
