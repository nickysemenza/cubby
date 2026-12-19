import type {
  PlotBucket,
  PlotGranularity,
  PlotQueryOutput,
  PlotShipmentRowsOutput,
} from "@cubby/schemas/plot";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { cn } from "cn";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
  QueryErrorSheet,
} from "~/domains/plot/ui/analytics-chrome";
import {
  PlotCanvas,
  type BreakdownDisplayMode,
  type PlotInspectTarget,
} from "~/domains/plot/ui/plot-canvas";
import {
  PlotEvidenceInspector,
  usePlotEvidence,
} from "~/domains/plot/ui/plot-evidence-inspector";
import { formatHumanDateRange } from "~/domains/plot/ui/plot-format";
import { splitRollupSeries } from "~/domains/plot/ui/plot-layout";
import { useAnalyticsWindow } from "~/domains/plot/ui/use-analytics-window";
import { PIVOT_VIEW_ID } from "~/entity/entity-list/list-grouping";
import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { Page } from "~/entity/page/page";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatCount, formatPercent } from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { Picker } from "~/ui/forms/picker";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildEmptyShipmentRowsOutput,
  buildRankedCarrierRows,
  buildShipmentRowsQueryInput,
  buildShippingExploreSearch,
  buildShippingTakeaway,
  clampAppliedDateRange,
  clampDateRangeToBounds,
  describeReportFilterCompatibility,
  extractTimingSummary,
  formatExclusionReason,
  hasTimingSpecData,
  isNamedCarrierKey,
  isOtherCarrierKey,
  isUnknownCarrierKey,
  OTHER_ACTIVITY_CARRIER_KEY,
  OTHER_CARRIER_KEY,
  resolveHighlightedOtherFilter,
  resolveOtherComplementState,
  resolveOtherExcludeCarriers,
  resolveVolumeOtherExcludeCarriers,
  SHIPMENT_TIMING_VIEW_ORDER,
  SHIPMENT_TIMING_VIEWS,
  sliceTimingTrendQuery,
  UNKNOWN_CARRIER_KEY,
  type RankedCarrierRow,
  type ReportFilterCompatibility,
  type ShipmentDateBasis,
  type ShipmentTimingExclusionReason,
  type ShipmentTimingInclusion,
  type ShipmentTimingViewId,
  type ShipmentTimingViewSpec,
  type TimingSummaryStats,
} from "./shipment-timing-model";
import {
  CarrierBreakdownTable,
  ShipmentContributingTable,
} from "./shipment-timing-table";
import {
  buildShipmentsInsightsUrl,
  compactShipmentsInsightsSearch,
  parseShipmentsInsightsSearch,
  type ShipmentsInsightsSearch,
} from "./shipments-insights-search";

const ROWS_PAGE_SIZE = 20;
const EMPTY_SEARCH: ShipmentsInsightsSearch = {};

/** Shipments bucket by week at most: daily delivery counts are too sparse to read. */
function shipmentGranularity(spanDays: number): PlotGranularity {
  return spanDays <= 120 ? "week" : "month";
}

function buildShipmentListUrl(opts: {
  dateFrom: string;
  dateTo: string;
  carrierKey: string | null;
  pivot?: boolean;
}): string {
  const params = new URLSearchParams();
  params.set("activityDate", `${opts.dateFrom}..${opts.dateTo}`);
  if (isNamedCarrierKey(opts.carrierKey)) {
    params.set("carrierId", opts.carrierKey);
  }
  if (opts.pivot) {
    params.set("view", PIVOT_VIEW_ID);
    params.set("groupBy", JSON.stringify([{ key: "carrierId" }]));
  }
  return `${generatedBrowserRoutes.shipment.routes.list}?${params.toString()}`;
}

interface HighlightedBucket {
  key: string;
  label: string;
  start: string;
  end: string;
  dateBasis: ShipmentDateBasis;
}

function PanelStatusBadges({
  unfilteredLabel,
  isUpdating,
}: {
  unfilteredLabel: string | null;
  isUpdating: boolean;
}) {
  if (!unfilteredLabel && !isUpdating) return null;
  return (
    <Row gap="xs" align="center">
      {unfilteredLabel ? (
        <Badge variant="outline" size="xs">
          {unfilteredLabel}
        </Badge>
      ) : null}
      {isUpdating ? (
        <Badge variant="secondary" size="xs">
          Updating…
        </Badge>
      ) : null}
    </Row>
  );
}

function HighlightFilterBar({
  highlightedCarrierLabel,
  highlightedBucket,
  compatibility,
  canApply,
  onApply,
  onClear,
}: {
  highlightedCarrierLabel: string | null;
  highlightedBucket: HighlightedBucket | null;
  compatibility: ReportFilterCompatibility;
  canApply: boolean;
  onApply: () => void;
  onClear: () => void;
}) {
  if (!highlightedCarrierLabel && !highlightedBucket) return null;
  return (
    <Panel
      tone="default"
      flush
      className="border-hairline-strong bg-fill-1/60 px-4 py-2.5"
    >
      <Row align="center" justify="between" gap="sm" className="flex-wrap">
        <Stack gap="tight" className="min-w-0 flex-1 text-xs">
          <Row gap="xs" align="center" className="flex-wrap">
            <span className="font-medium text-foreground-strong">
              Highlighted:
            </span>
            {highlightedCarrierLabel ? (
              <Badge variant="secondary" size="xs">
                Carrier: {highlightedCarrierLabel}
              </Badge>
            ) : null}
            {highlightedBucket ? (
              <Badge variant="secondary" size="xs">
                {highlightedBucket.dateBasis === "delivery"
                  ? "Delivery"
                  : "Activity"}
                : {highlightedBucket.label}
              </Badge>
            ) : null}
            <span className="text-muted-foreground">
              Totals and denominators unchanged.
            </span>
          </Row>
          {compatibility.compatiblePanels.length > 0 ? (
            <span className="pt-0.5 text-[11px] text-muted-foreground">
              Filter report applies to{" "}
              {compatibility.compatiblePanels.join(", ")}.
              {compatibility.note ? ` ${compatibility.note}` : ""}
            </span>
          ) : null}
        </Stack>
        <Row gap="xs" align="center">
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={!canApply}
            onClick={onApply}
          >
            Filter report
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={onClear}>
            Clear (Esc)
          </Button>
        </Row>
      </Row>
    </Panel>
  );
}

function AppliedFilterChips({
  appliedCarrier,
  appliedCarrierLabel,
  appliedDeliveryRange,
  appliedActivityRange,
  exclusionFilter,
  onClearCarrier,
  onClearDelivery,
  onClearActivity,
  onClearExclusion,
  onResetAll,
}: {
  appliedCarrier: string | null;
  appliedCarrierLabel: string | null;
  appliedDeliveryRange: { from: string; to: string } | null;
  appliedActivityRange: { from: string; to: string } | null;
  exclusionFilter: ShipmentTimingExclusionReason | null;
  onClearCarrier: () => void;
  onClearDelivery: () => void;
  onClearActivity: () => void;
  onClearExclusion: () => void;
  onResetAll: () => void;
}) {
  if (
    !appliedCarrier &&
    !appliedDeliveryRange &&
    !appliedActivityRange &&
    !exclusionFilter
  ) {
    return null;
  }
  return (
    <Row gap="xs" align="center" className="flex-wrap px-0.5 text-xs">
      <span className="font-medium text-muted-foreground">Report filters:</span>
      {appliedCarrier && appliedCarrierLabel ? (
        <Badge variant="secondary" size="sm" className="gap-1.5">
          <span>Carrier: {appliedCarrierLabel}</span>
          <button
            type="button"
            aria-label={`Remove carrier filter ${appliedCarrierLabel}`}
            onClick={onClearCarrier}
            className="hover:text-foreground-strong"
          >
            ×
          </button>
        </Badge>
      ) : null}
      {appliedDeliveryRange ? (
        <Badge variant="secondary" size="sm" className="gap-1.5">
          <span>
            Delivery:{" "}
            {formatHumanDateRange(
              appliedDeliveryRange.from,
              appliedDeliveryRange.to,
            )}
          </span>
          <button
            type="button"
            aria-label="Remove delivery date filter"
            onClick={onClearDelivery}
            className="hover:text-foreground-strong"
          >
            ×
          </button>
        </Badge>
      ) : null}
      {appliedActivityRange ? (
        <Badge variant="secondary" size="sm" className="gap-1.5">
          <span>
            Activity:{" "}
            {formatHumanDateRange(
              appliedActivityRange.from,
              appliedActivityRange.to,
            )}
          </span>
          <button
            type="button"
            aria-label="Remove activity date filter"
            onClick={onClearActivity}
            className="hover:text-foreground-strong"
          >
            ×
          </button>
        </Badge>
      ) : null}
      {exclusionFilter ? (
        <Badge variant="warning" size="sm" className="gap-1.5">
          <span>Table excluded: {formatExclusionReason(exclusionFilter)}</span>
          <button
            type="button"
            aria-label="Remove exclusion filter"
            onClick={onClearExclusion}
            className="hover:text-foreground-strong"
          >
            ×
          </button>
        </Badge>
      ) : null}
      <Button type="button" size="xs" variant="ghost" onClick={onResetAll}>
        Reset filters
      </Button>
    </Row>
  );
}

function TimingReportHeader({
  timingView,
  timingSpec,
  takeaway,
  hasData,
  summary,
  legacyTimeBasisCount,
  displayedDeliveryFrom,
  displayedDeliveryTo,
  displayedActivityFrom,
  displayedActivityTo,
  totalShipments,
  unfilteredLabel,
  isUpdating,
  exclusionFilter,
  showMethodology,
  onToggleMethodology,
  onChangeView,
  onToggleExclusion,
}: {
  timingView: ShipmentTimingViewId;
  timingSpec: ShipmentTimingViewSpec;
  takeaway: string;
  hasData: boolean;
  summary: TimingSummaryStats;
  legacyTimeBasisCount: number;
  displayedDeliveryFrom: string;
  displayedDeliveryTo: string;
  displayedActivityFrom: string;
  displayedActivityTo: string;
  totalShipments: number;
  unfilteredLabel: string | null;
  isUpdating: boolean;
  exclusionFilter: ShipmentTimingExclusionReason | null;
  showMethodology: boolean;
  onToggleMethodology: () => void;
  onChangeView: (view: ShipmentTimingViewId) => void;
  onToggleExclusion: (reason: ShipmentTimingExclusionReason | null) => void;
}) {
  return (
    <Panel
      tone="default"
      flush
      aria-busy={isUpdating || undefined}
      className={cn("p-4 transition-opacity", isUpdating && "opacity-80")}
    >
      <Stack gap="sm">
        <Row align="start" justify="between" gap="sm" className="flex-wrap">
          <Stack gap="xs" className="min-w-0 flex-1">
            <Row gap="xs" align="center" className="flex-wrap">
              <h2 className="text-base font-semibold tracking-tight text-foreground-strong">
                How long did orders take to arrive?
              </h2>
              <PanelStatusBadges
                unfilteredLabel={unfilteredLabel}
                isUpdating={isUpdating}
              />
            </Row>
            {hasData ? (
              <p className="text-sm text-foreground">{takeaway}</p>
            ) : (
              <Skeleton className="h-5 w-2/3 rounded-control" />
            )}
            <Row
              gap="sm"
              align="center"
              className="flex-wrap text-xs text-muted-foreground"
            >
              <span>
                {formatHumanDateRange(
                  displayedDeliveryFrom,
                  displayedDeliveryTo,
                )}
              </span>
              <span aria-hidden="true">·</span>
              <span>{timingSpec.dateBasisLabel}</span>
              <span aria-hidden="true">·</span>
              <span>
                {formatCount(totalShipments)} total shipments in activity window
                (
                {formatHumanDateRange(
                  displayedActivityFrom,
                  displayedActivityTo,
                )}
                )
              </span>
            </Row>
          </Stack>

          <Row gap="xs" align="center" className="flex-wrap">
            <Picker
              mode="segmented"
              compact
              label="Timing measure"
              value={timingView}
              onValueChange={(value) =>
                onChangeView(value as ShipmentTimingViewId)
              }
              options={SHIPMENT_TIMING_VIEW_ORDER.map((id) => ({
                value: id,
                label: SHIPMENT_TIMING_VIEWS[id].shortLabel,
              }))}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={showMethodology}
              onClick={onToggleMethodology}
              className="gap-1.5 text-muted-foreground"
            >
              <InfoIcon aria-hidden="true" className="size-3.5" />
              How calculated
            </Button>
          </Row>
        </Row>

        {showMethodology ? (
          <div className="rounded-control border border-hairline-soft bg-fill-1/60 p-3 text-xs">
            <Stack gap="xs">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div>
                  <div className="font-medium text-foreground-strong">
                    Measure
                  </div>
                  <div className="text-muted-foreground">
                    {timingSpec.label} ({timingSpec.unit})
                  </div>
                </div>
                <div>
                  <div className="font-medium text-foreground-strong">
                    Endpoints
                  </div>
                  <div className="text-muted-foreground">
                    {timingSpec.startLabel} → {timingSpec.endLabel}
                  </div>
                </div>
                <div>
                  <div className="font-medium text-foreground-strong">
                    Coverage
                  </div>
                  <div className="font-mono text-foreground-strong tabular-nums">
                    {formatCount(summary.sampleCount)} /{" "}
                    {formatCount(summary.cohortCount)}
                    {summary.coverageShare !== null
                      ? ` (${formatPercent(summary.coverageShare, {
                          maximumFractionDigits: 1,
                        })})`
                      : ""}
                    {legacyTimeBasisCount > 0
                      ? ` · ${formatCount(legacyTimeBasisCount)} legacy date basis`
                      : ""}
                  </div>
                </div>
              </div>
              <p className="text-muted-foreground">
                {timingSpec.formulaSummary} {timingSpec.caveat}
              </p>
              {summary.exclusions.length > 0 ? (
                <div className="pt-1">
                  <div className="mb-1.5 font-medium text-foreground-strong">
                    Exclusion funnel (
                    {formatCount(
                      Math.max(0, summary.cohortCount - summary.sampleCount),
                    )}{" "}
                    excluded · click to inspect in table)
                  </div>
                  <Row gap="xs" className="flex-wrap">
                    {summary.exclusions.map((item) => {
                      const reason =
                        item.reason as ShipmentTimingExclusionReason;
                      const active = exclusionFilter === reason;
                      return (
                        <button
                          key={item.reason}
                          type="button"
                          aria-label={`Inspect excluded: ${formatExclusionReason(item.reason)} (${formatCount(item.count)})`}
                          onClick={() =>
                            onToggleExclusion(active ? null : reason)
                          }
                          className="focus-visible:outline-none"
                        >
                          <Badge
                            variant={active ? "warning" : "outline"}
                            size="sm"
                            className="cursor-pointer gap-1"
                          >
                            <span>{formatExclusionReason(item.reason)}</span>
                            <span className="font-mono tabular-nums">
                              {formatCount(item.count)}
                            </span>
                          </Badge>
                        </button>
                      );
                    })}
                  </Row>
                </div>
              ) : null}
            </Stack>
          </div>
        ) : null}
      </Stack>
    </Panel>
  );
}

function resolveUnfilteredLabels(params: {
  appliedCarrier: string | null;
  hasDeliveryFilter: boolean;
  hasActivityFilter: boolean;
}) {
  const hasNonNamedCarrier =
    params.appliedCarrier !== null && !isNamedCarrierKey(params.appliedCarrier);
  return {
    timing: hasNonNamedCarrier
      ? "Unfiltered · Carrier group"
      : params.hasActivityFilter && !params.hasDeliveryFilter
        ? "Unfiltered · Delivery date"
        : null,
    activity: hasNonNamedCarrier
      ? "Unfiltered · Carrier group"
      : params.hasDeliveryFilter && !params.hasActivityFilter
        ? "Unfiltered · Activity date"
        : null,
    rows:
      params.hasActivityFilter && !params.hasDeliveryFilter
        ? "Unfiltered · Delivery date"
        : null,
    carrierBreakdown: hasNonNamedCarrier
      ? "Unfiltered · Carrier group"
      : params.hasDeliveryFilter && !params.hasActivityFilter
        ? "Volume unfiltered · Activity date"
        : params.hasActivityFilter && !params.hasDeliveryFilter
          ? "Timing unfiltered · Delivery date"
          : null,
  };
}

function TimingTrendSection({
  timingSpec,
  timingTrendData,
  timingSummary,
  error,
  isUpdating,
  unfilteredLabel,
  displayedDeliveryFrom,
  displayedDeliveryTo,
  highlightedBucket,
  onHighlightBucket,
}: {
  timingSpec: ShipmentTimingViewSpec;
  timingTrendData: PlotQueryOutput | undefined;
  timingSummary: TimingSummaryStats;
  error: unknown;
  isUpdating: boolean;
  unfilteredLabel: string | null;
  displayedDeliveryFrom: string;
  displayedDeliveryTo: string;
  highlightedBucket: HighlightedBucket | null;
  onHighlightBucket: (bucket: PlotBucket) => void;
}) {
  if (error) {
    return (
      <QueryErrorSheet label={timingSpec.label.toLowerCase()} error={error} />
    );
  }
  if (!timingTrendData) {
    return <Skeleton className="h-[300px] w-full rounded-sheet" />;
  }
  return (
    <Stack
      gap="xs"
      className={cn("transition-opacity", isUpdating && "opacity-75")}
    >
      <PlotCanvas
        data={timingTrendData}
        layout="overlay"
        title={timingSpec.label}
        subtitle={`Median (line) and 90th percentile (band edge) in ${timingSpec.unit} · ${timingSpec.dateBasisLabel} · ${formatCount(timingSummary.sampleCount)} of ${formatCount(timingSummary.cohortCount)} packages measured · click a period to highlight`}
        emptyMessage={timingSpec.emptyMessage}
        emptyDescription={timingSpec.emptyDescription}
        height={300}
        bandPairs={[
          {
            lowMetric: timingSpec.p50Metric,
            highMetric: timingSpec.p90Metric,
          },
        ]}
        deltaPolarity="up-bad"
        onBucketClick={(_idx, bucket) => onHighlightBucket(bucket)}
        headerControls={
          <PanelStatusBadges
            unfilteredLabel={unfilteredLabel}
            isUpdating={isUpdating}
          />
        }
        csvFilename={`cubby-shipments-${timingSpec.id}-${displayedDeliveryFrom}-${displayedDeliveryTo}.csv`}
      />
      {timingTrendData.buckets.length > 0 &&
      timingSummary.perBucketSamples.length > 0 ? (
        <div
          aria-label="Per-period sample coverage"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px] text-muted-foreground"
        >
          <span className="font-medium text-foreground-secondary">
            Samples per period:
          </span>
          {timingTrendData.buckets.map((bucket, idx) => {
            const n = timingSummary.perBucketSamples[idx] ?? 0;
            const m = timingSummary.perBucketCohort[idx] ?? 0;
            if (m === 0 && n === 0) return null;
            const isHighlighted =
              highlightedBucket?.dateBasis === "delivery" &&
              highlightedBucket.key === bucket.key;
            return (
              <button
                key={bucket.key}
                type="button"
                onClick={() => onHighlightBucket(bucket)}
                className={cn(
                  "rounded px-1 font-mono tabular-nums hover:bg-fill-1",
                  isHighlighted &&
                    "bg-fill-2 font-medium text-foreground-strong",
                )}
              >
                {bucket.label}{" "}
                <span className="text-foreground-strong">
                  {formatCount(n)}/{formatCount(m)}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </Stack>
  );
}

function ActivityPlotsSection({
  volumeData,
  volumeError,
  volumeLoading,
  volumeUpdating,
  breakdownMode,
  onBreakdownModeChange,
  statusData,
  statusError,
  statusUpdating,
  unfilteredLabel,
  displayedActivityFrom,
  displayedActivityTo,
  onInspectVolume,
  onInspectStatus,
  onHighlightVolumeBucket,
  onHighlightStatusBucket,
}: {
  volumeData: PlotQueryOutput | undefined;
  volumeError: unknown;
  volumeLoading: boolean;
  volumeUpdating: boolean;
  breakdownMode: BreakdownDisplayMode;
  onBreakdownModeChange: (mode: BreakdownDisplayMode) => void;
  statusData: PlotQueryOutput | undefined;
  statusError: unknown;
  statusUpdating: boolean;
  unfilteredLabel: string | null;
  displayedActivityFrom: string;
  displayedActivityTo: string;
  onInspectVolume: (target: PlotInspectTarget) => void;
  onInspectStatus: (target: PlotInspectTarget) => void;
  onHighlightVolumeBucket: (bucket: PlotBucket) => void;
  onHighlightStatusBucket: (bucket: PlotBucket) => void;
}) {
  const { plotted: statusPlotted } = splitRollupSeries(
    statusData?.series ?? [],
  );

  return (
    <>
      {volumeError ? (
        <QueryErrorSheet label="shipment volume" error={volumeError} />
      ) : volumeLoading && !volumeData ? (
        <Skeleton className="h-[300px] w-full rounded-sheet" />
      ) : volumeData ? (
        <div
          className={cn("transition-opacity", volumeUpdating && "opacity-75")}
        >
          <PlotCanvas
            data={volumeData}
            layout="breakdown"
            breakdownMode={breakdownMode}
            onBreakdownModeChange={onBreakdownModeChange}
            title="Shipment volume, share, and trends by carrier"
            subtitle="Activity date · top 7 named carriers · Other and Unknown carrier shown separately · click a bar to inspect or highlight period"
            height={300}
            onInspect={onInspectVolume}
            onBucketClick={(_idx, bucket) => onHighlightVolumeBucket(bucket)}
            headerControls={
              <PanelStatusBadges
                unfilteredLabel={unfilteredLabel}
                isUpdating={volumeUpdating}
              />
            }
            csvFilename={`cubby-shipments-volume-${displayedActivityFrom}-${displayedActivityTo}.csv`}
          />
        </div>
      ) : null}

      {statusError ? (
        <QueryErrorSheet label="shipment status" error={statusError} />
      ) : statusData && statusPlotted.length > 0 ? (
        <div
          className={cn("transition-opacity", statusUpdating && "opacity-75")}
        >
          <PlotCanvas
            data={statusData}
            layout="breakdown"
            title="Shipments by status"
            subtitle="Latest status per shipment, by activity date · click a bar to inspect or highlight period"
            height={240}
            onInspect={onInspectStatus}
            onBucketClick={(_idx, bucket) => onHighlightStatusBucket(bucket)}
            headerControls={
              <PanelStatusBadges
                unfilteredLabel={unfilteredLabel}
                isUpdating={statusUpdating}
              />
            }
            csvFilename={`cubby-shipments-status-${displayedActivityFrom}-${displayedActivityTo}.csv`}
          />
        </div>
      ) : null}
    </>
  );
}

function resolveDisplayedBounds(params: {
  isAllTime: boolean;
  hasAppliedRange: boolean;
  fallbackFrom: string;
  fallbackTo: string;
  queryData: PlotQueryOutput | undefined;
  isPlaceholderData: boolean;
}): { from: string; to: string } {
  if (
    params.isAllTime &&
    !params.hasAppliedRange &&
    params.queryData &&
    !params.isPlaceholderData
  ) {
    return {
      from: params.queryData.dateFrom,
      to: params.queryData.dateTo,
    };
  }
  return { from: params.fallbackFrom, to: params.fallbackTo };
}

function resolveCarrierDisplayLabel(
  carrierKey: string | null,
  rankedRows: readonly RankedCarrierRow[],
  rows: readonly { carrierId: string | null; carrierName: string }[],
  options?: {
    otherExcludedCount?: number;
    preferGenericOtherLabel?: boolean;
  },
): string | null {
  if (!carrierKey) return null;
  if (isUnknownCarrierKey(carrierKey)) return "Unknown carrier";
  if (isOtherCarrierKey(carrierKey)) {
    const baseLabel = options?.preferGenericOtherLabel
      ? "Other carriers"
      : (rankedRows.find((r) => r.key === carrierKey)?.label ??
        rankedRows.find((r) => isOtherCarrierKey(r.key))?.label ??
        "Other carriers");
    const excludedCount = options?.otherExcludedCount ?? 0;
    return excludedCount > 0
      ? `${baseLabel} (excluding ${formatCount(excludedCount)} top named)`
      : baseLabel;
  }
  return (
    rankedRows.find((r) => r.key === carrierKey)?.label ??
    rows.find((r) => r.carrierId === carrierKey)?.carrierName ??
    carrierKey
  );
}

function parseSearchState(search: ShipmentsInsightsSearch) {
  const timingView: ShipmentTimingViewId = search.view ?? "order";
  const breakdownMode: BreakdownDisplayMode = search.breakdown ?? "amount";
  const appliedCarrier = search.carrier ?? null;
  const explicitExcludeCarriers = isOtherCarrierKey(appliedCarrier)
    ? search.excludeCarriers
    : undefined;
  const appliedDeliveryRange =
    search.deliveryFrom && search.deliveryTo
      ? { from: search.deliveryFrom, to: search.deliveryTo }
      : null;
  const appliedActivityRange =
    search.activityFrom && search.activityTo
      ? { from: search.activityFrom, to: search.activityTo }
      : null;
  const exclusionFilter: ShipmentTimingExclusionReason | null =
    search.exclusion ?? null;
  const inclusion: ShipmentTimingInclusion = exclusionFilter
    ? "excluded"
    : (search.inclusion ?? "all");
  return {
    timingView,
    breakdownMode,
    appliedCarrier,
    explicitExcludeCarriers,
    appliedDeliveryRange,
    appliedActivityRange,
    exclusionFilter,
    inclusion,
    sortBy: search.sortBy ?? "date",
    sortDir: search.sortDir ?? "desc",
    page: search.page ?? 1,
  };
}

function resolveInsightsQueryScopes(
  dateFrom: string,
  dateTo: string,
  isAllTime: boolean,
  appliedDeliveryFrom: string | undefined,
  appliedDeliveryTo: string | undefined,
  appliedActivityFrom: string | undefined,
  appliedActivityTo: string | undefined,
) {
  const outerWindowBounds = isAllTime ? null : { from: dateFrom, to: dateTo };
  const clampedDelivery = clampAppliedDateRange(
    appliedDeliveryFrom && appliedDeliveryTo
      ? { from: appliedDeliveryFrom, to: appliedDeliveryTo }
      : null,
    outerWindowBounds,
  );
  const clampedActivity = clampAppliedDateRange(
    appliedActivityFrom && appliedActivityTo
      ? { from: appliedActivityFrom, to: appliedActivityTo }
      : null,
    outerWindowBounds,
  );
  return {
    clampedDelivery,
    clampedActivity,
    effectiveDeliveryFrom: clampedDelivery?.from ?? dateFrom,
    effectiveDeliveryTo: clampedDelivery?.to ?? dateTo,
    effectiveActivityFrom: clampedActivity?.from ?? dateFrom,
    effectiveActivityTo: clampedActivity?.to ?? dateTo,
    trimDelivery: isAllTime && !clampedDelivery ? true : undefined,
    trimActivity: isAllTime && !clampedActivity ? true : undefined,
    activityCompare:
      isAllTime && !clampedActivity
        ? ("none" as const)
        : ("previous_period" as const),
  };
}

function mergeHighlightIntoSearch(params: {
  prev: ShipmentsInsightsSearch;
  highlightedCarrier: string | null;
  canApplyOtherCarrier: boolean;
  highlightedOtherExcludeCarriers: readonly string[];
  highlightedBucket: HighlightedBucket | null;
  deliveryBounds: { from: string; to: string };
  activityBounds: { from: string; to: string };
}): ShipmentsInsightsSearch {
  const next: ShipmentsInsightsSearch = { ...params.prev, page: 1 };
  if (params.highlightedCarrier) {
    if (isUnknownCarrierKey(params.highlightedCarrier)) {
      next.carrier = UNKNOWN_CARRIER_KEY;
      next.excludeCarriers = undefined;
    } else if (isOtherCarrierKey(params.highlightedCarrier)) {
      if (params.canApplyOtherCarrier) {
        next.carrier = OTHER_CARRIER_KEY;
        next.excludeCarriers =
          params.highlightedOtherExcludeCarriers.length > 0
            ? [...params.highlightedOtherExcludeCarriers]
            : undefined;
      }
    } else {
      next.carrier = params.highlightedCarrier;
      next.excludeCarriers = undefined;
    }
  }
  if (params.highlightedBucket?.dateBasis === "delivery") {
    const clamped = clampDateRangeToBounds(
      {
        start: params.highlightedBucket.start,
        end: params.highlightedBucket.end,
      },
      params.deliveryBounds,
    );
    if (clamped) {
      next.deliveryFrom = clamped.start;
      next.deliveryTo = clamped.end;
      // Delivery range changed: prior delivery exclusions are stale for the new
      // cohort, but preserve fresh activity-cohort exclusions just applied.
      if (params.highlightedCarrier !== OTHER_ACTIVITY_CARRIER_KEY) {
        next.excludeCarriers = undefined;
      }
    }
  } else if (params.highlightedBucket?.dateBasis === "activity") {
    const clamped = clampDateRangeToBounds(
      {
        start: params.highlightedBucket.start,
        end: params.highlightedBucket.end,
      },
      params.activityBounds,
    );
    if (clamped) {
      next.activityFrom = clamped.start;
      next.activityTo = clamped.end;
    }
  }
  return next;
}

interface ShipmentsInsightsProps {
  /** URL-backed report state when mounted inside `ShipmentsInsightsPage`. */
  search?: ShipmentsInsightsSearch;
  onSearchChange?: (
    next: ShipmentsInsightsSearch,
    options?: { replace?: boolean },
  ) => void;
}

function resolveShipmentRowsViewState(params: {
  otherComplement: ReturnType<typeof resolveOtherComplementState>;
  rowsQueryEnabled: boolean;
  rowsQueryData: PlotShipmentRowsOutput | undefined;
  rowsQueryError: unknown;
  rowsQueryLoading: boolean;
  rowsQueryPlaceholder: boolean;
  rowsQueryFetching: boolean;
  timingView: ShipmentTimingViewId;
  emptyRowsData: PlotShipmentRowsOutput;
}) {
  const { otherComplement, rowsQueryEnabled } = params;
  const matchedRowsData =
    otherComplement.status === "expected_empty"
      ? params.emptyRowsData
      : rowsQueryEnabled && params.rowsQueryData?.basis === params.timingView
        ? params.rowsQueryData
        : undefined;
  const rowsError =
    otherComplement.status === "error"
      ? otherComplement.error
      : rowsQueryEnabled
        ? params.rowsQueryError
        : undefined;
  const rowsIsLoading =
    otherComplement.status === "pending" ||
    (rowsQueryEnabled && (params.rowsQueryLoading || !matchedRowsData));
  const rowsIsUpdating = Boolean(
    rowsQueryEnabled &&
    matchedRowsData &&
    (params.rowsQueryPlaceholder || params.rowsQueryFetching),
  );
  return { matchedRowsData, rowsError, rowsIsLoading, rowsIsUpdating };
}

function buildCarrierLogoMap(
  rows: readonly { carrierId: string | null; carrierLogoUrl: string | null }[],
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const row of rows) {
    if (row.carrierId && row.carrierLogoUrl) {
      map.set(row.carrierId, row.carrierLogoUrl);
    }
  }
  return map;
}

export function ShipmentsInsights({
  search: controlledSearch,
  onSearchChange,
}: ShipmentsInsightsProps = {}) {
  const tokens = useChartTokens();
  const evidence = usePlotEvidence();

  const [localSearch, setLocalSearch] =
    useState<ShipmentsInsightsSearch>(EMPTY_SEARCH);
  const search = onSearchChange
    ? (controlledSearch ?? EMPTY_SEARCH)
    : localSearch;

  const commitSearch = useCallback(
    (
      updater: (prev: ShipmentsInsightsSearch) => ShipmentsInsightsSearch,
      options?: { replace?: boolean },
    ) => {
      const next = compactShipmentsInsightsSearch(updater(search));
      if (onSearchChange) {
        onSearchChange(next, options);
      } else {
        setLocalSearch(next);
      }
    },
    [onSearchChange, search],
  );

  const analyticsWindow = useAnalyticsWindow({
    value: { from: search.from, to: search.to },
    onChange: (nextWindow) =>
      commitSearch((prev) => ({
        ...prev,
        from: nextWindow.from,
        to: nextWindow.to,
        excludeCarriers: undefined,
        deliveryFrom: undefined,
        deliveryTo: undefined,
        activityFrom: undefined,
        activityTo: undefined,
        page: 1,
      })),
    defaultRange: "1y",
    granularityFor: shipmentGranularity,
  });
  const { dateFrom, dateTo, isAllTime, granularity } = analyticsWindow;

  const {
    timingView,
    breakdownMode,
    appliedCarrier,
    explicitExcludeCarriers,
    appliedDeliveryRange,
    appliedActivityRange,
    exclusionFilter,
    inclusion,
    sortBy,
    sortDir,
    page,
  } = parseSearchState(search);

  // Transient highlight state: never alters totals/axes/denominators, never written to URL.
  const [highlightedCarrier, setHighlightedCarrier] = useState<string | null>(
    null,
  );
  const [highlightedBucket, setHighlightedBucket] =
    useState<HighlightedBucket | null>(null);
  const [showMethodology, setShowMethodology] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const timingSpec = SHIPMENT_TIMING_VIEWS[timingView];

  const clearHighlight = () => {
    setHighlightedCarrier(null);
    setHighlightedBucket(null);
  };

  // Escape clears transient highlights without clearing applied report filters.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        (highlightedCarrier !== null || highlightedBucket !== null)
      ) {
        setHighlightedCarrier(null);
        setHighlightedBucket(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [highlightedCarrier, highlightedBucket]);

  const {
    clampedDelivery: clampedAppliedDeliveryRange,
    clampedActivity: clampedAppliedActivityRange,
    effectiveDeliveryFrom,
    effectiveDeliveryTo,
    effectiveActivityFrom,
    effectiveActivityTo,
    trimDelivery,
    trimActivity,
    activityCompare,
  } = resolveInsightsQueryScopes(
    dateFrom,
    dateTo,
    isAllTime,
    appliedDeliveryRange?.from,
    appliedDeliveryRange?.to,
    appliedActivityRange?.from,
    appliedActivityRange?.to,
  );

  const namedCarrierFilter = isNamedCarrierKey(appliedCarrier)
    ? appliedCarrier
    : undefined;
  const plotCarrierFilters = namedCarrierFilter
    ? { carrier: namedCarrierFilter }
    : undefined;

  const timingQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom: effectiveDeliveryFrom,
      dateTo: effectiveDeliveryTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: trimDelivery,
      exactPivot: true,
      series: [
        {
          seriesKey: "trend-p50",
          metric: timingSpec.p50Metric,
          filters: plotCarrierFilters,
        },
        {
          seriesKey: "trend-p90",
          metric: timingSpec.p90Metric,
          filters: plotCarrierFilters,
        },
        {
          seriesKey: "carrier-p50",
          metric: timingSpec.p50Metric,
          groupBy: "carrier",
          filters: plotCarrierFilters,
        },
        {
          seriesKey: "carrier-p90",
          metric: timingSpec.p90Metric,
          groupBy: "carrier",
          filters: plotCarrierFilters,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  const carrierVolumeQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom: effectiveActivityFrom,
      dateTo: effectiveActivityTo,
      granularity,
      compare: activityCompare,
      trimLeadingEmpty: trimActivity,
      exactPivot: true,
      series: [
        {
          metric: "shipment.count",
          groupBy: "carrier",
          filters: plotCarrierFilters,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  const volumeQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom: effectiveActivityFrom,
      dateTo: effectiveActivityTo,
      granularity,
      compare: activityCompare,
      trimLeadingEmpty: trimActivity,
      series: [
        {
          metric: "shipment.count",
          groupBy: "carrier",
          topN: 7,
          filters: plotCarrierFilters,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  const statusQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom: effectiveActivityFrom,
      dateTo: effectiveActivityTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: trimActivity,
      series: [
        {
          metric: "shipment.count",
          groupBy: "shipmentStatus",
          filters: plotCarrierFilters,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  const matchedTimingData = hasTimingSpecData(timingQuery.data, timingSpec)
    ? timingQuery.data
    : undefined;
  const timingIsUpdating = Boolean(
    matchedTimingData &&
    (timingQuery.isPlaceholderData || timingQuery.isFetching),
  );
  const carrierVolumeIsUpdating = Boolean(
    carrierVolumeQuery.data &&
    (carrierVolumeQuery.isPlaceholderData || carrierVolumeQuery.isFetching),
  );
  const volumeIsUpdating = Boolean(
    volumeQuery.data &&
    (volumeQuery.isPlaceholderData || volumeQuery.isFetching),
  );
  const statusIsUpdating = Boolean(
    statusQuery.data &&
    (statusQuery.isPlaceholderData || statusQuery.isFetching),
  );

  const { from: displayedDeliveryFrom, to: displayedDeliveryTo } =
    resolveDisplayedBounds({
      isAllTime,
      hasAppliedRange: Boolean(clampedAppliedDeliveryRange),
      fallbackFrom: effectiveDeliveryFrom,
      fallbackTo: effectiveDeliveryTo,
      queryData: matchedTimingData,
      isPlaceholderData: timingQuery.isPlaceholderData,
    });
  const { from: displayedActivityFrom, to: displayedActivityTo } =
    resolveDisplayedBounds({
      isAllTime,
      hasAppliedRange: Boolean(clampedAppliedActivityRange),
      fallbackFrom: effectiveActivityFrom,
      fallbackTo: effectiveActivityTo,
      queryData: volumeQuery.data ?? carrierVolumeQuery.data,
      isPlaceholderData:
        volumeQuery.data !== undefined
          ? volumeQuery.isPlaceholderData
          : carrierVolumeQuery.isPlaceholderData,
    });

  const timingSummary = useMemo(
    () => extractTimingSummary(matchedTimingData, timingSpec),
    [matchedTimingData, timingSpec],
  );
  const timingTrendData = useMemo(
    () => sliceTimingTrendQuery(matchedTimingData, timingSpec),
    [matchedTimingData, timingSpec],
  );
  const rankedCarriers = useMemo(
    () =>
      buildRankedCarrierRows({
        volumeData: carrierVolumeQuery.data,
        timingByCarrier: timingSummary.byCarrier,
        resolveColor: (s) => resolvePlotSeriesStyle(s, tokens).color,
        fallbackColor: tokens.palette[0] ?? tokens.foreground,
      }),
    [carrierVolumeQuery.data, timingSummary.byCarrier, tokens],
  );
  const timingSettled = Boolean(
    matchedTimingData && !timingQuery.isPlaceholderData,
  );
  const volumeSettled = Boolean(
    carrierVolumeQuery.data && !carrierVolumeQuery.isPlaceholderData,
  );
  const otherExcludeCarriers = useMemo(
    () => resolveOtherExcludeCarriers(timingSummary.byCarrier),
    [timingSummary.byCarrier],
  );
  const volumeOtherExcludeCarriers = useMemo(
    () => resolveVolumeOtherExcludeCarriers(carrierVolumeQuery.data),
    [carrierVolumeQuery.data],
  );
  const otherComplement = resolveOtherComplementState({
    appliedCarrier,
    excludeCarriers: otherExcludeCarriers,
    explicitExcludeCarriers,
    timingSettled,
    timingHasOther: timingSummary.byCarrier.has(OTHER_CARRIER_KEY),
    timingError: timingQuery.error,
  });

  const rowsInput = buildShipmentRowsQueryInput({
    dateFrom: displayedDeliveryFrom,
    dateTo: displayedDeliveryTo,
    basis: timingView,
    carrier: appliedCarrier,
    excludeCarriers:
      otherComplement.status === "proven"
        ? otherComplement.excludeCarriers
        : undefined,
    inclusion,
    exclusionReason: exclusionFilter,
    sortBy,
    sortDir,
    page,
    pageSize: ROWS_PAGE_SIZE,
  });

  const rowsQueryEnabled =
    otherComplement.status === "not_applicable" ||
    otherComplement.status === "proven";

  // An unresolved Other selection must never issue a broader request or
  // reuse its predecessor's rows. Keep the pending key distinct from valid inputs.
  const rowsQuery = useQuery({
    ...(rowsQueryEnabled
      ? plot.shipmentRows.queryOptions(rowsInput)
      : {
          queryKey: [
            "operation",
            plot.shipmentRows.id,
            { input: rowsInput },
          ] as const,
          queryFn: skipToken,
        }),
    enabled: rowsQueryEnabled,
  });

  const emptyRowsData = buildEmptyShipmentRowsOutput({
    dateFrom: displayedDeliveryFrom,
    dateTo: displayedDeliveryTo,
    basis: timingView,
    page,
    pageSize: ROWS_PAGE_SIZE,
  });

  const { matchedRowsData, rowsError, rowsIsLoading, rowsIsUpdating } =
    resolveShipmentRowsViewState({
      otherComplement,
      rowsQueryEnabled,
      rowsQueryData: rowsQuery.data,
      rowsQueryError: rowsQuery.error,
      rowsQueryLoading: rowsQuery.isLoading,
      rowsQueryPlaceholder: rowsQuery.isPlaceholderData,
      rowsQueryFetching: rowsQuery.isFetching,
      timingView,
      emptyRowsData,
    });

  const resolvedRows = matchedRowsData?.rows ?? [];
  const carrierLogosByKey = buildCarrierLogoMap(resolvedRows);

  const timingScale = useMemo(
    () =>
      Math.max(
        0,
        timingSummary.overall.p90 ?? 0,
        ...rankedCarriers.rows.map((row) => row.p90 ?? 0),
      ),
    [timingSummary.overall.p90, rankedCarriers.rows],
  );

  const takeaway = useMemo(
    () => buildShippingTakeaway(timingSpec, timingSummary.overall),
    [timingSpec, timingSummary.overall],
  );
  const periods = useMemo(
    () =>
      (timingTrendData?.buckets ?? volumeQuery.data?.buckets ?? []).map(
        (b) => b.key,
      ),
    [timingTrendData, volumeQuery.data],
  );

  const highlightedCarrierLabel = resolveCarrierDisplayLabel(
    highlightedCarrier,
    rankedCarriers.rows,
    resolvedRows,
  );
  const appliedCarrierLabel = resolveCarrierDisplayLabel(
    appliedCarrier,
    rankedCarriers.rows,
    resolvedRows,
    {
      otherExcludedCount:
        otherComplement.status === "proven"
          ? otherComplement.excludeCarriers.length
          : undefined,
      preferGenericOtherLabel: explicitExcludeCarriers !== undefined,
    },
  );

  const highlightCompatibility = useMemo(
    () =>
      describeReportFilterCompatibility({
        carrierKey: highlightedCarrier,
        bucketDateBasis: highlightedBucket?.dateBasis ?? null,
      }),
    [highlightedCarrier, highlightedBucket],
  );

  const unfiltered = resolveUnfilteredLabels({
    appliedCarrier,
    hasDeliveryFilter: Boolean(clampedAppliedDeliveryRange),
    hasActivityFilter: Boolean(clampedAppliedActivityRange),
  });

  const highlightedOther = resolveHighlightedOtherFilter({
    highlightedCarrier,
    timingByCarrier: timingSummary.byCarrier,
    timingSettled,
    volumeExcludeCarriers: volumeOtherExcludeCarriers,
    volumeSettled,
  });
  const canApplyHighlightedFilter =
    highlightedOther.canApply || Boolean(highlightedBucket);

  const applyHighlightedFilters = () => {
    if (!canApplyHighlightedFilter) return;
    commitSearch((prev) =>
      mergeHighlightIntoSearch({
        prev,
        highlightedCarrier,
        canApplyOtherCarrier: highlightedOther.canApply,
        highlightedOtherExcludeCarriers: highlightedOther.applyExcludeCarriers,
        highlightedBucket,
        deliveryBounds: {
          from: displayedDeliveryFrom,
          to: displayedDeliveryTo,
        },
        activityBounds: {
          from: displayedActivityFrom,
          to: displayedActivityTo,
        },
      }),
    );
    clearHighlight();
  };

  const resetAllFilters = () => {
    commitSearch((prev) => ({
      ...prev,
      carrier: undefined,
      excludeCarriers: undefined,
      deliveryFrom: undefined,
      deliveryTo: undefined,
      activityFrom: undefined,
      activityTo: undefined,
      exclusion: undefined,
      inclusion: undefined,
      page: 1,
    }));
  };

  const handleCopyLink = async () => {
    if (typeof window === "undefined") return;
    const relative = buildShipmentsInsightsUrl(
      window.location.pathname,
      search,
    );
    const fullUrl = new URL(relative, window.location.origin).toString();
    const ok = await copyTextWithToast(fullUrl, "Copied report link");
    if (ok) {
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    }
  };

  const exploreSearch =
    otherComplement.status === "pending" || otherComplement.status === "error"
      ? undefined
      : buildShippingExploreSearch({
          from: analyticsWindow.storedFrom,
          to: isAllTime ? undefined : dateTo,
          granularity,
          isAllTime,
          timingSpec,
          breakdownMode,
          appliedCarrier,
          appliedCarrierLabel,
          appliedDeliveryRange: clampedAppliedDeliveryRange,
          appliedActivityRange: clampedAppliedActivityRange,
          rowsInput:
            otherComplement.status === "expected_empty" ? undefined : rowsInput,
        });

  const inspectVolume = (target: PlotInspectTarget) =>
    volumeQuery.data && evidence.inspect(target, volumeQuery.data);
  const inspectStatus = (target: PlotInspectTarget) =>
    statusQuery.data && evidence.inspect(target, statusQuery.data);

  const handleSelectCarrier = (row: RankedCarrierRow) => {
    setHighlightedCarrier((prev) => (prev === row.key ? null : row.key));
  };

  const handleHighlightBucket = (
    bucket: PlotBucket,
    dateBasis: ShipmentDateBasis,
    originatingBounds: { from: string; to: string },
  ) => {
    const clamped = clampDateRangeToBounds(
      { start: bucket.start, end: bucket.end },
      originatingBounds,
    );
    if (!clamped) return;
    const isClamped =
      clamped.start !== bucket.start || clamped.end !== bucket.end;
    const label = isClamped
      ? formatHumanDateRange(clamped.start, clamped.end)
      : bucket.label;
    setHighlightedBucket((prev) =>
      prev?.key === bucket.key &&
      prev.dateBasis === dateBasis &&
      prev.start === clamped.start &&
      prev.end === clamped.end
        ? null
        : {
            key: bucket.key,
            label,
            start: clamped.start,
            end: clamped.end,
            dateBasis,
          },
    );
  };

  const handleInspectCarrier = (row: RankedCarrierRow) => {
    const sourceData = carrierVolumeQuery.data ?? volumeQuery.data;
    if (!row.volumeSeries || !sourceData) return;
    evidence.inspect(
      {
        series: row.volumeSeries,
        bucketIndex: null,
        bucket: null,
        value: row.volumeCount,
        buckets: sourceData.buckets,
      },
      sourceData,
    );
  };

  const listHref = buildShipmentListUrl({
    dateFrom: displayedActivityFrom,
    dateTo: displayedActivityTo,
    carrierKey: appliedCarrier,
  });
  const pivotHref = buildShipmentListUrl({
    dateFrom: displayedActivityFrom,
    dateTo: displayedActivityTo,
    carrierKey: appliedCarrier,
    pivot: true,
  });

  return (
    <PlotEvidenceInspector
      selection={evidence.selection}
      onClose={evidence.close}
    >
      <SeriesCursorProvider periods={periods}>
        <Stack gap="md">
          <AnalyticsToolbar exploreSearch={exploreSearch}>
            <AnalyticsRangeControls
              analyticsWindow={analyticsWindow}
              label="Shipments window"
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void handleCopyLink()}
              className="gap-1.5 text-muted-foreground hover:text-foreground"
            >
              {copiedLink ? (
                <CheckIcon aria-hidden="true" className="size-3.5" />
              ) : (
                <CopyIcon aria-hidden="true" className="size-3.5" />
              )}
              <span>{copiedLink ? "Copied" : "Copy link"}</span>
            </Button>
          </AnalyticsToolbar>

          <HighlightFilterBar
            highlightedCarrierLabel={highlightedCarrierLabel}
            highlightedBucket={highlightedBucket}
            compatibility={highlightCompatibility}
            canApply={canApplyHighlightedFilter}
            onApply={applyHighlightedFilters}
            onClear={clearHighlight}
          />

          <AppliedFilterChips
            appliedCarrier={appliedCarrier}
            appliedCarrierLabel={appliedCarrierLabel}
            appliedDeliveryRange={clampedAppliedDeliveryRange}
            appliedActivityRange={clampedAppliedActivityRange}
            exclusionFilter={exclusionFilter}
            onClearCarrier={() =>
              commitSearch((prev) => ({
                ...prev,
                carrier: undefined,
                excludeCarriers: undefined,
                page: 1,
              }))
            }
            onClearDelivery={() =>
              commitSearch((prev) => ({
                ...prev,
                excludeCarriers: undefined,
                deliveryFrom: undefined,
                deliveryTo: undefined,
                page: 1,
              }))
            }
            onClearActivity={() =>
              commitSearch((prev) => ({
                ...prev,
                activityFrom: undefined,
                activityTo: undefined,
                page: 1,
              }))
            }
            onClearExclusion={() =>
              commitSearch((prev) => ({
                ...prev,
                exclusion: undefined,
                inclusion: undefined,
                page: 1,
              }))
            }
            onResetAll={resetAllFilters}
          />

          <TimingReportHeader
            timingView={timingView}
            timingSpec={timingSpec}
            takeaway={takeaway}
            hasData={Boolean(matchedTimingData)}
            summary={timingSummary.overall}
            legacyTimeBasisCount={matchedRowsData?.legacyTimeBasisCount ?? 0}
            displayedDeliveryFrom={displayedDeliveryFrom}
            displayedDeliveryTo={displayedDeliveryTo}
            displayedActivityFrom={displayedActivityFrom}
            displayedActivityTo={displayedActivityTo}
            totalShipments={rankedCarriers.totalShipments}
            unfilteredLabel={unfiltered.timing}
            isUpdating={timingIsUpdating}
            exclusionFilter={exclusionFilter}
            showMethodology={showMethodology}
            onToggleMethodology={() => setShowMethodology((prev) => !prev)}
            onChangeView={(nextView) =>
              commitSearch((prev) => ({
                ...prev,
                view: nextView,
                excludeCarriers: undefined,
                exclusion: undefined,
                page: 1,
              }))
            }
            onToggleExclusion={(reason) =>
              commitSearch((prev) => ({
                ...prev,
                exclusion: reason ?? undefined,
                inclusion: reason ? "excluded" : undefined,
                page: 1,
              }))
            }
          />

          <TimingTrendSection
            timingSpec={timingSpec}
            timingTrendData={timingTrendData}
            timingSummary={timingSummary.overall}
            error={timingQuery.error}
            isUpdating={timingIsUpdating}
            unfilteredLabel={unfiltered.timing}
            displayedDeliveryFrom={displayedDeliveryFrom}
            displayedDeliveryTo={displayedDeliveryTo}
            highlightedBucket={highlightedBucket}
            onHighlightBucket={(bucket) =>
              handleHighlightBucket(bucket, "delivery", {
                from: timingTrendData?.dateFrom ?? displayedDeliveryFrom,
                to: timingTrendData?.dateTo ?? displayedDeliveryTo,
              })
            }
          />

          <CarrierBreakdownTable
            rows={rankedCarriers.rows}
            timingSpec={timingSpec}
            timingScale={timingScale}
            highlightedCarrier={highlightedCarrier}
            carrierLogosByKey={carrierLogosByKey}
            activityDateRange={{
              from: displayedActivityFrom,
              to: displayedActivityTo,
            }}
            deliveryDateRange={{
              from: displayedDeliveryFrom,
              to: displayedDeliveryTo,
            }}
            hasIncompatibleOther={rankedCarriers.hasIncompatibleOther}
            unfilteredLabel={unfiltered.carrierBreakdown}
            isUpdating={carrierVolumeIsUpdating || timingIsUpdating}
            onSelectCarrier={handleSelectCarrier}
            onInspectCarrier={handleInspectCarrier}
          />

          <ActivityPlotsSection
            volumeData={volumeQuery.data}
            volumeError={volumeQuery.error}
            volumeLoading={volumeQuery.isLoading}
            volumeUpdating={volumeIsUpdating}
            breakdownMode={breakdownMode}
            onBreakdownModeChange={(nextMode) =>
              commitSearch((prev) => ({ ...prev, breakdown: nextMode }), {
                replace: true,
              })
            }
            statusData={statusQuery.data}
            statusError={statusQuery.error}
            statusUpdating={statusIsUpdating}
            unfilteredLabel={unfiltered.activity}
            displayedActivityFrom={displayedActivityFrom}
            displayedActivityTo={displayedActivityTo}
            onInspectVolume={inspectVolume}
            onInspectStatus={inspectStatus}
            onHighlightVolumeBucket={(bucket) =>
              handleHighlightBucket(bucket, "activity", {
                from: volumeQuery.data?.dateFrom ?? displayedActivityFrom,
                to: volumeQuery.data?.dateTo ?? displayedActivityTo,
              })
            }
            onHighlightStatusBucket={(bucket) =>
              handleHighlightBucket(bucket, "activity", {
                from: statusQuery.data?.dateFrom ?? displayedActivityFrom,
                to: statusQuery.data?.dateTo ?? displayedActivityTo,
              })
            }
          />

          {/* Server-paginated, server-sorted contributing records table backed by plot.shipmentRows */}
          <ShipmentContributingTable
            timingSpec={timingSpec}
            dateFrom={displayedDeliveryFrom}
            dateTo={displayedDeliveryTo}
            rowsData={matchedRowsData}
            error={rowsError}
            isLoading={rowsIsLoading}
            isUpdating={rowsIsUpdating}
            inclusion={inclusion}
            onInclusionChange={(nextInclusion) =>
              commitSearch(
                (prev) => ({
                  ...prev,
                  inclusion: nextInclusion,
                  exclusion:
                    nextInclusion === "excluded" ? prev.exclusion : undefined,
                  page: 1,
                }),
                { replace: true },
              )
            }
            sortBy={sortBy}
            sortDir={sortDir}
            onSortChange={(nextSortBy, nextSortDir) =>
              commitSearch(
                (prev) => ({
                  ...prev,
                  sortBy: nextSortBy,
                  sortDir: nextSortDir,
                  page: 1,
                }),
                { replace: true },
              )
            }
            page={page}
            pageSize={ROWS_PAGE_SIZE}
            onPageChange={(nextPage) =>
              commitSearch((prev) => ({ ...prev, page: nextPage }), {
                replace: true,
              })
            }
            appliedCarrier={appliedCarrier}
            appliedCarrierLabel={appliedCarrierLabel}
            onClearAppliedCarrier={() =>
              commitSearch((prev) => ({
                ...prev,
                carrier: undefined,
                excludeCarriers: undefined,
                page: 1,
              }))
            }
            exclusionFilter={exclusionFilter}
            onSelectExclusion={(reason) =>
              commitSearch(
                (prev) => ({
                  ...prev,
                  exclusion: reason ?? undefined,
                  inclusion: reason ? "excluded" : prev.inclusion,
                  page: 1,
                }),
                { replace: true },
              )
            }
            highlightedCarrier={highlightedCarrier}
            highlightedExcludeCarriers={
              highlightedOther.highlightExcludeCarriers
            }
            highlightedDeliveryRange={
              highlightedBucket?.dateBasis === "delivery"
                ? {
                    start: highlightedBucket.start,
                    end: highlightedBucket.end,
                  }
                : null
            }
            unfilteredLabel={unfiltered.rows}
            listHref={listHref}
            pivotHref={pivotHref}
          />
        </Stack>
      </SeriesCursorProvider>
    </PlotEvidenceInspector>
  );
}

export function ShipmentsInsightsPage() {
  const rawSearch = useSearch({ strict: false });
  const navigate = useNavigate();
  const search = useMemo(
    () => parseShipmentsInsightsSearch(rawSearch),
    [rawSearch],
  );

  return (
    <Page variant="list" title="Shipment insights" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <ShipmentsInsights
          search={search}
          onSearchChange={(next, options) =>
            void navigate({
              search: (() => next) as never,
              replace: options?.replace ?? false,
            })
          }
        />
      </div>
    </Page>
  );
}
