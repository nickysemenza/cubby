import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { OUTING_KIND_LABELS } from "@cubby/schemas/outing-fields";
import type {
  PlotBucket,
  PlotEventsOutput,
  PlotQueryOutput,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueries } from "@tanstack/react-query";
import { cn } from "cn";
import { useId, useMemo, useRef, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { ActiveEnergyIcon } from "~/ui/icons/active-energy.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { SleepIcon } from "~/ui/icons/sleep.gen";
import { StepsIcon } from "~/ui/icons/steps.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildEventBandsLayout,
  type EventBandCluster,
  type PositionedEventBand,
} from "./event-bands";
import {
  analyzeFestivalActivity,
  analyzeSleepAfterConcerts,
  extractDailyMetricMap,
  type EventWellnessReport,
  type FestivalActivityAnalysis,
  type FestivalPhaseMetrics,
  type SleepAfterConcertsAnalysis,
  wellnessHealthWindows,
  wellnessReportEvents,
} from "./event-wellness";
import {
  formatHoursMinutes,
  formatHumanDateRange,
  formatPlotValue,
} from "./plot-format";

function formatEventDateSpan(start: string, end: string): string {
  return start === end
    ? formatCalendarDay(start, "dateShort")
    : formatHumanDateRange(start, end);
}

function formatSignedHours(delta: number | null): string {
  if (delta === null || !Number.isFinite(delta)) return "—";
  const prefix = delta > 0 ? "+" : "";
  return `${prefix}${formatHoursMinutes(delta)}`;
}

function formatSignedCount(delta: number | null, unit: string): string {
  if (delta === null || !Number.isFinite(delta)) return "—";
  const rounded = Math.round(delta);
  const sign = rounded > 0 ? "+" : rounded < 0 ? "−" : "";
  return `${sign}${formatCount(Math.abs(rounded))} ${unit}`;
}

function clusterAriaLabel(cluster: EventBandCluster): string {
  const span = formatEventDateSpan(cluster.start, cluster.end);
  if (cluster.events.length === 1) {
    const only = cluster.events[0]!;
    return `${only.event.name} (${OUTING_KIND_LABELS[only.event.kind]}), ${span}`;
  }
  return `${countLabel(cluster.events.length, "outing")}, ${span}`;
}

function EventBandListItem({ item }: { item: PositionedEventBand }) {
  const { event } = item;
  const confirmedCount = event.attendedSetDates.length;
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <EntityRefLink entity="outing" id={event.outingId} name={event.name} />
        <Badge variant="secondary" size="sm">
          {OUTING_KIND_LABELS[event.kind]}
        </Badge>
        {item.isMultiDay ? (
          <span className="text-muted-foreground">
            {confirmedCount > 0
              ? `${countLabel(confirmedCount, "confirmed set day")} of ${item.spanDays}`
              : `${item.spanDays} days · per-day attendance not recorded`}
          </span>
        ) : null}
        {item.clippedStart || item.clippedEnd ? (
          <Badge variant="outline" size="sm">
            Extends outside window
          </Badge>
        ) : null}
      </div>
      <span className="font-mono text-muted-foreground tabular-nums">
        {formatEventDateSpan(item.start, item.end)}
      </span>
    </li>
  );
}

/**
 * Separate interactive event timeline strip aligned to the chart's buckets.
 * Clusters crowded or overlapping outings and opens typed record links without
 * altering series calculations.
 */
export function EventBands({
  data,
  buckets,
}: {
  data: PlotEventsOutput;
  buckets: PlotBucket[];
}) {
  const layout = useMemo(
    () => buildEventBandsLayout(data.events, buckets),
    [data.events, buckets],
  );
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(
    null,
  );
  const [listExpanded, setListExpanded] = useState(false);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const regionId = useId();

  const selectedCluster = useMemo(
    () => layout.clusters.find((c) => c.id === selectedClusterId) ?? null,
    [layout.clusters, selectedClusterId],
  );

  if (layout.visibleEvents.length === 0) {
    return null;
  }

  const moveFocus = (nextIndex: number) => {
    const bounded = Math.max(
      0,
      Math.min(layout.clusters.length - 1, nextIndex),
    );
    buttonRefs.current[bounded]?.focus();
  };

  return (
    <section
      aria-labelledby={`${regionId}-heading`}
      className="flex flex-col gap-2 border-t border-border pt-2.5"
      data-slot="event-bands"
    >
      <Row align="center" justify="between" gap="sm" className="flex-wrap">
        <Row align="center" gap="xs" className="flex-wrap">
          <span
            id={`${regionId}-heading`}
            className="text-xs font-medium text-foreground"
          >
            Outings
          </span>
          <Badge variant="secondary" size="sm">
            {countLabel(layout.visibleEvents.length, "outing")}
          </Badge>
          <span className="text-xs text-muted-foreground">
            Separate calendar overlay · excluded from calculations
          </span>
        </Row>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={listExpanded}
          aria-controls={listExpanded ? `${regionId}-all-list` : undefined}
          onClick={() => setListExpanded((open) => !open)}
        >
          {listExpanded ? "Hide list" : "List all"}
        </Button>
      </Row>

      <div
        role="toolbar"
        aria-label="Outing event bands"
        className="relative h-8 w-full overflow-hidden rounded-well bg-fill-1 [@media(pointer:coarse)]:h-11"
      >
        {layout.clusters.map((cluster, index) => {
          const isSelected = selectedCluster?.id === cluster.id;
          const label = clusterAriaLabel(cluster);
          const inlineLabel = cluster.isCluster
            ? `${cluster.events.length}`
            : cluster.events[0]!.event.name;

          return (
            <button
              key={cluster.id}
              ref={(el) => {
                buttonRefs.current[index] = el;
              }}
              type="button"
              aria-label={label}
              aria-pressed={isSelected}
              title={label}
              style={{
                left: `${cluster.leftPct}%`,
                width: `${cluster.widthPct}%`,
              }}
              onClick={() =>
                setSelectedClusterId((current) =>
                  current === cluster.id ? null : cluster.id,
                )
              }
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") {
                  e.preventDefault();
                  moveFocus(index + 1);
                } else if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  moveFocus(index - 1);
                } else if (e.key === "Home") {
                  e.preventDefault();
                  moveFocus(0);
                } else if (e.key === "End") {
                  e.preventDefault();
                  moveFocus(layout.clusters.length - 1);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setSelectedClusterId(null);
                }
              }}
              className={cn(
                "absolute top-1 bottom-1 flex min-w-6 items-center justify-center overflow-hidden rounded-sm border px-1.5 text-2xs font-medium transition-colors outline-none [@media(pointer:coarse)]:top-0 [@media(pointer:coarse)]:bottom-0 [@media(pointer:coarse)]:min-w-11",
                "focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-ring",
                cluster.isCluster
                  ? "border-primary/40 bg-action-create-surface text-primary hover:bg-primary/15"
                  : cluster.isMultiDay
                    ? "border-info/40 bg-info-surface text-info hover:bg-info/15"
                    : "border-border bg-sheet text-foreground hover:bg-fill-2",
                isSelected && "z-10 ring-2 ring-ring",
              )}
            >
              <span className="truncate">{inlineLabel}</span>
            </button>
          );
        })}
      </div>

      {selectedCluster ? (
        <Panel
          tone="muted"
          aria-label={`Selected outings: ${selectedCluster.bucketLabel}`}
          className="px-3 py-2"
        >
          <Row align="center" justify="between" gap="sm" className="pb-1">
            <span className="text-xs font-medium text-foreground">
              {selectedCluster.bucketLabel} ·{" "}
              {countLabel(selectedCluster.events.length, "outing")}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Close event details"
              onClick={() => setSelectedClusterId(null)}
            >
              <CloseIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </Row>
          <ul className="divide-y divide-border">
            {selectedCluster.events.map((item) => (
              <EventBandListItem key={item.event.outingId} item={item} />
            ))}
          </ul>
        </Panel>
      ) : null}

      {listExpanded ? (
        <section
          id={`${regionId}-all-list`}
          aria-label="All outings in timeline"
          className="rounded-well border border-border bg-card px-3 py-2"
        >
          <ul className="divide-y divide-border">
            {layout.visibleEvents.map((item) => (
              <EventBandListItem key={item.event.outingId} item={item} />
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}

function StatCell({
  label,
  value,
  detail,
  icon,
}: {
  label: string;
  value: string;
  detail?: string;
  icon?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5 rounded-well bg-fill-1 px-3 py-2">
      <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
        {icon}
        <span>{label}</span>
      </div>
      <div className="font-mono text-sm font-semibold text-foreground-strong tabular-nums">
        {value}
      </div>
      {detail ? (
        <div className="text-2xs text-muted-foreground">{detail}</div>
      ) : null}
    </div>
  );
}

function SleepAfterConcertsView({
  highlightedRowKeys,
  analysis,
}: {
  highlightedRowKeys?: ReadonlySet<string>;
  analysis: SleepAfterConcertsAnalysis;
}) {
  const shownConcertMean =
    analysis.pairedConcertMeanHours ?? analysis.concertMeanHours;
  const comparisonExcludesNights =
    analysis.pairedConcertMeanHours !== null &&
    analysis.unmatchedWeekdayNights > 0;
  const takeaway =
    analysis.pairedConcertMeanHours !== null && analysis.deltaHours !== null
      ? `${formatHoursMinutes(analysis.pairedConcertMeanHours)} average sleep after concerts${comparisonExcludesNights ? " on matched nights" : ""} (${formatSignedHours(analysis.deltaHours)} vs matched non-event weekdays)`
      : analysis.concertMeanHours !== null
        ? `${formatHoursMinutes(analysis.concertMeanHours)} average sleep after concerts (no matched non-event weekday baseline in window)`
        : "No observed sleep nights after concerts in this window";

  const coverageText =
    analysis.candidateNights > 0
      ? `${analysis.observedNights} of ${analysis.candidateNights} nights (${formatPercent(analysis.coverageRatio ?? 0)})`
      : "0 eligible concert nights";

  return (
    <Stack gap="sm" data-slot="sleep-after-concerts">
      <Stack gap="xs">
        <Row align="center" justify="between" gap="sm" className="flex-wrap">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Sleep after concerts
          </h3>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatHumanDateRange(analysis.dateFrom, analysis.dateTo)} ·{" "}
            {coverageText}
          </span>
        </Row>
        <p className="text-sm text-foreground">{takeaway}</p>
      </Stack>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatCell
          label="After concerts"
          value={
            shownConcertMean !== null
              ? formatHoursMinutes(shownConcertMean)
              : "—"
          }
          detail={
            comparisonExcludesNights
              ? countLabel(
                  analysis.observedNights - analysis.unmatchedWeekdayNights,
                  "matched night",
                )
              : countLabel(analysis.observedNights, "observed night")
          }
          icon={<SleepIcon aria-hidden="true" className="size-3.5" />}
        />
        <StatCell
          label="Matched non-event"
          value={
            analysis.matchedBaselineHours !== null
              ? formatHoursMinutes(analysis.matchedBaselineHours)
              : "—"
          }
          detail={countLabel(analysis.baselineNightsTotal, "baseline night")}
        />
        <StatCell
          label="Difference"
          value={formatSignedHours(analysis.deltaHours)}
          detail="Weighted by concert weekday mix"
        />
        <StatCell
          label="Missing / adjacent"
          value={`${analysis.missingSleepNights} / ${analysis.adjacentEventNights}`}
          detail="Missing sleep · adjacent outings"
        />
      </div>

      {analysis.missingSleepNights > 0 ||
      analysis.adjacentEventNights > 0 ||
      analysis.unmatchedWeekdayNights > 0 ||
      analysis.unconfirmedMultiDayConcerts.length > 0 ? (
        <Row gap="xs" className="flex-wrap">
          {analysis.missingSleepNights > 0 ? (
            <Badge variant="warning" size="sm">
              {countLabel(analysis.missingSleepNights, "missing sleep night")}
            </Badge>
          ) : null}
          {analysis.adjacentEventNights > 0 ? (
            <Badge variant="info" size="sm">
              {countLabel(analysis.adjacentEventNights, "night")} with an
              adjacent outing
            </Badge>
          ) : null}
          {analysis.unmatchedWeekdayNights > 0 ? (
            <Badge variant="outline" size="sm">
              {countLabel(analysis.unmatchedWeekdayNights, "night")} without a
              weekday baseline
            </Badge>
          ) : null}
          {analysis.unconfirmedMultiDayConcerts.length > 0 ? (
            <Badge variant="outline" size="sm">
              {countLabel(
                analysis.unconfirmedMultiDayConcerts.length,
                "multi-day concert",
              )}{" "}
              excluded (per-day attendance not recorded)
            </Badge>
          ) : null}
        </Row>
      ) : null}

      {analysis.byWeekday.length > 0 ? (
        <StaticTable
          aria-label="Sleep after concerts by weekday"
          rows={analysis.byWeekday}
          rowKey={(row) => String(row.wakeWeekday)}
          columns={
            [
              {
                id: "weekday",
                header: "Show → Wake",
                cellClassName: "font-medium text-foreground",
                cell: (row) =>
                  `${row.showWeekdayLabel} → ${row.wakeWeekdayLabel}`,
              },
              {
                id: "nights",
                header: "Concert nights",
                numeric: true,
                cell: (row) => formatCount(row.concertNights),
              },
              {
                id: "afterConcert",
                header: "After concert",
                numeric: true,
                cell: (row) =>
                  row.concertMeanHours !== null
                    ? formatHoursMinutes(row.concertMeanHours)
                    : "—",
              },
              {
                id: "baseline",
                header: "Non-event avg",
                numeric: true,
                cellClassName: "text-muted-foreground",
                cell: (row) =>
                  row.baselineMeanHours !== null
                    ? `${formatHoursMinutes(row.baselineMeanHours)} (n=${row.baselineNights})`
                    : "—",
              },
              {
                id: "delta",
                header: "Delta",
                numeric: true,
                cell: (row) => formatSignedHours(row.deltaHours),
              },
            ] satisfies StaticTableColumn<
              SleepAfterConcertsAnalysis["byWeekday"][number]
            >[]
          }
        />
      ) : null}

      {analysis.nights.length > 0 ? (
        <StaticTable
          aria-label="Concert nights and following wake-date sleep"
          rows={analysis.nights}
          rowKey={(night) => night.showDate}
          rowClassName={(night) =>
            night.events.some((event) =>
              highlightedRowKeys?.has(event.outingId),
            )
              ? "bg-well"
              : undefined
          }
          columns={
            [
              {
                id: "concert",
                header: "Concert",
                cell: (night) => (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {night.events.map((event) => (
                      <EntityRefLink
                        key={event.outingId}
                        entity="outing"
                        id={event.outingId}
                        name={event.name}
                      />
                    ))}
                  </div>
                ),
              },
              {
                id: "showDate",
                header: "Show date",
                cellClassName: "font-mono text-muted-foreground",
                cell: (night) =>
                  formatCalendarDay(night.showDate, "weekdayMonthDay"),
              },
              {
                id: "wakeDate",
                header: "Wake date",
                cellClassName: "font-mono text-muted-foreground",
                cell: (night) =>
                  formatCalendarDay(night.wakeDate, "weekdayMonthDay"),
              },
              {
                id: "sleep",
                header: "Sleep",
                numeric: true,
                cell: (night) =>
                  night.sleepHours !== null
                    ? formatHoursMinutes(night.sleepHours)
                    : "Missing",
              },
              {
                id: "baseline",
                header: "Matched baseline",
                numeric: true,
                cellClassName: "text-muted-foreground",
                cell: (night) =>
                  night.baselineHours !== null
                    ? `${formatHoursMinutes(night.baselineHours)} (n=${night.baselineCount})`
                    : "—",
              },
              {
                id: "delta",
                header: "Delta",
                numeric: true,
                cell: (night) => formatSignedHours(night.deltaHours),
              },
              {
                id: "notes",
                header: "Notes",
                cellClassName: "text-muted-foreground",
                cell: (night) =>
                  night.hasAdjacentEvent
                    ? `Adjacent: ${night.adjacentEventNames.join(", ")}`
                    : "—",
              },
            ] satisfies StaticTableColumn<
              SleepAfterConcertsAnalysis["nights"][number]
            >[]
          }
        />
      ) : null}

      <Disclosure summary="How calculated">
        <p className="text-xs text-muted-foreground">
          Uses household calendar dates without inventing venue timezones. Each
          confirmed concert date D is paired with sleep ending on wake date D+1
          from daily HealthKit sleep intervals. The matched baseline uses
          non-event wake dates of the same weekday in the selected window,
          excluding nights following any attended outing, weighted to match the
          concert weekday distribution. Missing sleep nights are disclosed and
          never treated as zero.
        </p>
      </Disclosure>
    </Stack>
  );
}

function formatPhaseMetric(
  value: number | null,
  count: number,
  expected: number,
  unit: "steps" | "kcal" | "hours",
): string {
  if (value === null) return `— (${count}/${expected}d)`;
  const formatted = formatPlotValue(value, unit);
  return count < expected ? `${formatted} (${count}/${expected}d)` : formatted;
}

function phaseCoverageDetail(phase: FestivalPhaseMetrics): string {
  if (phase.expectedDays === 0) return "No eligible days";
  const parts = [`${phase.expectedDays}d`];
  if (phase.excludedOverlapDays > 0) {
    parts.push(`${phase.excludedOverlapDays}d overlapped`);
  }
  return parts.join(" · ");
}

function FestivalActivityView({
  highlightedRowKeys,
  analysis,
}: {
  highlightedRowKeys?: ReadonlySet<string>;
  analysis: FestivalActivityAnalysis;
}) {
  const takeaway =
    analysis.includedFestivals === 0
      ? "No festivals with confirmed per-day attendance in this window"
      : analysis.during.stepsAvg !== null ||
          analysis.during.activeEnergyAvg !== null ||
          analysis.during.sleepAvg !== null
        ? [
            analysis.during.stepsAvg !== null
              ? `${formatPlotValue(analysis.during.stepsAvg, "steps")}/day`
              : null,
            analysis.during.activeEnergyAvg !== null
              ? `${formatPlotValue(analysis.during.activeEnergyAvg, "kcal")}/day`
              : null,
            analysis.during.sleepAvg !== null
              ? `${formatHoursMinutes(analysis.during.sleepAvg)} sleep`
              : null,
          ]
            .filter(Boolean)
            .join(" · ") +
          ` across ${countLabel(analysis.includedFestivals, "festival")}`
        : "No observed health metrics on confirmed festival days in this window";

  return (
    <Stack gap="sm" data-slot="festival-activity">
      <Stack gap="xs">
        <Row align="center" justify="between" gap="sm" className="flex-wrap">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Festival activity
          </h3>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatHumanDateRange(analysis.dateFrom, analysis.dateTo)} ·{" "}
            {analysis.includedFestivals} of {analysis.totalFestivals} confirmed
          </span>
        </Row>
        <p className="text-sm text-foreground">{takeaway}</p>
      </Stack>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <StatCell
          label="Festival steps / day"
          value={
            analysis.during.stepsAvg !== null
              ? formatPlotValue(analysis.during.stepsAvg, "steps")
              : "—"
          }
          detail={`${formatSignedCount(analysis.deltasVsPre.duringSteps, "steps")} vs pre · ${analysis.during.stepsCount}/${analysis.during.expectedDays}d`}
          icon={<StepsIcon aria-hidden="true" className="size-3.5" />}
        />
        <StatCell
          label="Festival active energy / day"
          value={
            analysis.during.activeEnergyAvg !== null
              ? formatPlotValue(analysis.during.activeEnergyAvg, "kcal")
              : "—"
          }
          detail={`${formatSignedCount(analysis.deltasVsPre.duringActiveEnergy, "kcal")} vs pre · ${analysis.during.activeEnergyCount}/${analysis.during.expectedDays}d`}
          icon={<ActiveEnergyIcon aria-hidden="true" className="size-3.5" />}
        />
        <StatCell
          label="Festival sleep (wake D+1)"
          value={
            analysis.during.sleepAvg !== null
              ? formatHoursMinutes(analysis.during.sleepAvg)
              : "—"
          }
          detail={`${formatSignedHours(analysis.deltasVsPre.duringSleep)} vs pre · ${analysis.during.sleepCount}/${analysis.during.expectedDays}d`}
          icon={<SleepIcon aria-hidden="true" className="size-3.5" />}
        />
      </div>

      {(() => {
        const excludedOverlapDays =
          analysis.pre.excludedOverlapDays + analysis.post.excludedOverlapDays;
        return analysis.partialAttendanceFestivals > 0 ||
          analysis.unknownAttendanceFestivals > 0 ||
          excludedOverlapDays > 0 ? (
          <Row gap="xs" className="flex-wrap">
            {analysis.partialAttendanceFestivals > 0 ? (
              <Badge variant="info" size="sm">
                {countLabel(
                  analysis.partialAttendanceFestivals,
                  "partial-attendance festival",
                )}
              </Badge>
            ) : null}
            {analysis.unknownAttendanceFestivals > 0 ? (
              <Badge variant="warning" size="sm">
                {countLabel(
                  analysis.unknownAttendanceFestivals,
                  "multi-day festival",
                )}{" "}
                excluded (per-day attendance unknown)
              </Badge>
            ) : null}
            {excludedOverlapDays > 0 ? (
              <Badge variant="outline" size="sm">
                {countLabel(excludedOverlapDays, "overlapping pre/post day")}{" "}
                excluded
              </Badge>
            ) : null}
          </Row>
        ) : null;
      })()}

      {analysis.includedFestivals > 0 ? (
        <StaticTable
          aria-label="Pre, festival, and post activity comparison"
          rows={
            [
              ["Pre (−3 to −1d)", analysis.pre],
              ["Festival days", analysis.during],
              ["Post (+1 to +3d)", analysis.post],
            ] as const
          }
          rowKey={([label]) => label}
          columns={
            [
              {
                id: "window",
                header: "Window",
                cellClassName: "font-medium text-foreground",
                cell: ([label]) => label,
              },
              {
                id: "days",
                header: "Days",
                cellClassName: "text-muted-foreground",
                cell: ([, phase]) => phaseCoverageDetail(phase),
              },
              {
                id: "steps",
                header: "Steps / day",
                numeric: true,
                cell: ([, phase]) =>
                  formatPhaseMetric(
                    phase.stepsAvg,
                    phase.stepsCount,
                    phase.expectedDays,
                    "steps",
                  ),
              },
              {
                id: "energy",
                header: "Active energy / day",
                numeric: true,
                cell: ([, phase]) =>
                  formatPhaseMetric(
                    phase.activeEnergyAvg,
                    phase.activeEnergyCount,
                    phase.expectedDays,
                    "kcal",
                  ),
              },
              {
                id: "sleep",
                header: "Sleep (wake D+1)",
                numeric: true,
                cell: ([, phase]) =>
                  formatPhaseMetric(
                    phase.sleepAvg,
                    phase.sleepCount,
                    phase.expectedDays,
                    "hours",
                  ),
              },
            ] satisfies StaticTableColumn<
              readonly [string, FestivalPhaseMetrics]
            >[]
          }
        />
      ) : null}

      {analysis.alignedSlots.length > 0 ? (
        <StaticTable
          aria-label="Aligned pre, festival, and post daily profile"
          rows={analysis.alignedSlots}
          rowKey={(slot) => slot.key}
          columns={
            [
              {
                id: "day",
                header: "Relative day",
                cellClassName: "font-medium text-foreground",
                cell: (slot) => slot.label,
              },
              {
                id: "steps",
                header: "Steps",
                numeric: true,
                cell: (slot) =>
                  formatPhaseMetric(
                    slot.stepsAvg,
                    slot.stepsCount,
                    slot.eligibleFestivals,
                    "steps",
                  ),
              },
              {
                id: "energy",
                header: "Active energy",
                numeric: true,
                cell: (slot) =>
                  formatPhaseMetric(
                    slot.activeEnergyAvg,
                    slot.activeEnergyCount,
                    slot.eligibleFestivals,
                    "kcal",
                  ),
              },
              {
                id: "sleep",
                header: "Sleep (wake D+1)",
                numeric: true,
                cell: (slot) =>
                  formatPhaseMetric(
                    slot.sleepAvg,
                    slot.sleepCount,
                    slot.eligibleFestivals,
                    "hours",
                  ),
              },
            ] satisfies StaticTableColumn<
              FestivalActivityAnalysis["alignedSlots"][number]
            >[]
          }
        />
      ) : null}

      <StaticTable
        aria-label="Per-festival activity breakdown"
        rows={analysis.festivals}
        rowKey={(row) => row.event.outingId}
        rowClassName={(row) =>
          highlightedRowKeys?.has(row.event.outingId) ? "bg-well" : undefined
        }
        columns={
          [
            {
              id: "festival",
              header: "Festival",
              cell: (row) => (
                <EntityRefLink
                  entity="outing"
                  id={row.event.outingId}
                  name={row.event.name}
                />
              ),
            },
            {
              id: "dates",
              header: "Dates",
              cellClassName: "font-mono text-muted-foreground",
              cell: (row) => formatEventDateSpan(row.start, row.end),
            },
            {
              id: "attendance",
              header: "Attendance",
              cell: (row) =>
                row.attendanceStatus === "full" ? (
                  <Badge variant="positive" size="sm">
                    {row.confirmedDays.length}/{row.calendarDayCount}d
                  </Badge>
                ) : row.attendanceStatus === "partial" ? (
                  <Badge variant="info" size="sm">
                    Partial {row.confirmedDays.length}/{row.calendarDayCount}d
                  </Badge>
                ) : (
                  <Badge variant="warning" size="sm">
                    Unknown
                  </Badge>
                ),
            },
            {
              id: "coverage",
              header: "Coverage",
              cell: (row) => (
                <Badge
                  variant={
                    row.coverageStatus === "complete"
                      ? "secondary"
                      : row.coverageStatus === "partial"
                        ? "warning"
                        : "outline"
                  }
                  size="sm"
                >
                  {row.coverageStatus === "complete"
                    ? "Complete"
                    : row.coverageStatus === "partial"
                      ? "Partial"
                      : "Missing"}
                </Badge>
              ),
            },
            {
              id: "steps",
              header: "Steps",
              numeric: true,
              cell: (row) =>
                row.during.stepsAvg !== null
                  ? formatPlotValue(row.during.stepsAvg, "steps")
                  : "—",
            },
            {
              id: "energy",
              header: "Energy",
              numeric: true,
              cell: (row) =>
                row.during.activeEnergyAvg !== null
                  ? formatPlotValue(row.during.activeEnergyAvg, "kcal")
                  : "—",
            },
            {
              id: "sleep",
              header: "Sleep",
              numeric: true,
              cell: (row) =>
                row.during.sleepAvg !== null
                  ? formatHoursMinutes(row.during.sleepAvg)
                  : "—",
            },
          ] satisfies StaticTableColumn<
            FestivalActivityAnalysis["festivals"][number]
          >[]
        }
      />

      <Disclosure summary="How calculated">
        <p className="text-xs text-muted-foreground">
          Uses household calendar dates (no venue timezone invented) and one
          authorized daily health query for steps, active energy, and sleep.
          Sleep is aligned to the following wake date (D+1) for every pre,
          festival, and post day. Multi-day festivals include only days with
          confirmed per-member set attendance; unconfirmed days are excluded and
          never assumed attended. Pre (−3 to −1d) and post (+1 to +3d) days
          overlapped by another outing are excluded.
        </p>
      </Disclosure>
    </Stack>
  );
}

function combineWellnessQueries(
  queries: readonly {
    data: PlotQueryOutput | undefined;
    error: Error | null;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  }[],
) {
  const data = queries.flatMap((query) => (query.data ? [query.data] : []));
  return {
    data: data.length === queries.length ? data : null,
    error: queries.find((query) => query.error)?.error ?? null,
    isFetching: queries.some((query) => query.error && query.isFetching),
    refetch: () =>
      Promise.all(
        queries.filter((query) => query.error).map((query) => query.refetch()),
      ),
  };
}

function collectDailyMetric(
  data: readonly PlotQueryOutput[],
  metric: Parameters<typeof extractDailyMetricMap>[1],
) {
  const result = new Map<string, number>();
  for (const period of data) {
    for (const [day, value] of extractDailyMetricMap(period, metric)) {
      result.set(day, value);
    }
  }
  return result;
}

/**
 * Cross-domain wellness analyses ("Sleep after concerts" and "Festival
 * activity") backed by chunked authorized `plot.query` day requests and the
 * member-scoped `PlotEventsOutput` provided by the parent.
 */
export function EventWellness({
  highlightedRowKeys,
  data,
  report,
  member,
  dateFrom,
  dateTo,
}: {
  highlightedRowKeys?: ReadonlySet<string>;
  data: PlotEventsOutput;
  report: EventWellnessReport;
  member?: LedgerPartyShortcode;
  dateFrom: string;
  dateTo: string;
}) {
  const hasReportEvents =
    wellnessReportEvents(data.events, report, dateFrom, dateTo).length > 0;
  const windows = useMemo(
    () => wellnessHealthWindows(report, dateFrom, dateTo),
    [report, dateFrom, dateTo],
  );

  const series: PlotSeriesRequest[] = useMemo(() => {
    const filters = member ? { member } : undefined;
    if (report === "sleep-after-concerts") {
      return [{ metric: "health.sleep_duration", filters }];
    }
    return [
      { metric: "health.steps", filters },
      { metric: "health.active_energy", filters },
      { metric: "health.sleep_duration", filters },
    ];
  }, [member, report]);

  const health = useQueries({
    queries: windows.map((window) => ({
      ...plot.query.queryOptions({
        ...window,
        granularity: "day",
        compare: "none",
        series,
      }),
      enabled: hasReportEvents,
    })),
    combine: combineWellnessQueries,
  });

  const sleepAnalysis = useMemo(() => {
    if (report !== "sleep-after-concerts" || !health.data) return null;
    return analyzeSleepAfterConcerts({
      events: data.events,
      sleepByWakeDate: collectDailyMetric(health.data, "health.sleep_duration"),
      dateFrom,
      dateTo,
    });
  }, [report, health.data, data.events, dateFrom, dateTo]);

  const festivalAnalysis = useMemo(() => {
    if (report !== "festival-activity" || !health.data) return null;
    return analyzeFestivalActivity({
      events: data.events,
      stepsByDay: collectDailyMetric(health.data, "health.steps"),
      activeEnergyByDay: collectDailyMetric(
        health.data,
        "health.active_energy",
      ),
      sleepByWakeDate: collectDailyMetric(health.data, "health.sleep_duration"),
      dateFrom,
      dateTo,
    });
  }, [report, health.data, data.events, dateFrom, dateTo]);

  if (!hasReportEvents) {
    const kindLabel =
      report === "sleep-after-concerts" ? "concerts" : "festivals";
    return (
      <Panel tone="muted" className="px-3 py-2.5">
        <p className="text-xs text-muted-foreground">
          No attended {kindLabel} overlap{" "}
          {formatHumanDateRange(dateFrom, dateTo)}.
        </p>
      </Panel>
    );
  }

  if (health.error) {
    return (
      <QueryError
        query={health}
        title={
          report === "sleep-after-concerts"
            ? "sleep after concerts"
            : "festival activity"
        }
      />
    );
  }

  if (!health.data) {
    return (
      <Stack gap="xs" aria-busy="true" aria-label="Loading wellness analysis">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-24 w-full" />
      </Stack>
    );
  }

  if (sleepAnalysis) {
    return (
      <SleepAfterConcertsView
        highlightedRowKeys={highlightedRowKeys}
        analysis={sleepAnalysis}
      />
    );
  }

  return (
    <FestivalActivityView
      highlightedRowKeys={highlightedRowKeys}
      analysis={festivalAnalysis!}
    />
  );
}
