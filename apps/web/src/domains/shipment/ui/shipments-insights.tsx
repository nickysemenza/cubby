import type {
  PlotGranularity,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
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
import { Page } from "~/entity/page/page";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { formatPercent } from "~/lib/number-format";
import {
  ChartCard,
  ChartSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { EChartRangePill, EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { TransitTimeIcon } from "~/ui/icons/transit-time.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { VendorIcon } from "~/ui/icons/vendor.gen";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

const P50 = "shipment.transit_p50_hours";
const P90 = "shipment.transit_p90_hours";

interface CarrierTransit {
  key: string;
  series: PlotSeriesOut;
  p50: number | null;
  p90: number | null;
}

/** Window p50 and p90 per carrier, matched by breakdown key, busiest first. */
function carrierTransit(data: PlotQueryOutput | undefined): {
  rows: CarrierTransit[];
  overall: { p50: number | null; p90: number | null; count: number };
} {
  const { plotted, rollups } = splitRollupSeries(data?.series ?? []);
  const p90ByKey = new Map(
    plotted
      .filter((s) => s.metric === P90)
      .map((s) => [s.breakdownKey, s.total]),
  );
  const rows = plotted
    .filter((s) => s.metric === P50 && s.breakdownKey !== null)
    .map((s) => ({
      key: s.breakdownKey!,
      series: s,
      p50: s.total,
      p90: p90ByKey.get(s.breakdownKey) ?? null,
    }))
    .sort((a, b) => (b.series.count ?? 0) - (a.series.count ?? 0));
  const rollup = (metric: string) => rollups.find((s) => s.metric === metric);
  return {
    rows,
    overall: {
      p50: rollup(P50)?.total ?? null,
      p90: rollup(P90)?.total ?? null,
      count: rollup(P50)?.count ?? 0,
    },
  };
}

/** p50–p90 on a scale shared by every row, so carriers compare at a glance. */
function TransitPill({
  p50,
  p90,
  scale,
  label,
  width = 120,
  color,
}: {
  p50: number | null;
  p90: number | null;
  scale: number;
  label: string;
  width?: number;
  color?: string;
}) {
  if (p50 == null || p90 == null || scale <= 0) return null;
  return (
    <EChartRangePill
      min={0}
      max={scale}
      low={p50}
      high={p90}
      p50={p50}
      width={width}
      height={16}
      color={color}
      label={`${label}: median ${formatPlotValue(p50, "hours")}, 90th percentile ${formatPlotValue(p90, "hours")}`}
    />
  );
}

/** Shipments bucket by week at most: daily delivery counts are too sparse to read. */
function shipmentGranularity(spanDays: number): PlotGranularity {
  return spanDays <= 120 ? "week" : "month";
}

function ShipmentsInsights() {
  const tokens = useChartTokens();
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

  // Household p50 and p90 per bucket, drawn as one p50–p90 envelope.
  const transitQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [{ metric: P50 }, { metric: P90 }],
    }),
    placeholderData: (prev) => prev,
  });

  // Per-carrier p50 and p90 over the window; the rollups carry the household
  // figures and the verified-transit count.
  const carrierTransitQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        { metric: P50, groupBy: "carrier", topN: 6 },
        { metric: P90, groupBy: "carrier", topN: 6 },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  // Shipments by their latest status on the same activity-date axis the
  // Shipment list filters by, so a drilled slice matches the list 1:1.
  const statusQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [{ metric: "shipment.count", groupBy: "shipmentStatus" }],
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

  const transit = useMemo(
    () => carrierTransit(carrierTransitQuery.data),
    [carrierTransitQuery.data],
  );
  const carrierColorByKey = useMemo(() => {
    const map = new Map<string, string>();
    const { plotted } = splitRollupSeries(volumeQuery.data?.series ?? []);
    for (const s of plotted) {
      if (s.breakdownKey !== null) {
        map.set(s.breakdownKey, resolvePlotSeriesStyle(s, tokens).color);
      }
    }
    return map;
  }, [volumeQuery.data, tokens]);
  const transitRows = useMemo(
    () =>
      transit.rows.map((row) => ({
        ...row,
        color:
          carrierColorByKey.get(row.key) ??
          resolvePlotSeriesStyle(row.series, tokens).color,
      })),
    [transit.rows, carrierColorByKey, tokens],
  );
  const transitChartRows = useMemo<ChartRowsDatum[]>(
    () =>
      transitRows.map((row) => ({
        key: row.key,
        label: row.series.label,
        value: row.p50,
        color: row.color,
        detail: [
          row.p90 != null ? `p90 ${formatPlotValue(row.p90, "hours")}` : null,
          formatSeriesSampleCount(row.series, row.series.count ?? 0),
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    [transitRows],
  );
  const transitScale = Math.max(
    0,
    transit.overall.p90 ?? 0,
    ...transit.rows.map((row) => row.p90 ?? 0),
  );
  const volume = useMemo(() => {
    const data = volumeQuery.data;
    if (!data) return null;
    const { plotted, rollups } = splitRollupSeries(data.series);
    const values =
      rollups[0]?.values ??
      data.buckets.map((_, i) =>
        plotted.reduce((sum, s) => sum + (s.values[i] ?? 0), 0),
      );
    return { buckets: data.buckets, values };
  }, [volumeQuery.data]);
  const periods = useMemo(
    () => (volumeQuery.data?.buckets ?? []).map((b) => b.key),
    [volumeQuery.data],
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
        spark: volume ? (
          <EChartSparkBars
            values={volume.values}
            periods={volume.buckets.map((b) => b.key)}
            partialLast={volume.buckets.at(-1)?.isPartial}
            width={64}
            height={20}
            label="Shipments by period"
            describe={(i) =>
              (volume.buckets[i]?.label ?? "") +
              ", " +
              formatPlotValue(volume.values[i], "count") +
              (volume.buckets[i]?.isPartial ? " · partial" : "")
            }
            formatValue={(v) => formatPlotValue(v, "count")}
          />
        ) : undefined,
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
        label: "Transit p50",
        icon: TransitTimeIcon,
        value: carrierTransitQuery.data
          ? formatPlotValue(transit.overall.p50, "hours")
          : "—",
        spark: (
          <TransitPill
            p50={transit.overall.p50}
            p90={transit.overall.p90}
            scale={transitScale}
            label="All carriers"
            width={64}
          />
        ),
        context:
          transit.overall.p90 != null
            ? `p90 ${formatPlotValue(transit.overall.p90, "hours")} · ${formatPlotValue(transit.overall.count, "count")} verified`
            : "Carrier scan → delivery",
      },
    ],
    [
      carrierTransitQuery.data,
      displayedDateFrom,
      displayedDateTo,
      topNamedCarrier,
      totalShipments,
      transit,
      transitScale,
      unknownCarrier,
      unknownShare,
      volume,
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
  const inspectStatus = (target: PlotInspectTarget) =>
    statusQuery.data && evidence.inspect(target, statusQuery.data);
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
            <QueryErrorSheet
              label="shipment volume"
              error={volumeQuery.error}
            />
          ) : volumeQuery.isLoading && !volumeQuery.data ? (
            <Skeleton className="h-[340px] w-full rounded-sheet" />
          ) : volumeQuery.data ? (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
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

          {/* Status mix on the Shipment list's own activity-date axis */}
          {statusQuery.error ? (
            <QueryErrorSheet
              label="shipment status"
              error={statusQuery.error}
            />
          ) : statusQuery.data ? (
            <PlotCanvas
              data={statusQuery.data}
              layout="breakdown"
              title="Shipments by status"
              subtitle="Latest status per shipment, by activity date · click a bar for the matching Shipment list"
              height={260}
              onInspect={inspectStatus}
              csvFilename={`cubby-shipments-status-${dateFrom}-${dateTo}.csv`}
            />
          ) : null}

          {/* Evidence-backed transit times (p50–p90 envelope) */}
          {transitQuery.error ? (
            <QueryErrorSheet
              label="carrier transit times"
              error={transitQuery.error}
            />
          ) : transitQuery.isLoading && !transitQuery.data ? (
            <Skeleton className="h-[280px] w-full rounded-sheet" />
          ) : transitQuery.data ? (
            <PlotCanvas
              data={transitQuery.data}
              layout="overlay"
              title="Typical transit time"
              subtitle="Median (line) and 90th percentile (band edge) hours from carrier acceptance scan to verified delivery · estimates excluded"
              emptyMessage="No verified transit times in this window"
              emptyDescription="Requires both a carrier acceptance scan and a verified delivery timestamp (estimated dates are excluded)."
              height={280}
              bandPairs={[{ lowMetric: P50, highMetric: P90 }]}
              deltaPolarity="up-bad"
              csvFilename={`cubby-shipments-transit-${dateFrom}-${dateTo}.csv`}
            />
          ) : null}

          {transitRows.length > 0 ? (
            <ChartCard
              eyebrow="Transit by carrier · median to p90"
              hero={
                transit.overall.p50 != null
                  ? formatPlotValue(transit.overall.p50, "hours")
                  : undefined
              }
              meta={
                transit.overall.p90 != null
                  ? `p90 ${formatPlotValue(transit.overall.p90, "hours")} · ${formatPlotValue(transit.overall.count, "count")} verified across the window on one shared scale`
                  : "Median to 90th percentile hours across the window, on one shared scale."
              }
              rows={transitChartRows}
              rowsLabel="Median transit time by carrier"
              formatValue={(value) => formatPlotValue(value, "hours")}
              total={null}
            >
              <ul aria-label="Transit by carrier" className="flex flex-col">
                {transitRows.map((row) => (
                  <li
                    key={row.key}
                    className="grid min-h-9 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 border-b border-hairline-soft text-sm last:border-b-0"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ChartSwatch color={row.color} />
                      <span className="min-w-0 truncate font-medium text-foreground-strong">
                        {row.series.label}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatSeriesSampleCount(
                          row.series,
                          row.series.count ?? 0,
                        )}
                      </span>
                    </span>
                    <TransitPill
                      p50={row.p50}
                      p90={row.p90}
                      scale={transitScale}
                      label={row.series.label}
                      color={row.color}
                    />
                    <span className="w-36 text-right font-mono text-xs tabular-nums">
                      {formatPlotValue(row.p50, "hours")} ·{" "}
                      <span className="text-muted-foreground">
                        p90 {formatPlotValue(row.p90, "hours")}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </ChartCard>
          ) : null}
        </Stack>
      </SeriesCursorProvider>
    </PlotEvidenceInspector>
  );
}

export function ShipmentsInsightsPage() {
  return (
    <Page variant="list" title="Shipment insights" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <ShipmentsInsights />
      </div>
    </Page>
  );
}
