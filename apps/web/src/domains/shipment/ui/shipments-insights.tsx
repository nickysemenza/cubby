import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { PlotCanvas } from "~/domains/plot/ui/plot-canvas";
import {
  buildExploreSearch,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

const WINDOWS = [
  { id: "90d", label: "90D", days: 90, granularity: "week" as const },
  { id: "180d", label: "6M", days: 180, granularity: "month" as const },
  { id: "365d", label: "1Y", days: 365, granularity: "month" as const },
  { id: "730d", label: "2Y", days: 730, granularity: "month" as const },
] as const;

export function ShipmentsInsights() {
  const [windowId, setWindowId] =
    useState<(typeof WINDOWS)[number]["id"]>("365d");
  const activeWindow = WINDOWS.find((w) => w.id === windowId) ?? WINDOWS[2];
  const dateTo = householdLocalDate();
  const dateFrom = householdDaysAgo(activeWindow.days - 1);

  const volumeQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: activeWindow.granularity,
      compare: "none",
      series: [{ metric: "shipments_count", groupBy: "carrier", topN: 7 }],
    }),
  );

  const transitQuery = useQuery(
    plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity: "month",
      compare: "none",
      series: [
        { metric: "shipments_transit_p50_hours", groupBy: "carrier", topN: 6 },
      ],
    }),
  );

  const totalShipments = useMemo(
    () =>
      (volumeQuery.data?.series ?? []).reduce(
        (sum, s) => sum + (s.total ?? 0),
        0,
      ),
    [volumeQuery.data],
  );
  const topCarrier = volumeQuery.data?.series[0] ?? null;

  return (
    <Stack gap="md">
      <Row justify="between" align="center" className="flex-wrap gap-2">
        <div className="inline-flex rounded-well border border-hairline bg-well p-0.5 text-xs">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              onClick={() => setWindowId(w.id)}
              className={cn(
                "rounded-[5px] px-2.5 py-1 font-medium transition-colors",
                windowId === w.id
                  ? "bg-card text-foreground-strong shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {w.label}
            </button>
          ))}
        </div>

        <Link
          to="/explore"
          search={buildExploreSearch({
            preset: "shipments-carrier-volume",
            from: dateFrom,
            to: dateTo,
            granularity: activeWindow.granularity,
          })}
          className={buttonVariants({ size: "sm", variant: "secondary" })}
        >
          Open in Explore →
        </Link>
      </Row>

      {/* Summary strip */}
      <div className="grid gap-3 sm:grid-cols-3">
        <SunroomSheet className="p-4">
          <div className="text-xs text-muted-foreground">
            Shipments in window
          </div>
          <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
            {volumeQuery.data ? formatPlotValue(totalShipments, "count") : "—"}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {dateFrom} to {dateTo}
          </div>
        </SunroomSheet>
        <SunroomSheet className="p-4">
          <div className="text-xs text-muted-foreground">Top carrier</div>
          <div className="mt-1 truncate text-xl font-semibold text-foreground-strong">
            {topCarrier?.label ?? "—"}
          </div>
          <div className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
            {topCarrier
              ? `${formatPlotValue(topCarrier.total, "count")} shipments`
              : ""}
          </div>
        </SunroomSheet>
        <SunroomSheet className="p-4">
          <div className="text-xs text-muted-foreground">
            Verified transit observations
          </div>
          <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
            {transitQuery.data
              ? formatPlotValue(
                  transitQuery.data.series.reduce(
                    (sum, s) => sum + (s.count ?? 0),
                    0,
                  ),
                  "count",
                )
              : "—"}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            Carrier possession → delivery timestamps
          </div>
        </SunroomSheet>
      </div>

      {/* Volume stacked by carrier */}
      {volumeQuery.error ? (
        <SunroomSheet className="border-destructive/40 p-4 text-sm text-destructive">
          Could not load shipment volume:{" "}
          {volumeQuery.error instanceof Error
            ? volumeQuery.error.message
            : "Unknown error"}
        </SunroomSheet>
      ) : volumeQuery.isLoading && !volumeQuery.data ? (
        <Skeleton className="rounded-card h-[340px] w-full" />
      ) : volumeQuery.data ? (
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <PlotCanvas
              data={volumeQuery.data}
              layout="breakdown"
              title="Shipments over time by carrier"
              subtitle="Volume grouped by carrier with top-7 ranking"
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
              height={320}
              csvFilename={`cubby-shipments-share-${dateFrom}-${dateTo}.csv`}
            />
          </div>
        </div>
      ) : null}

      {/* Evidence-backed transit times (p50) */}
      {transitQuery.error ? (
        <SunroomSheet className="border-destructive/40 p-4 text-sm text-destructive">
          Could not load carrier transit times:{" "}
          {transitQuery.error instanceof Error
            ? transitQuery.error.message
            : "Unknown error"}
        </SunroomSheet>
      ) : transitQuery.isLoading && !transitQuery.data ? (
        <Skeleton className="rounded-card h-[280px] w-full" />
      ) : transitQuery.data ? (
        <PlotCanvas
          data={transitQuery.data}
          layout="overlay"
          title="Median carrier transit time (p50 hours)"
          subtitle="Evidence-backed carrier possession to verified delivery only (estimates excluded)"
          height={280}
          csvFilename={`cubby-shipments-transit-p50-${dateFrom}-${dateTo}.csv`}
        />
      ) : null}
    </Stack>
  );
}
