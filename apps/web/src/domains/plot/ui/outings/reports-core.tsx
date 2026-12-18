import type {
  ArtistHistoryReport,
  FestivalRecapReport,
  OurTasteReport,
  PlacesReport,
  WorthItReport,
  YearInMusicReport,
} from "@cubby/schemas/plot";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { EChart } from "~/ui/data-ink/echarts";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Panel } from "~/ui/surfaces/panel";

import { DumbbellChart } from "./dumbbell-chart";
import {
  HowCalculatedDisclosure,
  OutingStatStrip,
} from "./how-calculated-disclosure";
import { MatrixHeatmapChart } from "./matrix-heatmap-chart";
import { VenueMapChart } from "./venue-map-chart";

// ─── 1. My year in music ────────────────────────────────────────────────────

export function YearInMusicView({ report }: { report: YearInMusicReport }) {
  const tokens = useChartTokens();
  const { summary, monthly, artists, outings } = report;

  const option = useMemo<EChartsCoreOption>(() => {
    const months = monthly.map((m) => m.month);
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 28, left: 40 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "category",
        data: months,
        axisLine: { lineStyle: { color: tokens.border } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        minInterval: 1,
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      series: [
        {
          name: "First sightings",
          type: "bar",
          stack: "sets",
          data: monthly.map((m) => m.firstSightingsCount),
          itemStyle: { color: tokens.palette[0], borderRadius: [0, 0, 0, 0] },
        },
        {
          name: "Repeat acts",
          type: "bar",
          stack: "sets",
          data: monthly.map((m) => m.repeatsCount),
          itemStyle: { color: tokens.palette[1], borderRadius: [3, 3, 0, 0] },
        },
        {
          name: "Sets seen",
          type: "line",
          smooth: false,
          symbolSize: 6,
          data: monthly.map((m) => m.setsCount),
          lineStyle: { color: tokens.palette[2], width: 2 },
          itemStyle: { color: tokens.palette[2] },
        },
      ],
    };
  }, [monthly, tokens]);

  const rows: ChartRowsDatum[] = useMemo(
    () =>
      monthly.map((m) => ({
        key: m.month,
        label: m.month,
        value: m.setsCount,
        detail: `${formatCount(m.showsCount)} shows · ${formatCount(m.festivalsCount)} festivals · ${formatCount(m.firstSightingsCount)} first sightings`,
        color: tokens.palette[0],
      })),
    [monthly, tokens.palette],
  );

  return (
    <div className="space-y-4">
      <OutingStatStrip
        items={[
          { label: "Shows", value: formatCount(summary.showsCount) },
          {
            label: "Festivals",
            value: formatCount(summary.festivalsCount),
            detail: "Counted once each",
          },
          {
            label: "Sets seen",
            value: formatCount(summary.setsCount),
            detail:
              summary.unconfirmedSetsCount > 0
                ? `${formatCount(summary.unconfirmedSetsCount)} unconfirmed`
                : "Confirmed attendance",
          },
          { label: "Unique acts", value: formatCount(summary.uniqueActsCount) },
          {
            label: "First sightings",
            value: formatCount(summary.firstSightingsCount),
            detail: "Across all history",
          },
          { label: "Repeats", value: formatCount(summary.repeatsCount) },
        ]}
      />

      <ChartCard
        title="Monthly live music activity"
        meta="First sightings are resolved across all known history before filtering to this period."
        rows={rows}
        rowsLabel="Monthly sets and sightings"
        formatValue={(v) => `${formatCount(v)} sets`}
        legend={
          <ChartInlineLegend
            items={[
              {
                key: "first",
                label: "First sightings",
                value: formatCount(summary.firstSightingsCount),
                color: tokens.palette[0] ?? "var(--chart-1)",
              },
              {
                key: "repeat",
                label: "Repeats",
                value: formatCount(summary.repeatsCount),
                color: tokens.palette[1] ?? "var(--chart-2)",
              },
              {
                key: "sets",
                label: "Sets seen",
                value: formatCount(summary.setsCount),
                color: tokens.palette[2] ?? "var(--chart-3)",
              },
            ]}
          />
        }
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      >
        {monthly.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No outings recorded in this date range.
          </p>
        ) : (
          <div className="h-[260px] w-full">
            <EChart
              option={option}
              ariaLabel="Monthly shows, first sightings, repeats, and sets seen"
            />
          </div>
        )}
      </ChartCard>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel tone="default" flush className="p-3.5">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Artists seen ({formatCount(artists.length)})
          </h3>
          {artists.length === 0 ? (
            <p className="mt-3 text-xs text-muted-foreground">
              No artist credits recorded in this period.
            </p>
          ) : (
            <ul className="mt-2.5 divide-y divide-border">
              {artists.slice(0, 25).map((row) => (
                <li
                  key={row.artist.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <EntityRefLink
                      entity="artist"
                      id={row.artist.id}
                      name={row.artist.name}
                    />
                    {row.isFirstSightingInWindow ? (
                      <Badge variant="positive" size="xs">
                        First sighting
                      </Badge>
                    ) : (
                      <Badge variant="secondary" size="xs">
                        Repeat
                      </Badge>
                    )}
                    {row.groupCreditSetsInWindow > 0 ? (
                      <Badge variant="outline" size="xs">
                        +{formatCount(row.groupCreditSetsInWindow)} group
                      </Badge>
                    ) : null}
                  </div>
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {formatCount(row.setsInWindow)} in window ·{" "}
                    {formatCount(row.totalSetsEver)} total · first{" "}
                    {formatCalendarDay(row.firstSeenDate, "dateShort")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel tone="default" flush className="p-3.5">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Outings in period ({formatCount(outings.length)})
          </h3>
          {outings.length === 0 ? (
            <p className="mt-3 text-xs text-muted-foreground">
              No outings in this period.
            </p>
          ) : (
            <ul className="mt-2.5 divide-y divide-border">
              {outings.map((o) => (
                <li
                  key={o.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <EntityRefLink entity="outing" id={o.id} name={o.name} />
                    {o.kind === "festival" ? (
                      <Badge variant="plum" size="xs">
                        Festival
                      </Badge>
                    ) : null}
                    {o.place ? (
                      <EntityRefLink
                        entity="place"
                        id={o.place.id}
                        name={o.place.name}
                      />
                    ) : null}
                  </div>
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {formatCalendarDay(o.startDate, "dateShort")} ·{" "}
                    {formatCount(o.setCount)} sets
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

// ─── 2. Festival recap ──────────────────────────────────────────────────────

export function FestivalRecapView({ report }: { report: FestivalRecapReport }) {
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

  if (!report.selectedFestival) {
    return (
      <Panel tone="default" flush className="p-6 text-center">
        <p className="text-sm text-muted-foreground">
          No festival outings recorded yet.
        </p>
      </Panel>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <EntityRefLink
            entity="outing"
            id={report.selectedFestival.id}
            name={report.selectedFestival.name}
          />
          {report.selectedFestival.place ? (
            <EntityRefLink
              entity="place"
              id={report.selectedFestival.place.id}
              name={report.selectedFestival.place.name}
            />
          ) : null}
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatCalendarDay(report.selectedFestival.startDate, "dateShort")}
            {report.selectedFestival.endDate
              ? ` – ${formatCalendarDay(report.selectedFestival.endDate, "dateShort")}`
              : ""}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {report.attendanceSummary.festivalAttendees.map((member) => (
            <EntityRefLink
              key={member.id}
              entity="ledgerParty"
              id={member.id}
              name={member.name}
            />
          ))}
        </div>
      </div>

      <OutingStatStrip
        items={[
          {
            label: "Sets recorded",
            value: formatCount(report.sets.length),
            detail:
              report.attendanceSummary.unrecordedSetsCount > 0
                ? `${formatCount(report.attendanceSummary.unrecordedSetsCount)} unrecorded`
                : undefined,
          },
          { label: "Days", value: formatCount(report.days.length) },
          { label: "Stages", value: formatCount(report.stages.length) },
          {
            label: "Shared sets",
            value: formatCount(report.attendanceSummary.sharedSetsCount),
          },
          {
            label: "Individual sets",
            value: formatCount(report.attendanceSummary.individualSetsCount),
          },
          {
            label: "Discoveries",
            value: formatCount(report.discoveries.length),
          },
        ]}
      />

      <MatrixHeatmapChart
        title="Day × stage attendance"
        meta={report.attendanceSummary.note}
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
        <Panel tone="default" flush className="p-3.5 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Set list in recorded order ({formatCount(visibleSets.length)})
            </h3>
            {selectedCell ? (
              <Badge variant="info" size="xs">
                Filtered: {formatCalendarDay(selectedCell.day, "monthDay")} ·{" "}
                {selectedCell.stage}
              </Badge>
            ) : null}
          </div>
          <ul className="mt-2.5 divide-y divide-border">
            {visibleSets.map((setRow) => (
              <li
                key={setRow.setKey}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                      {formatCalendarDay(setRow.date, "monthDay")}
                    </span>
                    <Badge variant="secondary" size="xs">
                      {setRow.stageLabel}
                    </Badge>
                    {setRow.artists.length > 0 ? (
                      setRow.artists.map((a) => (
                        <EntityRefLink
                          key={a.id}
                          entity="artist"
                          id={a.id}
                          name={a.name}
                        />
                      ))
                    ) : (
                      <span className="font-medium text-foreground">
                        {setRow.label}
                      </span>
                    )}
                    {setRow.isDiscovery ? (
                      <Badge variant="positive" size="xs">
                        Discovery
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {setRow.attendees.map((att) => (
                      <Badge
                        key={att.member.id}
                        variant={
                          att.status === "recorded" ? "outline" : "secondary"
                        }
                        size="xs"
                      >
                        {att.member.name}:{" "}
                        {att.status === "recorded"
                          ? att.rating !== null
                            ? `${att.rating.toFixed(1)}/10`
                            : "seen"
                          : "unknown"}
                      </Badge>
                    ))}
                  </div>
                </div>
                <Badge
                  variant={
                    setRow.attendanceScope === "shared"
                      ? "info"
                      : setRow.attendanceScope === "individual"
                        ? "outline"
                        : "secondary"
                  }
                  size="xs"
                >
                  {setRow.attendanceScope === "shared"
                    ? "Shared"
                    : setRow.attendanceScope === "individual"
                      ? "Individual"
                      : "Unrecorded"}
                </Badge>
              </li>
            ))}
          </ul>
        </Panel>

        <div className="space-y-4">
          <Panel tone="default" flush className="p-3.5">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Favorites ({formatCount(report.favorites.length)})
            </h3>
            {report.favorites.length === 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">
                No rated sets recorded for this festival.
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-border">
                {report.favorites.map((fav) => (
                  <li
                    key={fav.setKey}
                    className="flex items-center justify-between gap-2 py-1.5 text-xs"
                  >
                    <span className="truncate font-medium text-foreground">
                      {fav.label}
                    </span>
                    <span className="font-mono text-foreground-strong tabular-nums">
                      {fav.averageRating?.toFixed(1)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel tone="default" flush className="p-3.5">
            <h3 className="text-sm font-semibold text-foreground-strong">
              First-time discoveries ({formatCount(report.discoveries.length)})
            </h3>
            {report.discoveries.length === 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Every billed act here had been seen previously.
              </p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {report.discoveries.map((disc) => (
                  <li
                    key={`${disc.artist.id}:${disc.setKey}`}
                    className="flex flex-wrap items-center justify-between gap-1.5 text-xs"
                  >
                    <EntityRefLink
                      entity="artist"
                      id={disc.artist.id}
                      name={disc.artist.name}
                    />
                    <span className="text-2xs text-muted-foreground">
                      {disc.stageLabel}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}

// ─── 3. Artist history ──────────────────────────────────────────────────────

export function ArtistHistoryView({ report }: { report: ArtistHistoryReport }) {
  const tokens = useChartTokens();
  const { selectedArtist, summary, appearances } = report;

  const option = useMemo<EChartsCoreOption>(() => {
    const chrono = [...appearances].reverse();
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 32, left: 40 },
      tooltip: {
        trigger: "item",
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "category",
        data: chrono.map((a) => formatCalendarDay(a.date, "dateShort")),
        axisLine: { lineStyle: { color: tokens.border } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        min: 1,
        max: 10,
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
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

  const rows: ChartRowsDatum[] = useMemo(
    () =>
      appearances.map((a) => ({
        key: a.setKey,
        label: `${formatCalendarDay(a.date, "dateShort")} · ${a.outing.name}`,
        value: a.averageDirectRating,
        formatValue: (v) => (v !== null ? `${v.toFixed(1)}/10` : "Unrated"),
        detail: `${a.setType.toUpperCase()} · ${a.isJointBill ? "Joint bill" : "Solo"} · ${a.creditType === "direct" ? "Billed" : "Group credit"}`,
        color: tokens.palette[0],
      })),
    [appearances, tokens.palette],
  );

  if (!selectedArtist) {
    return (
      <Panel tone="default" flush className="p-6 text-center">
        <p className="text-sm text-muted-foreground">
          No artist appearances recorded yet.
        </p>
      </Panel>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <EntityRefLink
          entity="artist"
          id={selectedArtist.id}
          name={selectedArtist.name}
        />
        <Badge variant="secondary" size="xs">
          {report.creditConvention === "include_group_members"
            ? "Billed + group-member credits"
            : "Billed acts only"}
        </Badge>
        {selectedArtist.aliases.length > 0 ? (
          <span className="text-xs text-muted-foreground">
            Aliases: {selectedArtist.aliases.join(", ")}
          </span>
        ) : null}
        {selectedArtist.groups.map((g) => (
          <EntityRefLink key={g.id} entity="artist" id={g.id} name={g.name} />
        ))}
        {selectedArtist.members.map((m) => (
          <EntityRefLink key={m.id} entity="artist" id={m.id} name={m.name} />
        ))}
      </div>

      <OutingStatStrip
        items={[
          { label: "Total sets", value: formatCount(summary.totalSets) },
          {
            label: "Solo / Joint",
            value: `${formatCount(summary.soloSets)} / ${formatCount(summary.jointBillSets)}`,
            detail: "1 set per joint bill",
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
            value:
              summary.averageDirectRating !== null
                ? summary.averageDirectRating.toFixed(1)
                : "—",
          },
          {
            label: "First seen",
            value: summary.firstSeenDate
              ? formatCalendarDay(summary.firstSeenDate, "dateShort")
              : "—",
          },
        ]}
      />

      <ChartCard
        title={`Appearance timeline · ${selectedArtist.name}`}
        meta="Each appearance is one distinct set; missing ratings leave gaps rather than interpolating."
        rows={rows}
        rowsLabel="Artist appearances"
        total={null}
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      >
        {appearances.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No appearances under the selected credit convention.
          </p>
        ) : (
          <div className="h-[240px] w-full">
            <EChart
              option={option}
              ariaLabel={`Rating timeline for ${selectedArtist.name}`}
            />
          </div>
        )}
      </ChartCard>

      <Panel tone="default" flush className="p-3.5">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Recorded sets ({formatCount(appearances.length)})
        </h3>
        <ul className="mt-2.5 divide-y divide-border">
          {appearances.map((app) => (
            <li
              key={app.setKey}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatCalendarDay(app.date, "dateShort")}
                </span>
                <EntityRefLink
                  entity="outing"
                  id={app.outing.id}
                  name={app.outing.name}
                />
                {app.effectivePlace ? (
                  <EntityRefLink
                    entity="place"
                    id={app.effectivePlace.id}
                    name={app.effectivePlace.name}
                  />
                ) : null}
                <Badge variant="secondary" size="xs">
                  {app.setType}
                </Badge>
                <Badge variant="outline" size="xs">
                  {app.isJointBill ? "Joint bill" : "Solo"}
                </Badge>
                {app.creditType === "group_member" ? (
                  <Badge variant="plum" size="xs">
                    Group credit
                  </Badge>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-2xs text-muted-foreground tabular-nums">
                {app.ratings.map((r) => (
                  <span key={r.member.id}>
                    {r.member.name}:{" "}
                    {r.directRating !== null ? r.directRating.toFixed(1) : "—"}
                    {r.fittedStars !== null
                      ? ` (fit ${r.fittedStars.toFixed(1)})`
                      : ""}
                  </span>
                ))}
              </div>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}

// ─── 4. Our taste (paired set ratings) ──────────────────────────────────────

export function OurTasteView({ report }: { report: OurTasteReport }) {
  const [scoreMode, setScoreMode] = useState<"direct" | "fitted">("direct");
  const [sortMode, setSortMode] = useState<"gap" | "agreement" | "consensus">(
    report.sort,
  );

  const labelA = report.memberA?.name ?? "Member A";
  const labelB = report.memberB?.name ?? "Member B";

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

  return (
    <div className="space-y-4">
      <OutingStatStrip
        items={[
          {
            label: "Shared sets",
            value: formatCount(report.overlap.sharedSetsCount),
          },
          {
            label: "Paired direct ratings",
            value: formatCount(report.overlap.sharedDirectRatingsCount),
            detail:
              report.overlap.meanDirectGap !== null
                ? `Mean Δ ${report.overlap.meanDirectGap.toFixed(1)}`
                : "No direct pairs",
          },
          {
            label: "Paired fitted stars",
            value: formatCount(report.overlap.sharedRankedSetsCount),
            detail:
              report.overlap.meanFittedGap !== null
                ? `Mean Δ ${report.overlap.meanFittedGap.toFixed(1)}`
                : "No fitted pairs",
          },
          {
            label: "Consensus pool",
            value: formatCount(report.overlap.consensusPoolCount),
            detail: `${formatCount(report.overlap.consensusSufficientCount)} sufficient`,
          },
          {
            label: `${labelA} evidence`,
            value: formatCount(
              report.overlap.memberAEvidence.activeComparisonsCount,
            ),
            detail: `${formatCount(report.overlap.memberAEvidence.directRatingsCount)} direct ratings`,
          },
          {
            label: `${labelB} evidence`,
            value: formatCount(
              report.overlap.memberBEvidence.activeComparisonsCount,
            ),
            detail: `${formatCount(report.overlap.memberBEvidence.directRatingsCount)} direct ratings`,
          },
        ]}
      />

      <DumbbellChart
        title={
          scoreMode === "direct"
            ? `Direct set ratings · ${labelA} vs ${labelB}`
            : `Fitted preference stars · ${labelA} vs ${labelB}`
        }
        meta="Direct ratings, Bradley-Terry fitted preferences, and household consensus are kept separate."
        controls={
          <div className="flex flex-wrap items-center gap-1.5">
            <Picker
              mode="segmented"
              compact
              label="Rating basis"
              value={scoreMode}
              onValueChange={(v) => {
                if (v === "direct" || v === "fitted") setScoreMode(v);
              }}
              options={[
                { value: "direct", label: "Direct" },
                { value: "fitted", label: "Fitted" },
              ]}
            />
            <Picker
              mode="segmented"
              compact
              label="Sort paired sets"
              value={sortMode}
              onValueChange={(v) => {
                if (v === "gap" || v === "agreement" || v === "consensus") {
                  setSortMode(v);
                }
              }}
              options={[
                { value: "gap", label: "Largest gap" },
                { value: "agreement", label: "Agreement" },
                { value: "consensus", label: "Consensus" },
              ]}
            />
          </div>
        }
        labelA={labelA}
        labelB={labelB}
        items={dumbbellItems}
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      />

      <Panel tone="default" flush className="p-3.5">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Shared set ledger ({formatCount(sortedRows.length)})
        </h3>
        {sortedRows.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No shared sets recorded for this pair in the selected period.
          </p>
        ) : (
          <ul className="mt-2.5 divide-y divide-border">
            {sortedRows.map((row) => (
              <li
                key={row.setKey}
                className="grid gap-2 py-2 text-xs sm:grid-cols-[minmax(0,1.5fr)_auto_auto_auto]"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground-strong">
                      {row.label}
                    </span>
                    <EntityRefLink
                      entity="outing"
                      id={row.outing.id}
                      name={row.outing.name}
                    />
                  </div>
                  <p className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCalendarDay(row.date, "dateShort")} · {row.setType}
                  </p>
                </div>
                <div className="font-mono text-2xs text-foreground tabular-nums">
                  <span className="text-muted-foreground">Direct: </span>
                  {row.directRatingA !== null
                    ? row.directRatingA.toFixed(1)
                    : "—"}{" "}
                  /{" "}
                  {row.directRatingB !== null
                    ? row.directRatingB.toFixed(1)
                    : "—"}
                  {row.directGap !== null
                    ? ` (Δ ${row.directGap.toFixed(1)})`
                    : ""}
                </div>
                <div className="font-mono text-2xs text-foreground tabular-nums">
                  <span className="text-muted-foreground">Fitted: </span>
                  {row.fittedStarsA !== null
                    ? row.fittedStarsA.toFixed(1)
                    : "—"}{" "}
                  /{" "}
                  {row.fittedStarsB !== null
                    ? row.fittedStarsB.toFixed(1)
                    : "—"}
                </div>
                <div className="flex items-center justify-end gap-1.5 font-mono text-2xs tabular-nums">
                  {row.consensusRank !== null ? (
                    <Badge
                      variant={
                        row.consensusSufficient ? "positive" : "secondary"
                      }
                      size="xs"
                    >
                      #{row.consensusRank}
                      {row.consensusStars !== null
                        ? ` · ${row.consensusStars.toFixed(1)}`
                        : ""}
                    </Badge>
                  ) : (
                    <span className="text-muted-foreground">No consensus</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

// ─── 5. Was it worth it? ────────────────────────────────────────────────────

export function WorthItView({ report }: { report: WorthItReport }) {
  const tokens = useChartTokens();
  const [tierFilter, setTierFilter] = useState<"all" | "ga" | "vip">(
    report.filters.tier ?? "all",
  );
  const [kindFilter, setKindFilter] = useState<"all" | "festival">(
    report.filters.festivalsOnly ? "festival" : "all",
  );

  const filteredRows = useMemo(
    () =>
      report.rows.filter((r) => {
        if (tierFilter !== "all" && r.tier !== tierFilter) return false;
        if (kindFilter === "festival" && r.outing.kind !== "festival")
          return false;
        return true;
      }),
    [report.rows, tierFilter, kindFilter],
  );

  const plotted = useMemo(
    () =>
      filteredRows.filter(
        (r) => r.ticketCostCents !== null && r.rating !== null,
      ),
    [filteredRows],
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const gaPoints = plotted
      .filter((r) => r.tier !== "vip")
      .map((r) => ({
        value: [r.ticketCostCents! / 100, r.rating!],
        name: r.outing.name,
      }));
    const vipPoints = plotted
      .filter((r) => r.tier === "vip")
      .map((r) => ({
        value: [r.ticketCostCents! / 100, r.rating!],
        name: r.outing.name,
      }));

    return {
      animation: false,
      grid: { top: 16, right: 20, bottom: 32, left: 48 },
      tooltip: {
        trigger: "item",
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
        formatter: (params: {
          data?: { name?: string; value?: [number, number] };
        }) => {
          const d = params.data;
          if (!d?.value) return "";
          return `${d.name ?? ""}<br/>Ticket: ${formatCurrency(d.value[0])}<br/>Rating: ${d.value[1].toFixed(1)}/10`;
        },
      },
      xAxis: {
        type: "value",
        name: "Ticket ($)",
        nameTextStyle: { color: tokens.mutedForeground, fontSize: 11 },
        axisLine: { lineStyle: { color: tokens.border } },
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        min: 1,
        max: 10,
        name: "Rating",
        nameTextStyle: { color: tokens.mutedForeground, fontSize: 11 },
        axisLine: { lineStyle: { color: tokens.border } },
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      series: [
        {
          name: "GA / Standard",
          type: "scatter",
          symbolSize: 10,
          itemStyle: { color: tokens.palette[0] },
          data: gaPoints,
        },
        {
          name: "VIP",
          type: "scatter",
          symbolSize: 12,
          itemStyle: { color: tokens.palette[1] },
          data: vipPoints,
        },
      ],
    };
  }, [plotted, tokens]);

  const rows: ChartRowsDatum[] = useMemo(
    () =>
      filteredRows.map((r, idx) => ({
        key: `${r.outing.id}:${r.member?.id ?? idx}`,
        label: r.outing.name,
        value: r.ticketCostCents !== null ? r.ticketCostCents / 100 : null,
        detail: `${r.rating !== null ? `Rating ${r.rating.toFixed(1)}/10` : "Unrated"} · ${r.costPerAttendedSetCents !== null ? `${formatCurrency(r.costPerAttendedSetCents / 100)}/set` : "Incomplete attendance"}`,
        color: r.tier === "vip" ? tokens.palette[1] : tokens.palette[0],
      })),
    [filteredRows, tokens.palette],
  );

  const filteredSummary = useMemo(() => {
    const pricedAndRated = filteredRows.filter(
      (r) => r.ticketCostCents !== null && r.rating !== null,
    );
    const ticketCosts = filteredRows
      .map((r) => r.ticketCostCents)
      .filter((c): c is number => c !== null)
      .sort((a, b) => a - b);
    const perSetCosts = filteredRows
      .map((r) => r.costPerAttendedSetCents)
      .filter((c): c is number => c !== null)
      .sort((a, b) => a - b);
    const ratings = filteredRows
      .map((r) => r.rating)
      .filter((r): r is number => r !== null);
    const medianOf = (sorted: number[]) => {
      if (sorted.length === 0) return null;
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 1
        ? sorted[mid]!
        : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
    };
    return {
      outingsCount: filteredRows.length,
      pricedAndRatedCount: pricedAndRated.length,
      missingPriceCount: filteredRows.filter((r) => r.ticketCostCents === null)
        .length,
      historicalFallbackCount: filteredRows.filter(
        (r) => r.ticketPriceSource === "historical",
      ).length,
      incompleteAttendanceCount: filteredRows.filter(
        (r) => r.attendanceIncomplete,
      ).length,
      medianTicketCostCents: medianOf(ticketCosts),
      medianCostPerSetCents: medianOf(perSetCosts),
      averageRating:
        ratings.length > 0
          ? ratings.reduce((sum, v) => sum + v, 0) / ratings.length
          : null,
    };
  }, [filteredRows]);

  return (
    <div className="space-y-4">
      <OutingStatStrip
        items={[
          {
            label: "Priced & rated",
            value: formatCount(filteredSummary.pricedAndRatedCount),
            detail: `of ${formatCount(filteredSummary.outingsCount)} attendances`,
          },
          {
            label: "Median ticket",
            value:
              filteredSummary.medianTicketCostCents !== null
                ? formatCurrency(filteredSummary.medianTicketCostCents / 100)
                : "—",
          },
          {
            label: "Median / set",
            value:
              filteredSummary.medianCostPerSetCents !== null
                ? formatCurrency(filteredSummary.medianCostPerSetCents / 100)
                : "—",
          },
          {
            label: "Avg rating",
            value:
              filteredSummary.averageRating !== null
                ? filteredSummary.averageRating.toFixed(1)
                : "—",
          },
          {
            label: "Missing price",
            value: formatCount(filteredSummary.missingPriceCount),
            detail: `${formatCount(filteredSummary.historicalFallbackCount)} historical fallback`,
          },
          {
            label: "Incomplete sets",
            value: formatCount(filteredSummary.incompleteAttendanceCount),
          },
        ]}
      />

      <ChartCard
        title="Ticket cost vs outing rating"
        meta="Uses member-attributed net ticket shares; never multiplies cost by artist credits."
        controls={
          <div className="flex flex-wrap items-center gap-1.5">
            <Picker
              mode="segmented"
              compact
              label="Ticket tier"
              value={tierFilter}
              onValueChange={(v) => {
                if (v === "all" || v === "ga" || v === "vip") setTierFilter(v);
              }}
              options={[
                { value: "all", label: "All tiers" },
                { value: "ga", label: "GA" },
                { value: "vip", label: "VIP" },
              ]}
            />
            <Picker
              mode="segmented"
              compact
              label="Outing type"
              value={kindFilter}
              onValueChange={(v) => {
                if (v === "all" || v === "festival") setKindFilter(v);
              }}
              options={[
                { value: "all", label: "All" },
                { value: "festival", label: "Festivals" },
              ]}
            />
          </div>
        }
        rows={rows}
        rowsLabel="Outing ticket cost and rating"
        total={null}
        legend={
          <ChartInlineLegend
            items={[
              {
                key: "ga",
                label: "GA / Standard",
                color: tokens.palette[0] ?? "var(--chart-1)",
              },
              {
                key: "vip",
                label: "VIP",
                color: tokens.palette[1] ?? "var(--chart-2)",
              },
            ]}
          />
        }
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      >
        {plotted.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No outings have both ticket cost and rating under these filters.
          </p>
        ) : (
          <div className="h-[260px] w-full">
            <EChart
              option={option}
              ariaLabel="Scatter plot of ticket cost versus outing rating"
            />
          </div>
        )}
      </ChartCard>

      <Panel tone="default" flush className="p-3.5">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Outing value breakdown ({formatCount(filteredRows.length)})
        </h3>
        <ul className="mt-2.5 divide-y divide-border">
          {filteredRows.map((row, idx) => (
            <li
              key={`${row.outing.id}:${row.member?.id ?? idx}`}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <EntityRefLink
                  entity="outing"
                  id={row.outing.id}
                  name={row.outing.name}
                />
                {row.member ? (
                  <EntityRefLink
                    entity="ledgerParty"
                    id={row.member.id}
                    name={row.member.name}
                  />
                ) : null}
                {row.tier ? (
                  <Badge variant="outline" size="xs">
                    {row.tier.toUpperCase()}
                  </Badge>
                ) : null}
                {row.ticketPriceSource === "historical" ? (
                  <Badge variant="warning" size="xs">
                    Historical fallback
                  </Badge>
                ) : null}
                {row.ticketCostCents === null ? (
                  <Badge variant="secondary" size="xs">
                    Missing price
                  </Badge>
                ) : null}
                {row.attendanceIncomplete ? (
                  <Badge variant="warning" size="xs">
                    Incomplete set attendance
                  </Badge>
                ) : null}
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
                  {row.rating !== null ? `${row.rating.toFixed(1)}/10` : "—"}
                </span>
              </div>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}

// ─── 6. Places we've been ───────────────────────────────────────────────────

export function PlacesView({ report }: { report: PlacesReport }) {
  return (
    <div className="space-y-4">
      <OutingStatStrip
        items={[
          {
            label: "Total visits",
            value: formatCount(report.summary.totalVisits),
          },
          {
            label: "Mapped venues",
            value: formatCount(report.summary.mappedPlacesCount),
            detail: `${formatCount(report.summary.clustersCount)} map clusters`,
          },
          {
            label: "Unmapped venues",
            value: formatCount(report.summary.unmappedPlacesCount),
          },
          {
            label: "Repeat venues",
            value: formatCount(report.summary.repeatVenuesCount),
          },
          { label: "Cities", value: formatCount(report.summary.citiesCount) },
        ]}
      />

      <VenueMapChart
        clusters={report.clusters}
        unmappedCount={report.summary.unmappedPlacesCount}
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel tone="default" flush className="p-3.5">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Venue rankings ({formatCount(report.venues.length)})
          </h3>
          <ul className="mt-2.5 divide-y divide-border">
            {report.venues.map((v) => (
              <li
                key={v.place.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <EntityRefLink
                    entity="place"
                    id={v.place.id}
                    name={v.place.name}
                  />
                  {v.parentPlace ? (
                    <span className="text-2xs text-muted-foreground">
                      in{" "}
                      <EntityRefLink
                        entity="place"
                        id={v.parentPlace.id}
                        name={v.parentPlace.name}
                      />
                    </span>
                  ) : null}
                  {v.childVenueCount > 0 ? (
                    <Badge variant="secondary" size="xs">
                      Rolls up {formatCount(v.childVenueCount)} sub-venues
                    </Badge>
                  ) : null}
                  {v.stageOverrideSetCount > 0 ? (
                    <Badge variant="outline" size="xs">
                      {formatCount(v.stageOverrideSetCount)} stage overrides
                    </Badge>
                  ) : null}
                </div>
                <span className="font-mono text-muted-foreground tabular-nums">
                  {formatCount(v.visitCount)} visits
                  {v.repeatVisitCount > 0
                    ? ` (${formatCount(v.repeatVisitCount)} repeat)`
                    : ""}{" "}
                  · {formatCount(v.setCount)} sets
                </span>
              </li>
            ))}
          </ul>
        </Panel>

        <div className="space-y-4">
          <Panel tone="default" flush className="p-3.5">
            <h3 className="text-sm font-semibold text-foreground-strong">
              City rankings ({formatCount(report.cities.length)})
            </h3>
            <ul className="mt-2.5 divide-y divide-border">
              {report.cities.map((c) => (
                <li
                  key={c.locality}
                  className="flex items-center justify-between gap-2 py-2 text-xs"
                >
                  <span className="font-medium text-foreground">
                    {c.locality}
                  </span>
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {formatCount(c.visitCount)} visits ·{" "}
                    {formatCount(c.venueCount)} venues ·{" "}
                    {formatCount(c.setCount)} sets
                  </span>
                </li>
              ))}
            </ul>
          </Panel>

          {report.unmappedPlaces.length > 0 ? (
            <Panel tone="warning" flush className="p-3.5">
              <h3 className="text-sm font-semibold text-foreground-strong">
                Unmapped places ({formatCount(report.unmappedPlaces.length)})
              </h3>
              <p className="mt-1 text-2xs text-muted-foreground">
                No recorded or inherited coordinates. Add latitude and longitude
                on the Place record to plot them offline.
              </p>
              <ul className="mt-2 divide-y divide-border">
                {report.unmappedPlaces.map((u) => (
                  <li
                    key={u.place.id}
                    className="flex items-center justify-between gap-2 py-1.5 text-xs"
                  >
                    <EntityRefLink
                      entity="place"
                      id={u.place.id}
                      name={u.place.name}
                    />
                    <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                      {formatCount(u.visitCount)} visits
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}
        </div>
      </div>
    </div>
  );
}
