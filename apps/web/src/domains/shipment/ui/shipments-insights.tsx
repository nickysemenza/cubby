import type { PlotGranularity } from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import type { PlotShipmentRowsOutput } from "~/domains/plot/server/shipment-rows";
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
import {
  buildExploreSearch,
  formatHumanDateRange,
} from "~/domains/plot/ui/plot-format";
import { splitRollupSeries } from "~/domains/plot/ui/plot-layout";
import { useAnalyticsWindow } from "~/domains/plot/ui/use-analytics-window";
import { entityListFor } from "~/entity/entity-list-query";
import { PIVOT_VIEW_ID } from "~/entity/entity-list/list-grouping";
import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { Page } from "~/entity/page/page";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { householdLocalDate } from "~/lib/household-date";
import { formatCount, formatPercent } from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { Picker } from "~/ui/forms/picker";
import { InfoIcon } from "~/ui/icons/info.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildRankedCarrierRows,
  buildShippingTakeaway,
  extractTimingSummary,
  formatExclusionReason,
  SHIPMENT_TIMING_VIEW_ORDER,
  SHIPMENT_TIMING_VIEWS,
  sliceTimingTrendQuery,
  type RankedCarrierRow,
  type ShipmentTimingViewId,
} from "./shipment-timing-model";
import {
  CarrierBreakdownTable,
  ShipmentContributingTable,
  type FallbackShipmentRecord,
} from "./shipment-timing-table";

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
  if (
    opts.carrierKey &&
    opts.carrierKey !== "__unknown_carrier__" &&
    opts.carrierKey !== "__other__"
  ) {
    params.set("carrierId", opts.carrierKey);
  }
  if (opts.pivot) {
    params.set("view", PIVOT_VIEW_ID);
    params.set("groupBy", JSON.stringify([{ key: "carrierId" }]));
  }
  return `${generatedBrowserRoutes.shipment.routes.list}?${params.toString()}`;
}

interface RawShipmentListRecord {
  id?: string;
  shortcode?: string;
  name?: string | null;
  displayName?: string | null;
  activityDate?: string | null;
  shipmentStatus?: string | null;
  createdAt?: string | null;
  carrier?: {
    id?: string;
    name?: string | null;
    displayImage?: { url?: string | null } | null;
  } | null;
  vendor?: {
    id?: string;
    name?: string | null;
    displayImage?: { url?: string | null } | null;
  } | null;
  purchase?: {
    id?: string;
    date?: string | null;
  } | null;
  eventSummary?: {
    firstEventDate?: string | null;
    lastEventDate?: string | null;
    activityDate?: string | null;
    shipmentStatus?: string | null;
  } | null;
}

function mapFallbackShipmentRecord(
  item: RawShipmentListRecord,
  fallbackDate: string,
): FallbackShipmentRecord | null {
  const id = item.id ?? item.shortcode;
  if (!id) return null;
  const date =
    item.activityDate ??
    item.eventSummary?.activityDate ??
    item.eventSummary?.lastEventDate ??
    (item.createdAt ? householdLocalDate(new Date(item.createdAt)) : null) ??
    fallbackDate;
  const status =
    item.shipmentStatus ?? item.eventSummary?.shipmentStatus ?? "created";
  return {
    id,
    name: item.displayName ?? item.name ?? "Package",
    date,
    status,
    carrierId: item.carrier?.id ?? null,
    carrierName: item.carrier?.name ?? "Unknown carrier",
    carrierLogoUrl: item.carrier?.displayImage?.url ?? null,
    merchantId: item.vendor?.id ?? null,
    merchantName: item.vendor?.name ?? null,
    merchantLogoUrl: item.vendor?.displayImage?.url ?? null,
    merchantCount: item.vendor?.id ? 1 : 0,
    purchaseId: item.purchase?.id ?? null,
    scanDate: item.purchase?.date ?? item.eventSummary?.firstEventDate ?? null,
    deliveryDate:
      status === "delivered"
        ? (item.eventSummary?.lastEventDate ?? date)
        : null,
  };
}

export interface ShipmentsInsightsProps {
  /** Optional exact contributing rows output once `plot.shipmentRows` is registered. */
  rowsData?: PlotShipmentRowsOutput | null;
}

export function ShipmentsInsights({ rowsData = null }: ShipmentsInsightsProps) {
  const tokens = useChartTokens();
  const analyticsWindow = useAnalyticsWindow({
    defaultRange: "1y",
    granularityFor: shipmentGranularity,
  });
  const { dateFrom, dateTo, isAllTime, granularity } = analyticsWindow;
  const evidence = usePlotEvidence();

  const [timingView, setTimingView] = useState<ShipmentTimingViewId>("order");
  const [breakdownMode, setBreakdownMode] =
    useState<BreakdownDisplayMode>("amount");
  const [highlightedCarrier, setHighlightedCarrier] = useState<string | null>(
    null,
  );
  const [exclusionFilter, setExclusionFilter] = useState<string | null>(null);
  const [showMethodology, setShowMethodology] = useState(false);

  const timingSpec = SHIPMENT_TIMING_VIEWS[timingView];

  // Escape clears transient highlight without clearing applied filters.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && highlightedCarrier !== null) {
        setHighlightedCarrier(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [highlightedCarrier]);

  // One combined timing query per view: server memoizes the underlying
  // delivery-cohort observations across ungrouped trend and per-carrier series.
  const timingQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        { seriesKey: "trend-p50", metric: timingSpec.p50Metric },
        { seriesKey: "trend-p90", metric: timingSpec.p90Metric },
        {
          seriesKey: "carrier-p50",
          metric: timingSpec.p50Metric,
          groupBy: "carrier",
          topN: 6,
        },
        {
          seriesKey: "carrier-p90",
          metric: timingSpec.p90Metric,
          groupBy: "carrier",
          topN: 6,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  // Volume by carrier with prior-period comparison so Volume, Share, Trends,
  // and Change all share one footprint and one ranked table.
  const volumeQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: isAllTime ? "none" : "previous_period",
      trimLeadingEmpty: isAllTime || undefined,
      series: [{ metric: "shipment.count", groupBy: "carrier", topN: 7 }],
    }),
    placeholderData: (prev) => prev,
  });

  // Status mix on the Shipment list's activity-date axis.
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

  const displayedDateFrom =
    timingQuery.data?.dateFrom ?? volumeQuery.data?.dateFrom ?? dateFrom;
  const displayedDateTo =
    timingQuery.data?.dateTo ?? volumeQuery.data?.dateTo ?? dateTo;

  // Live shipment list records for the contributing table when `plot.shipmentRows`
  // is not supplied, and to hydrate mapped carrier logos in the ranked table.
  const shipmentListQuery = useQuery({
    ...entityListFor("shipment").queryOptions({
      filters: {
        activityDateFrom: displayedDateFrom,
        activityDateTo: displayedDateTo,
      },
      pagination: { pageIndex: 0, pageSize: 100 },
      sorts: [{ id: "activityDate", desc: true }],
    }),
    placeholderData: (prev) => prev,
  });

  const fallbackRecords = useMemo<FallbackShipmentRecord[]>(() => {
    const items = (
      shipmentListQuery.data as { items?: RawShipmentListRecord[] } | undefined
    )?.items;
    if (!Array.isArray(items)) return [];
    const mapped: FallbackShipmentRecord[] = [];
    for (const item of items) {
      const record = mapFallbackShipmentRecord(item, displayedDateTo);
      if (record) mapped.push(record);
    }
    return mapped;
  }, [shipmentListQuery.data, displayedDateTo]);

  const carrierLogosByKey = useMemo(() => {
    const map = new Map<string, string | null>();
    if (rowsData) {
      for (const row of rowsData.rows) {
        if (row.carrierId && row.carrierLogoUrl) {
          map.set(row.carrierId, row.carrierLogoUrl);
        }
      }
    }
    for (const record of fallbackRecords) {
      if (
        record.carrierId &&
        record.carrierLogoUrl &&
        !map.has(record.carrierId)
      ) {
        map.set(record.carrierId, record.carrierLogoUrl);
      }
    }
    return map;
  }, [rowsData, fallbackRecords]);

  const timingSummary = useMemo(
    () => extractTimingSummary(timingQuery.data, timingSpec),
    [timingQuery.data, timingSpec],
  );

  const timingTrendData = useMemo(
    () => sliceTimingTrendQuery(timingQuery.data, timingSpec),
    [timingQuery.data, timingSpec],
  );

  const rankedCarriers = useMemo(
    () =>
      buildRankedCarrierRows({
        volumeData: volumeQuery.data,
        timingByCarrier: timingSummary.byCarrier,
        resolveColor: (s) => resolvePlotSeriesStyle(s, tokens).color,
        fallbackColor: tokens.accent,
      }),
    [volumeQuery.data, timingSummary.byCarrier, tokens],
  );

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

  const highlightedCarrierLabel = useMemo(() => {
    if (!highlightedCarrier) return null;
    return (
      rankedCarriers.rows.find((r) => r.key === highlightedCarrier)?.label ??
      highlightedCarrier
    );
  }, [highlightedCarrier, rankedCarriers.rows]);

  const exploreSearch = useMemo(
    () =>
      buildExploreSearch({
        from: analyticsWindow.storedFrom,
        to: isAllTime ? undefined : dateTo,
        granularity,
        layout: "overlay",
        series: [
          { metric: timingSpec.p50Metric },
          { metric: timingSpec.p90Metric },
        ],
      }),
    [
      analyticsWindow.storedFrom,
      dateTo,
      granularity,
      isAllTime,
      timingSpec.p50Metric,
      timingSpec.p90Metric,
    ],
  );

  const inspectVolume = (target: PlotInspectTarget) =>
    volumeQuery.data && evidence.inspect(target, volumeQuery.data);
  const inspectStatus = (target: PlotInspectTarget) =>
    statusQuery.data && evidence.inspect(target, statusQuery.data);

  const handleSelectCarrier = (row: RankedCarrierRow) => {
    setHighlightedCarrier((prev) => (prev === row.key ? null : row.key));
  };

  const handleInspectCarrier = (row: RankedCarrierRow) => {
    if (!row.volumeSeries || !volumeQuery.data) return;
    evidence.inspect(
      {
        series: row.volumeSeries,
        bucketIndex: null,
        bucket: null,
        value: row.volumeCount,
        buckets: volumeQuery.data.buckets,
      },
      volumeQuery.data,
    );
  };

  const listHref = buildShipmentListUrl({
    dateFrom: displayedDateFrom,
    dateTo: displayedDateTo,
    carrierKey: highlightedCarrier,
  });
  const pivotHref = buildShipmentListUrl({
    dateFrom: displayedDateFrom,
    dateTo: displayedDateTo,
    carrierKey: highlightedCarrier,
    pivot: true,
  });

  const { plotted: statusPlotted } = splitRollupSeries(
    statusQuery.data?.series ?? [],
  );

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

          {/* Orchard Report Header: lead with the question, one-line takeaway, coverage & timing view switcher */}
          <Panel tone="default" flush className="p-4">
            <Stack gap="sm">
              <Row
                align="start"
                justify="between"
                gap="sm"
                className="flex-wrap"
              >
                <Stack gap="xs" className="min-w-0 flex-1">
                  <h2 className="text-base font-semibold tracking-tight text-foreground-strong">
                    How long did orders take to arrive?
                  </h2>
                  <p className="text-sm text-foreground">{takeaway}</p>
                  <Row
                    gap="sm"
                    align="center"
                    className="flex-wrap text-xs text-muted-foreground"
                  >
                    <span>
                      {formatHumanDateRange(displayedDateFrom, displayedDateTo)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{timingSpec.dateBasisLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {formatCount(rankedCarriers.totalShipments)} total
                      shipments in activity window
                    </span>
                  </Row>
                </Stack>

                <Row gap="xs" align="center" className="flex-wrap">
                  <Picker
                    mode="segmented"
                    compact
                    label="Timing measure"
                    value={timingView}
                    onValueChange={(value) => {
                      setTimingView(value as ShipmentTimingViewId);
                      setExclusionFilter(null);
                    }}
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
                    onClick={() => setShowMethodology((prev) => !prev)}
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
                          {formatCount(timingSummary.overall.sampleCount)} /{" "}
                          {formatCount(timingSummary.overall.cohortCount)}
                          {timingSummary.overall.coverageShare !== null
                            ? ` (${formatPercent(
                                timingSummary.overall.coverageShare,
                                { maximumFractionDigits: 1 },
                              )})`
                            : ""}
                        </div>
                      </div>
                    </div>
                    <p className="text-muted-foreground">
                      {timingSpec.formulaSummary} {timingSpec.caveat}
                    </p>
                    {timingSummary.overall.exclusions.length > 0 ? (
                      <div className="pt-1">
                        <div className="mb-1.5 font-medium text-foreground-strong">
                          Exclusion funnel (
                          {formatCount(
                            timingSummary.overall.cohortCount -
                              timingSummary.overall.sampleCount,
                          )}{" "}
                          excluded)
                        </div>
                        <Row gap="xs" className="flex-wrap">
                          {timingSummary.overall.exclusions.map((item) => {
                            const active = exclusionFilter === item.reason;
                            return (
                              <button
                                key={item.reason}
                                type="button"
                                aria-label={`Filter by excluded: ${formatExclusionReason(item.reason)} (${formatCount(item.count)})`}
                                onClick={() =>
                                  setExclusionFilter((prev) =>
                                    prev === item.reason ? null : item.reason,
                                  )
                                }
                                className="focus-visible:outline-none"
                              >
                                <Badge
                                  variant={active ? "warning" : "outline"}
                                  size="sm"
                                  className="cursor-pointer gap-1"
                                >
                                  <span>
                                    {formatExclusionReason(item.reason)}
                                  </span>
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

          {/* Primary graphic: Delivery-month/week timing trend (p50–p90 envelope) */}
          {timingQuery.error ? (
            <QueryErrorSheet
              label={timingSpec.label.toLowerCase()}
              error={timingQuery.error}
            />
          ) : timingQuery.isLoading && !timingTrendData ? (
            <Skeleton className="h-[300px] w-full rounded-sheet" />
          ) : timingTrendData ? (
            <Stack gap="xs">
              <PlotCanvas
                data={timingTrendData}
                layout="overlay"
                title={timingSpec.label}
                subtitle={`Median (line) and 90th percentile (band edge) in ${timingSpec.unit} · ${timingSpec.dateBasisLabel} · ${formatCount(timingSummary.overall.sampleCount)} of ${formatCount(timingSummary.overall.cohortCount)} packages measured`}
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
                csvFilename={`cubby-shipments-${timingSpec.id}-${dateFrom}-${dateTo}.csv`}
              />
              {timingTrendData.buckets.length > 0 &&
              timingSummary.overall.perBucketSamples.length > 0 ? (
                <div
                  aria-label="Per-period sample coverage"
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px] text-muted-foreground"
                >
                  <span className="font-medium text-foreground-secondary">
                    Samples per period:
                  </span>
                  {timingTrendData.buckets.map((bucket, idx) => {
                    const n = timingSummary.overall.perBucketSamples[idx] ?? 0;
                    const m = timingSummary.overall.perBucketCohort[idx] ?? 0;
                    if (m === 0 && n === 0) return null;
                    return (
                      <span key={bucket.key} className="font-mono tabular-nums">
                        {bucket.label}{" "}
                        <span className="text-foreground-strong">
                          {formatCount(n)}/{formatCount(m)}
                        </span>
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </Stack>
          ) : null}

          {/* Ranked Carrier Breakdown Table: count, share, change, and sample-backed timing */}
          <CarrierBreakdownTable
            rows={rankedCarriers.rows}
            timingSpec={timingSpec}
            timingScale={timingScale}
            highlightedCarrier={highlightedCarrier}
            carrierLogosByKey={carrierLogosByKey}
            onSelectCarrier={handleSelectCarrier}
            onInspectCarrier={handleInspectCarrier}
          />

          {/* Volume, Share, and Trends in one footprint (no duplicate donut) */}
          {volumeQuery.error ? (
            <QueryErrorSheet
              label="shipment volume"
              error={volumeQuery.error}
            />
          ) : volumeQuery.isLoading && !volumeQuery.data ? (
            <Skeleton className="h-[300px] w-full rounded-sheet" />
          ) : volumeQuery.data ? (
            <PlotCanvas
              data={volumeQuery.data}
              layout="breakdown"
              breakdownMode={breakdownMode}
              onBreakdownModeChange={setBreakdownMode}
              title="Shipment volume, share, and trends by carrier"
              subtitle="Activity date · top 7 named carriers · Other and Unknown carrier shown separately · click a bar to inspect"
              height={300}
              onInspect={inspectVolume}
              csvFilename={`cubby-shipments-volume-${dateFrom}-${dateTo}.csv`}
            />
          ) : null}

          {/* Status mix on the Shipment list's activity-date axis */}
          {statusQuery.error ? (
            <QueryErrorSheet
              label="shipment status"
              error={statusQuery.error}
            />
          ) : statusQuery.data && statusPlotted.length > 0 ? (
            <PlotCanvas
              data={statusQuery.data}
              layout="breakdown"
              title="Shipments by status"
              subtitle="Latest status per shipment, by activity date · click a bar for the matching Shipment list"
              height={240}
              onInspect={inspectStatus}
              csvFilename={`cubby-shipments-status-${dateFrom}-${dateTo}.csv`}
            />
          ) : null}

          {/* Paginated, sortable contributing records table below the plots */}
          <ShipmentContributingTable
            timingSpec={timingSpec}
            dateFrom={displayedDateFrom}
            dateTo={displayedDateTo}
            rowsData={rowsData}
            fallbackRecords={fallbackRecords}
            isLoading={shipmentListQuery.isLoading && !rowsData}
            highlightedCarrier={highlightedCarrier}
            highlightedCarrierLabel={highlightedCarrierLabel}
            exclusionFilter={exclusionFilter}
            onClearCarrier={() => setHighlightedCarrier(null)}
            onClearExclusion={() => setExclusionFilter(null)}
            listHref={listHref}
            pivotHref={pivotHref}
          />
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
