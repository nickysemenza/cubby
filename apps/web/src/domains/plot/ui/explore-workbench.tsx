import {
  PLOT_PRESETS,
  plotSeriesRequestSchema,
  type PlotCompareMode,
  type PlotDomain,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotLayoutMode,
  type PlotMetricDescriptor,
  type PlotMetricId,
  type PlotPreset,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useMemo, useState } from "react";
import { z } from "zod";

import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import type { ExploreSearch } from "./explore-search";
import { PlotCanvas } from "./plot-canvas";

const DOMAIN_LABELS: Record<PlotDomain | "all", string> = {
  all: "All",
  finance: "Finance",
  health: "Health",
  coaching: "Coaching",
  shipments: "Shipments",
  kitchen: "Kitchen",
  household: "Household",
  garden: "Garden",
  system: "System",
};

const RANGE_PRESETS = [
  { id: "30d", label: "30D", days: 30 },
  { id: "90d", label: "90D", days: 90 },
  { id: "180d", label: "6M", days: 180 },
  { id: "ytd", label: "YTD", days: 0 },
  { id: "365d", label: "1Y", days: 365 },
] as const;

const LAYOUT_OPTIONS: ReadonlyArray<{ id: PlotLayoutMode; label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "overlay", label: "Overlay" },
  { id: "lanes", label: "Synced lanes" },
  { id: "normalized", label: "Indexed" },
  { id: "breakdown", label: "Breakdown" },
  { id: "donut", label: "Donut" },
  { id: "scatter", label: "Scatter" },
];

const COMPARE_OPTIONS: ReadonlyArray<{ id: PlotCompareMode; label: string }> = [
  { id: "none", label: "No compare" },
  { id: "previous_period", label: "Prior period" },
  { id: "prior_year", label: "Prior year" },
];

const GROUP_BY_LABELS: Record<PlotGroupBy, string> = {
  spendingCategory: "Category",
  vendor: "Vendor",
  project: "Project",
  costType: "Cost type",
  trade: "Trade",
  carrier: "Carrier",
  shipmentStatus: "Status",
  sleepStage: "Sleep stage",
  aiFeature: "Feature",
  aiModel: "Model",
  aiProvider: "Provider",
  aiTransport: "Transport",
};

function parseSeriesParam(raw: string | undefined): PlotSeriesRequest[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const res = z
      .array(plotSeriesRequestSchema)
      .min(1)
      .max(6)
      .safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

export function ExploreWorkbench({
  search,
  onSearchChange,
}: {
  search: ExploreSearch;
  onSearchChange: (next: ExploreSearch) => void;
}) {
  const [domainFilter, setDomainFilter] = useState<PlotDomain | "all">("all");
  const [metricPickerOpen, setMetricPickerOpen] = useState(false);

  const catalogQuery = useQuery(plot.catalog.queryOptions(undefined));
  const metrics = useMemo(
    () => catalogQuery.data?.metrics ?? [],
    [catalogQuery.data?.metrics],
  );
  const presets = catalogQuery.data?.presets ?? PLOT_PRESETS;
  const metricById = useMemo(
    () =>
      new Map<PlotMetricId, PlotMetricDescriptor>(
        metrics.map((m) => [m.id, m]),
      ),
    [metrics],
  );

  const activePreset: PlotPreset | undefined = useMemo(
    () =>
      presets.find((p) => p.id === search.preset) ??
      (!search.series ? presets[0] : undefined),
    [presets, search.preset, search.series],
  );

  const today = householdLocalDate();
  const dateTo = search.to ?? today;
  const dateFrom =
    search.from ?? householdDaysAgo((activePreset?.defaultDays ?? 365) - 1);
  const granularity: PlotGranularity =
    search.granularity ?? activePreset?.granularity ?? "month";
  const compare: PlotCompareMode =
    search.compare ?? activePreset?.compare ?? "none";
  const layout: PlotLayoutMode =
    search.layout ?? activePreset?.layout ?? "auto";

  const series: PlotSeriesRequest[] = useMemo(() => {
    const fromUrl = parseSeriesParam(search.series);
    if (fromUrl) return fromUrl;
    if (activePreset) return [...activePreset.series];
    return [{ metric: "spending_net", groupBy: "spendingCategory", topN: 7 }];
  }, [activePreset, search.series]);

  const queryInput = useMemo(
    () => ({
      dateFrom,
      dateTo,
      granularity,
      compare,
      series,
    }),
    [compare, dateFrom, dateTo, granularity, series],
  );

  const plotQuery = useQuery({
    ...plot.query.queryOptions(queryInput),
    placeholderData: (prev) => prev,
  });

  const applyPreset = (preset: PlotPreset) => {
    onSearchChange({
      preset: preset.id,
      from: householdDaysAgo(preset.defaultDays - 1),
      to: today,
      granularity: preset.granularity,
      compare: preset.compare === "none" ? undefined : preset.compare,
      layout: preset.layout === "auto" ? undefined : preset.layout,
      series: undefined,
    });
  };

  const updateSeries = (nextSeries: PlotSeriesRequest[]) => {
    onSearchChange({
      ...search,
      preset: undefined,
      from: dateFrom,
      to: dateTo,
      granularity,
      compare: compare === "none" ? undefined : compare,
      layout: layout === "auto" ? undefined : layout,
      series: JSON.stringify(nextSeries),
    });
  };

  const addMetric = (metric: PlotMetricDescriptor) => {
    if (series.length >= 6) return;
    const next: PlotSeriesRequest = {
      metric: metric.id,
      groupBy: metric.id === "health_sleep_stages" ? "sleepStage" : undefined,
    };
    updateSeries([...series, next]);
    setMetricPickerOpen(false);
  };

  const removeSeriesAt = (idx: number) => {
    if (series.length <= 1) return;
    updateSeries(series.filter((_, i) => i !== idx));
  };

  const setGroupByAt = (idx: number, groupBy: PlotGroupBy | null) => {
    updateSeries(
      series.map((s, i) =>
        i === idx
          ? {
              ...s,
              groupBy: groupBy ?? undefined,
              topN: groupBy ? (s.topN ?? 7) : undefined,
            }
          : s,
      ),
    );
  };

  const filteredPresets = useMemo(
    () =>
      domainFilter === "all"
        ? presets
        : presets.filter((p) => p.domain === domainFilter),
    [domainFilter, presets],
  );

  const metricsByDomain = useMemo(() => {
    const map = new Map<PlotDomain, PlotMetricDescriptor[]>();
    for (const m of metrics) {
      const list = map.get(m.domain) ?? [];
      list.push(m);
      map.set(m.domain, list);
    }
    return [...map.entries()];
  }, [metrics]);

  return (
    <Stack gap="md">
      {/* Preset gallery strip */}
      <SunroomSheet className="p-4">
        <Stack gap="sm">
          <Row justify="between" align="center" className="flex-wrap gap-2">
            <Row gap="xs" className="flex-wrap">
              {(Object.keys(DOMAIN_LABELS) as Array<PlotDomain | "all">).map(
                (domain) => (
                  <button
                    key={domain}
                    type="button"
                    onClick={() => setDomainFilter(domain)}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                      domainFilter === domain
                        ? "bg-foreground text-background"
                        : "bg-well text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {DOMAIN_LABELS[domain]}
                  </button>
                ),
              )}
            </Row>
            <span className="text-xs text-muted-foreground">
              {filteredPresets.length} presets · URL-shareable
            </span>
          </Row>

          <div className="flex gap-2 overflow-x-auto pb-1">
            {filteredPresets.map((preset) => {
              const isSelected =
                activePreset?.id === preset.id && !search.series;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className={cn(
                    "rounded-card shrink-0 border px-3 py-2 text-left transition-colors",
                    isSelected
                      ? "border-foreground/30 bg-well text-foreground-strong"
                      : "border-hairline bg-card text-foreground hover:bg-well/60",
                  )}
                >
                  <div className="text-xs font-semibold">{preset.title}</div>
                  <div className="mt-0.5 max-w-[220px] truncate text-[11px] text-muted-foreground">
                    {preset.subtitle}
                  </div>
                </button>
              );
            })}
          </div>
        </Stack>
      </SunroomSheet>

      {/* Query builder toolbar */}
      <SunroomSheet className="p-4">
        <Stack gap="sm">
          {/* Active series pills */}
          <Row gap="xs" align="center" className="flex-wrap">
            <span className="text-xs font-medium text-muted-foreground">
              Metrics:
            </span>
            {series.map((s, idx) => {
              const desc = metricById.get(s.metric);
              const supportedGroups = desc?.supportedGroupBys ?? [];
              const chipKey =
                s.seriesKey ?? `${s.metric}:${s.groupBy ?? "total"}`;
              const groupOptions = [
                { value: "__total__", label: "Total" },
                ...supportedGroups.map((g) => ({
                  value: g,
                  label: `by ${GROUP_BY_LABELS[g]}`,
                })),
              ];
              return (
                <div
                  key={chipKey}
                  className="inline-flex items-center gap-1.5 rounded-well border border-hairline bg-well px-2.5 py-1 text-xs"
                >
                  <span className="font-medium text-foreground-strong">
                    {desc?.shortLabel ?? s.metric}
                  </span>
                  {supportedGroups.length > 0 ? (
                    <div className="w-[128px]">
                      <Picker
                        mode="choose"
                        options={groupOptions}
                        value={s.groupBy ?? "__total__"}
                        onValueChange={(val) =>
                          setGroupByAt(
                            idx,
                            !val || val === "__total__"
                              ? null
                              : (val as PlotGroupBy),
                          )
                        }
                        label={`Group ${desc?.shortLabel ?? s.metric}`}
                      />
                    </div>
                  ) : null}
                  {series.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => removeSeriesAt(idx)}
                      aria-label={`Remove ${desc?.shortLabel ?? s.metric}`}
                      className="ml-0.5 text-muted-foreground hover:text-destructive"
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              );
            })}
            {series.length < 6 ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setMetricPickerOpen((v) => !v)}
              >
                + Add metric
              </Button>
            ) : null}
          </Row>

          {/* Expandable domain-grouped metric picker */}
          {metricPickerOpen ? (
            <div className="rounded-card border border-hairline bg-background p-3">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {metricsByDomain.map(([domain, list]) => (
                  <div key={domain}>
                    <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                      {DOMAIN_LABELS[domain]}
                    </div>
                    <div className="flex flex-col gap-1">
                      {list.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => addMetric(m)}
                          className="rounded-well px-2 py-1 text-left text-xs text-foreground transition-colors hover:bg-well"
                        >
                          <div className="font-medium">{m.label}</div>
                          <div className="truncate text-[11px] text-muted-foreground">
                            {m.unit}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* Window, granularity, compare, layout controls */}
          <Row
            justify="between"
            align="center"
            className="flex-wrap gap-3 pt-1"
          >
            <Row gap="xs" align="center" className="flex-wrap">
              <div className="inline-flex rounded-well border border-hairline bg-well p-0.5 text-xs">
                {RANGE_PRESETS.map((r) => {
                  const targetFrom =
                    r.id === "ytd"
                      ? `${today.slice(0, 4)}-01-01`
                      : householdDaysAgo(r.days - 1);
                  const active = dateFrom === targetFrom && dateTo === today;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() =>
                        onSearchChange({
                          ...search,
                          from: targetFrom,
                          to: today,
                        })
                      }
                      className={cn(
                        "rounded-[5px] px-2 py-0.5 font-medium transition-colors",
                        active
                          ? "bg-card text-foreground-strong shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {r.label}
                    </button>
                  );
                })}
              </div>

              <div className="w-[144px]">
                <DatePickerInput
                  value={dateFrom}
                  onChange={(val) =>
                    val && onSearchChange({ ...search, from: val })
                  }
                  placeholder="From"
                />
              </div>
              <span className="text-xs text-muted-foreground">→</span>
              <div className="w-[144px]">
                <DatePickerInput
                  value={dateTo}
                  onChange={(val) =>
                    val && onSearchChange({ ...search, to: val })
                  }
                  placeholder="To"
                />
              </div>
            </Row>

            <Row gap="xs" align="center" className="flex-wrap">
              <fieldset
                aria-label="Granularity"
                className="inline-flex rounded-well border border-hairline bg-well p-0.5 text-xs"
              >
                {(["day", "week", "month"] as const).map((g) => (
                  <button
                    key={g}
                    type="button"
                    onClick={() =>
                      onSearchChange({ ...search, granularity: g })
                    }
                    className={cn(
                      "rounded-[5px] px-2 py-0.5 font-medium capitalize transition-colors",
                      granularity === g
                        ? "bg-card text-foreground-strong shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {g}
                  </button>
                ))}
              </fieldset>

              <div className="w-[132px]">
                <Picker
                  mode="choose"
                  options={COMPARE_OPTIONS.map((c) => ({
                    value: c.id,
                    label: c.label,
                  }))}
                  value={compare}
                  onValueChange={(val) =>
                    onSearchChange({
                      ...search,
                      compare:
                        !val || val === "none"
                          ? undefined
                          : (val as PlotCompareMode),
                    })
                  }
                  label="Comparison period"
                />
              </div>

              <div className="w-[132px]">
                <Picker
                  mode="choose"
                  options={LAYOUT_OPTIONS.map((opt) => ({
                    value: opt.id,
                    label: opt.label,
                  }))}
                  value={layout}
                  onValueChange={(val) =>
                    onSearchChange({
                      ...search,
                      layout:
                        !val || val === "auto"
                          ? undefined
                          : (val as PlotLayoutMode),
                    })
                  }
                  label="Chart layout"
                />
              </div>
            </Row>
          </Row>
        </Stack>
      </SunroomSheet>

      {/* Main plot canvas */}
      {plotQuery.isLoading && !plotQuery.data ? (
        <Skeleton className="rounded-card h-[400px] w-full" />
      ) : plotQuery.error ? (
        <SunroomSheet className="p-6 text-sm text-destructive">
          Failed to run plot query: {plotQuery.error.message}
        </SunroomSheet>
      ) : plotQuery.data ? (
        <Stack gap="sm">
          {plotQuery.data.warnings.length > 0 ? (
            <Row gap="xs" className="flex-wrap">
              {plotQuery.data.warnings.map((w) => (
                <Badge key={w} variant="secondary">
                  {w}
                </Badge>
              ))}
            </Row>
          ) : null}
          <PlotCanvas
            data={plotQuery.data}
            layout={layout}
            title={
              !search.series && activePreset
                ? activePreset.title
                : series
                    .map(
                      (s) => metricById.get(s.metric)?.shortLabel ?? s.metric,
                    )
                    .join(" · ")
            }
            subtitle={`${dateFrom} to ${dateTo} · ${granularity} buckets${
              plotQuery.data.compareRange
                ? ` · vs ${plotQuery.data.compareRange.dateFrom}–${plotQuery.data.compareRange.dateTo}`
                : ""
            }`}
            height={380}
            showNetLine={series.some(
              (s) => s.metric === "spending_net" && s.groupBy,
            )}
            csvFilename={`cubby-explore-${dateFrom}-${dateTo}.csv`}
          />
        </Stack>
      ) : null}
    </Stack>
  );
}
