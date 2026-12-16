import type { PlotGranularity } from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
  QueryErrorSheet,
} from "~/domains/plot/ui/analytics-chrome";
import {
  PlotCanvas,
  type PlotInspectTarget,
} from "~/domains/plot/ui/plot-canvas";
import {
  PlotEvidenceInspector,
  usePlotEvidence,
} from "~/domains/plot/ui/plot-evidence-inspector";
import {
  buildExploreSearch,
  formatHumanDateRange,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import {
  formatSeriesSampleCount,
  splitRollupSeries,
} from "~/domains/plot/ui/plot-layout";
import { useAnalyticsWindow } from "~/domains/plot/ui/use-analytics-window";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { formatPercent } from "~/lib/number-format";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { TransitTimeIcon } from "~/ui/icons/transit-time.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { VendorIcon } from "~/ui/icons/vendor.gen";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

/** Shipments bucket by week at most: daily delivery counts are too sparse to read. */
function shipmentGranularity(spanDays: number): PlotGranularity {
  return spanDays <= 120 ? "week" : "month";
}

export function ShipmentsInsights() {
  const analyticsWindow = useAnalyticsWindow({
    defaultRange: "1y",
    granularityFor: shipmentGranularity,
  });
  const { dateFrom, dateTo, isAllTime, granularity } = analyticsWindow;
  const evidence = usePlotEvidence();

  const volumeQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [{ metric: "shipment.count", groupBy: "carrier", topN: 7 }],
    }),
    placeholderData: (prev) => prev,
  });

  // The grouped transit request also returns its `rollup` (all carriers), whose
  // count is the verified-transit KPI; no separate ungrouped request.
  const transitQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        { metric: "shipment.transit_p50_hours", groupBy: "carrier", topN: 6 },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  const { totalShipments, topNamedCarrier, unknownCarrier, unknownShare } =
    useMemo(() => {
      const { plotted, rollups } = splitRollupSeries(
        volumeQuery.data?.series ?? [],
      );
      const total =
        rollups[0]?.total ??
        plotted.reduce((sum, s) => sum + (s.total ?? 0), 0);
      const unknown = plotted.find((s) => s.role === "unresolved") ?? null;
      return {
        totalShipments: total,
        topNamedCarrier: plotted.find((s) => s.role === "named") ?? null,
        unknownCarrier: unknown,
        unknownShare: total > 0 && unknown ? (unknown.total ?? 0) / total : 0,
      };
    }, [volumeQuery.data]);

  const verifiedTransitCount = useMemo(
    () =>
      transitQuery.data?.series.find((s) => s.role === "rollup")?.count ?? 0,
    [transitQuery.data],
  );

  const displayedDateFrom = volumeQuery.data?.dateFrom ?? dateFrom;
  const displayedDateTo = volumeQuery.data?.dateTo ?? dateTo;

  const kpiItems: KeyNumber[] = useMemo(
    () => [
      {
        id: "total",
        label: "Shipments",
        icon: ShipmentIcon,
        value: volumeQuery.data
          ? formatPlotValue(totalShipments, "count")
          : "—",
        context: formatHumanDateRange(displayedDateFrom, displayedDateTo),
      },
      {
        id: "top-carrier",
        label: "Top carrier",
        icon: VendorIcon,
        value: topNamedCarrier?.label ?? "None named",
        context: topNamedCarrier
          ? formatSeriesSampleCount(topNamedCarrier, topNamedCarrier.total ?? 0)
          : "No named carriers in window",
      },
      {
        id: "unknown-carrier",
        label: "Carrier unknown",
        icon: UnknownIcon,
        value: volumeQuery.data
          ? formatPlotValue(unknownCarrier?.total ?? 0, "count")
          : "—",
        tone: unknownShare >= 0.25 ? "warning" : undefined,
        context:
          unknownCarrier && totalShipments > 0
            ? `${formatPercent(unknownShare, { maximumFractionDigits: 0 })} of shipments`
            : "All carriers identified",
      },
      {
        id: "verified-transit",
        label: "Verified transit",
        icon: TransitTimeIcon,
        value: transitQuery.data
          ? formatPlotValue(verifiedTransitCount, "count")
          : "—",
        context: "Carrier scan → delivery",
      },
    ],
    [
      displayedDateFrom,
      displayedDateTo,
      topNamedCarrier,
      totalShipments,
      transitQuery.data,
      unknownCarrier,
      unknownShare,
      verifiedTransitCount,
      volumeQuery.data,
    ],
  );

  const exploreSearch = useMemo(
    () =>
      buildExploreSearch({
        from: analyticsWindow.storedFrom,
        to: isAllTime ? undefined : dateTo,
        granularity,
        layout: "breakdown",
        series: [{ metric: "shipment.count", groupBy: "carrier", topN: 7 }],
      }),
    [analyticsWindow.storedFrom, dateTo, granularity, isAllTime],
  );

  const inspectVolume = (target: PlotInspectTarget) =>
    volumeQuery.data && evidence.inspect(target, volumeQuery.data);
  const inspectTransit = (target: PlotInspectTarget) =>
    transitQuery.data && evidence.inspect(target, transitQuery.data);

  return (
    <PlotEvidenceInspector
      selection={evidence.selection}
      onClose={evidence.close}
    >
      <Stack gap="md">
        <AnalyticsToolbar exploreSearch={exploreSearch}>
          <AnalyticsRangeControls
            analyticsWindow={analyticsWindow}
            label="Shipments window"
          />
        </AnalyticsToolbar>

        <KeyNumbers
          layout="strip"
          label="Shipments summary"
          loadingCount={
            volumeQuery.isLoading && !volumeQuery.data ? 4 : undefined
          }
          items={kpiItems}
        />

        {/* Volume stacked by carrier */}
        {volumeQuery.error ? (
          <QueryErrorSheet label="shipment volume" error={volumeQuery.error} />
        ) : volumeQuery.isLoading && !volumeQuery.data ? (
          <Skeleton className="rounded-card h-[340px] w-full" />
        ) : volumeQuery.data ? (
          <div className="grid gap-4 lg:grid-cols-3">
            <div className="lg:col-span-2">
              <PlotCanvas
                data={volumeQuery.data}
                layout="breakdown"
                title="Shipments over time by carrier"
                subtitle="Top 7 named carriers · unknown carriers shown separately · click a bar to inspect"
                height={320}
                onInspect={inspectVolume}
                csvFilename={`cubby-shipments-${dateFrom}-${dateTo}.csv`}
              />
            </div>
            <div>
              <PlotCanvas
                data={volumeQuery.data}
                layout="donut"
                title="Carrier share"
                subtitle="Share of shipments across the window"
                donutCenterLabel="Shipments"
                height={320}
                onInspect={inspectVolume}
                csvFilename={`cubby-shipments-share-${dateFrom}-${dateTo}.csv`}
              />
            </div>
          </div>
        ) : null}

        {/* Evidence-backed transit times (p50) */}
        {transitQuery.error ? (
          <QueryErrorSheet
            label="carrier transit times"
            error={transitQuery.error}
          />
        ) : transitQuery.isLoading && !transitQuery.data ? (
          <Skeleton className="rounded-card h-[280px] w-full" />
        ) : transitQuery.data ? (
          <PlotCanvas
            data={transitQuery.data}
            layout="overlay"
            title="Typical transit time"
            subtitle="Median hours from carrier acceptance scan to verified delivery (estimates excluded)"
            emptyMessage="No verified transit times in this window"
            emptyDescription="Requires both a carrier acceptance scan and a verified delivery timestamp (estimated dates are excluded)."
            height={280}
            onInspect={inspectTransit}
            csvFilename={`cubby-shipments-transit-p50-${dateFrom}-${dateTo}.csv`}
          />
        ) : null}
      </Stack>
    </PlotEvidenceInspector>
  );
}
