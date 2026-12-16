import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import {
  AnalyticsToolbar,
  QueryErrorSheet,
} from "~/domains/plot/ui/analytics-chrome";
import { PlotCanvas } from "~/domains/plot/ui/plot-canvas";
import {
  ALL_TIME_LOOKBACK_DAYS,
  ALL_TIME_SEARCH_VALUE,
  buildExploreSearch,
  formatHumanDateRange,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { formatPercent } from "~/lib/number-format";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { TransitTimeIcon } from "~/ui/icons/transit-time.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { VendorIcon } from "~/ui/icons/vendor.gen";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

const WINDOWS = [
  { id: "90d", label: "90D", days: 90, granularity: "week" as const },
  { id: "180d", label: "6M", days: 180, granularity: "month" as const },
  { id: "365d", label: "1Y", days: 365, granularity: "month" as const },
  { id: "730d", label: "2Y", days: 730, granularity: "month" as const },
  { id: "all", label: "All", days: 0, granularity: "month" as const },
] as const;

export function ShipmentsInsights() {
  const [windowId, setWindowId] =
    useState<(typeof WINDOWS)[number]["id"]>("365d");
  const activeWindow = WINDOWS.find((w) => w.id === windowId) ?? WINDOWS[2];
  const isAllTime = activeWindow.id === "all";
  const dateTo = householdLocalDate();
  const dateFrom = isAllTime
    ? householdDaysAgo(ALL_TIME_LOOKBACK_DAYS)
    : householdDaysAgo(activeWindow.days - 1);

  const volumeQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: activeWindow.granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [{ metric: "shipments_count", groupBy: "carrier", topN: 7 }],
    }),
  );

  // Request both per-carrier series (for the chart) and an ungrouped series (for the true total count KPI).
  const transitQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: "month",
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          seriesKey: "by_carrier",
          metric: "shipments_transit_p50_hours",
          groupBy: "carrier",
          topN: 6,
        },
        {
          seriesKey: "overall",
          metric: "shipments_transit_p50_hours",
        },
      ],
    }),
  );

  const { totalShipments, topNamedCarrier, unknownCarrier, unknownShare } =
    useMemo(() => {
      const series = volumeQuery.data?.series ?? [];
      const total = series.reduce((sum, s) => sum + (s.total ?? 0), 0);
      const topNamed = series.find((s) => !s.isRemainder) ?? null;
      const unknown =
        series.find(
          (s) =>
            s.breakdownKey === "__unknown_carrier__" || s.pattern === "hatch",
        ) ?? null;
      const share = total > 0 && unknown ? (unknown.total ?? 0) / total : 0;
      return {
        totalShipments: total,
        topNamedCarrier: topNamed,
        unknownCarrier: unknown,
        unknownShare: share,
      };
    }, [volumeQuery.data]);

  const transitCarrierData = useMemo(() => {
    if (!transitQuery.data) return null;
    return {
      ...transitQuery.data,
      series: transitQuery.data.series.filter(
        (s) => s.requestId === "by_carrier",
      ),
    };
  }, [transitQuery.data]);

  const verifiedTransitCount = useMemo(() => {
    const overall = transitQuery.data?.series.find(
      (s) => s.requestId === "overall",
    );
    return overall?.count ?? 0;
  }, [transitQuery.data]);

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
          ? `${formatPlotValue(topNamedCarrier.total, "count")} ${topNamedCarrier.total === 1 ? "shipment" : "shipments"}`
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
        preset: "shipments-carrier-volume",
        from: isAllTime ? ALL_TIME_SEARCH_VALUE : dateFrom,
        to: dateTo,
        granularity: activeWindow.granularity,
      }),
    [activeWindow.granularity, dateFrom, dateTo, isAllTime],
  );

  return (
    <Stack gap="md">
      <AnalyticsToolbar exploreSearch={exploreSearch}>
        <Picker
          mode="segmented"
          compact
          label="Shipments window"
          value={windowId}
          onValueChange={(val) =>
            val && setWindowId(val as (typeof WINDOWS)[number]["id"])
          }
          options={WINDOWS.map((w) => ({ value: w.id, label: w.label }))}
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
              subtitle="Top 7 named carriers · unknown carriers shown separately"
              height={320}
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
      ) : transitQuery.isLoading && !transitCarrierData ? (
        <Skeleton className="rounded-card h-[280px] w-full" />
      ) : transitCarrierData ? (
        <PlotCanvas
          data={transitCarrierData}
          layout="overlay"
          title="Typical transit time"
          subtitle="Median hours from carrier acceptance scan to verified delivery (estimates excluded)"
          emptyMessage="No verified transit times in this window"
          emptyDescription="Requires both a carrier acceptance scan and a verified delivery timestamp (estimated dates are excluded)."
          height={280}
          csvFilename={`cubby-shipments-transit-p50-${dateFrom}-${dateTo}.csv`}
        />
      ) : null}
    </Stack>
  );
}
