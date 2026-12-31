import type { PlotSeriesRequest } from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";

import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
} from "~/domains/plot/ui/analytics-chrome";
import { QueryError } from "~/ui/primitives/error-display";
import { PlotCanvas } from "~/domains/plot/ui/plot-canvas";
import {
  buildExploreSearch,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import {
  formatSeriesSampleCount,
  splitRollupSeries,
} from "~/domains/plot/ui/plot-layout";
import { seriesDisplayLabel } from "~/domains/plot/ui/plot-legend";
import {
  type AnalyticsWindowValue,
  useAnalyticsWindow,
} from "~/domains/plot/ui/use-analytics-window";
import { EmbeddedEntityList } from "~/entity/entity-list/generic-entity-list";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { ChartCard, ChartRows } from "~/ui/data-ink/chart-card";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

const POINTS_BY_PROGRAM: PlotSeriesRequest[] = [
  { metric: "purchase.points", groupBy: "accountId", topN: 20 },
];

const formatPoints = (value: number) => formatPlotValue(value, "points");

/** Points and miles used: by program, over time, and the purchases behind them. */
export function PointsSpendingView({
  value,
  onChange,
}: {
  value: AnalyticsWindowValue;
  onChange: (next: AnalyticsWindowValue) => void;
}) {
  const analyticsWindow = useAnalyticsWindow({
    value,
    onChange,
    defaultRange: "all",
    granularityFor: () => "month",
  });
  const { dateFrom, dateTo, granularity, isAllTime, storedFrom } =
    analyticsWindow;
  const points = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      trimLeadingEmpty: isAllTime || undefined,
      series: POINTS_BY_PROGRAM,
    }),
    placeholderData: (previous) => previous,
  });

  return (
    <Stack gap="md">
      <AnalyticsToolbar
        exploreSearch={buildExploreSearch({
          from: storedFrom,
          to: isAllTime ? undefined : dateTo,
          granularity,
          layout: "breakdown",
          series: POINTS_BY_PROGRAM,
        })}
      >
        <AnalyticsRangeControls
          analyticsWindow={analyticsWindow}
          label="Points date range"
          ranges={["ytd", "1y", "all"]}
        />
      </AnalyticsToolbar>
      {points.error ? (
        <QueryError query={points} title="points used" />
      ) : points.data ? (
        <PointsCharts data={points.data} />
      ) : (
        <Skeleton className="h-[360px] w-full rounded-sheet" />
      )}
      <Section title="Purchases" headingAs="h2">
        <EmbeddedEntityList
          entity="purchase"
          pageSize={25}
          sort={[{ id: "date", desc: true }]}
          filters={{
            pointsAccountIdPresenceFilter: "has",
            // The graph leaves cancelled orders out: their points come back.
            lifecycleDisposition: ["active", "refunded"],
            dateFrom,
            dateTo,
          }}
          columns={[
            "displayName",
            "date",
            "pointsAccountId",
            "pointsUsed",
            "statedTotal",
          ]}
          initialColumnVisibility={{
            pointsAccountId: true,
            pointsUsed: true,
            dataQuality: false,
            "related:purchase.expenses": false,
            "related:purchase.transactions": false,
          }}
        />
      </Section>
    </Stack>
  );
}

function PointsCharts({
  data,
}: {
  data: Parameters<typeof PlotCanvas>[0]["data"];
}) {
  const tokens = useChartTokens();
  const { plotted, rollups } = splitRollupSeries(data.series);
  return (
    <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
      <ChartCard
        eyebrow="Points and miles used"
        hero={formatPoints(rollups[0]?.total ?? 0)}
        rows={[]}
        rowsLabel="Points used by program"
        total={null}
        hideRowsToggle
      >
        <ChartRows
          label="Points used by program"
          formatValue={formatPoints}
          rows={plotted.map((series) => ({
            key: series.id,
            label: seriesDisplayLabel(series),
            value: series.total,
            color: resolvePlotSeriesStyle(series, tokens).color,
            detail:
              series.count === null
                ? undefined
                : formatSeriesSampleCount(series, series.count),
          }))}
        />
      </ChartCard>
      <PlotCanvas
        data={data}
        layout="breakdown"
        title="Over time"
        height={220}
        emptyMessage="No points used in this period"
        csvFilename="points-used"
      />
    </div>
  );
}
