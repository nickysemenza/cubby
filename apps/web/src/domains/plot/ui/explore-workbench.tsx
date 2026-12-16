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
import { CHART_PALETTE_VARS } from "~/lib/chart-theme";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Picker } from "~/ui/forms/picker";
import { AddIcon } from "~/ui/icons/add.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Input } from "~/ui/primitives/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import type { ExploreSearch } from "./explore-search";
import { PlotCanvas } from "./plot-canvas";
import {
  ALL_TIME_LOOKBACK_DAYS,
  ALL_TIME_SEARCH_VALUE,
  formatHumanDateRange,
  plotUnitLabel,
} from "./plot-format";
import { PLOT_DOMAIN_ICONS, PLOT_METRIC_ICONS } from "./plot-icons";
import type { PlotTrendlineMode } from "./plot-trendline";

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
  { id: "all", label: "All", days: 0 },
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
  const [metricSearch, setMetricSearch] = useState("");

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
  const isAllTime = search.from === ALL_TIME_SEARCH_VALUE;
  const dateTo = search.to ?? today;
  const dateFrom = isAllTime
    ? householdDaysAgo(ALL_TIME_LOOKBACK_DAYS)
    : (search.from ?? householdDaysAgo((activePreset?.defaultDays ?? 365) - 1));
  const granularity: PlotGranularity =
    search.granularity ?? activePreset?.granularity ?? "month";
  const compare: PlotCompareMode = isAllTime
    ? "none"
    : (search.compare ?? activePreset?.compare ?? "none");
  const layout: PlotLayoutMode =
    search.layout ?? activePreset?.layout ?? "auto";
  const trendline: PlotTrendlineMode =
    search.trendline ?? (layout === "lanes" ? "rolling" : "none");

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
      trimLeadingEmpty: isAllTime || undefined,
      series,
    }),
    [compare, dateFrom, dateTo, granularity, isAllTime, series],
  );

  const plotQuery = useQuery({
    ...plot.query.queryOptions(queryInput),
    placeholderData: (prev) => prev,
  });

  const displayedDateFrom =
    (isAllTime ? plotQuery.data?.dateFrom : undefined) ?? dateFrom;
  const displayedDateTo = plotQuery.data?.dateTo ?? dateTo;

  const applyPreset = (preset: PlotPreset) => {
    onSearchChange({
      preset: preset.id,
      from: householdDaysAgo(preset.defaultDays - 1),
      to: today,
      granularity: preset.granularity,
      compare: preset.compare,
      layout: preset.layout,
      trendline: undefined,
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
      compare,
      layout,
      series: JSON.stringify(nextSeries),
    });
  };

  const activeMetricIds = useMemo(
    () => new Set<PlotMetricId>(series.map((s) => s.metric)),
    [series],
  );

  const colorTokenByMetric = useMemo(() => {
    const map = new Map<PlotMetricId, string>();
    for (const s of plotQuery.data?.series ?? []) {
      if (!map.has(s.metric) && s.colorToken) {
        map.set(s.metric, s.colorToken);
      }
    }
    return map;
  }, [plotQuery.data?.series]);

  const toggleMetric = (metric: PlotMetricDescriptor) => {
    const existingIdx = series.findIndex((s) => s.metric === metric.id);
    if (existingIdx >= 0) {
      if (series.length <= 1) return;
      updateSeries(series.filter((_, i) => i !== existingIdx));
      return;
    }
    if (series.length >= 6) return;
    const next: PlotSeriesRequest = {
      metric: metric.id,
      groupBy: metric.id === "health_sleep_stages" ? "sleepStage" : undefined,
    };
    updateSeries([...series, next]);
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
    const q = metricSearch.trim().toLowerCase();
    const map = new Map<PlotDomain, PlotMetricDescriptor[]>();
    for (const m of metrics) {
      if (q) {
        const haystack =
          `${m.label} ${m.shortLabel} ${DOMAIN_LABELS[m.domain]} ${plotUnitLabel(m.unit)}`.toLowerCase();
        if (!haystack.includes(q)) continue;
      }
      const list = map.get(m.domain) ?? [];
      list.push(m);
      map.set(m.domain, list);
    }
    return [...map.entries()];
  }, [metricSearch, metrics]);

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
              const DomainIcon = PLOT_DOMAIN_ICONS[preset.domain];
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className={cn(
                    "shrink-0 rounded-sheet border px-3 py-2 text-left transition-colors",
                    isSelected
                      ? "border-foreground/30 bg-well text-foreground-strong"
                      : "border-hairline bg-card text-foreground hover:bg-well/60",
                  )}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <DomainIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <span>{preset.title}</span>
                  </div>
                  <div className="mt-0.5 max-w-[220px] truncate text-2xs text-muted-foreground">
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
          {/* Active series chips + floating metric picker popover */}
          <Row gap="xs" align="center" className="flex-wrap">
            {series.map((s, idx) => {
              const desc = metricById.get(s.metric);
              const MetricIcon = PLOT_METRIC_ICONS[s.metric];
              const supportedGroups = desc?.supportedGroupBys ?? [];
              const chipKey = `${s.seriesKey ?? `${s.metric}:${s.groupBy ?? "total"}`}:${idx}`;
              const swatchColor =
                colorTokenByMetric.get(s.metric) ??
                CHART_PALETTE_VARS[idx % CHART_PALETTE_VARS.length];
              const groupLabel = s.groupBy
                ? `by ${GROUP_BY_LABELS[s.groupBy]}`
                : "Total";
              return (
                <div
                  key={chipKey}
                  className="inline-flex h-7 items-center gap-1.5 rounded-control border border-hairline bg-well ps-2 pe-1.5 text-xs"
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: swatchColor }}
                    aria-hidden
                  />
                  <MetricIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <span className="font-medium text-foreground-strong">
                    {desc?.shortLabel ?? s.metric}
                  </span>
                  {supportedGroups.length > 0 ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        aria-label={`Group ${desc?.shortLabel ?? s.metric}`}
                        className="inline-flex h-5 items-center gap-0.5 rounded-chip border border-hairline bg-sheet px-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:border-hairline-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        <span>{groupLabel}</span>
                        <ChevronDownIcon className="size-2.5" aria-hidden />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        <DropdownMenuItem
                          onClick={() => setGroupByAt(idx, null)}
                          className="justify-between"
                        >
                          <span>Total</span>
                          {!s.groupBy ? (
                            <CheckIcon
                              className="size-3.5 text-link"
                              weight="bold"
                              aria-hidden
                            />
                          ) : null}
                        </DropdownMenuItem>
                        {supportedGroups.map((g) => (
                          <DropdownMenuItem
                            key={g}
                            onClick={() => setGroupByAt(idx, g)}
                            className="justify-between"
                          >
                            <span>by {GROUP_BY_LABELS[g]}</span>
                            {s.groupBy === g ? (
                              <CheckIcon
                                className="size-3.5 text-link"
                                weight="bold"
                                aria-hidden
                              />
                            ) : null}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                  {series.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => removeSeriesAt(idx)}
                      aria-label={`Remove ${desc?.shortLabel ?? s.metric}`}
                      className="inline-flex size-4.5 items-center justify-center rounded-chip text-muted-foreground transition-colors hover:bg-sheet hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <CloseIcon className="size-3" aria-hidden />
                    </button>
                  ) : null}
                </div>
              );
            })}

            <Popover
              open={metricPickerOpen}
              onOpenChange={(next) => {
                setMetricPickerOpen(next);
                if (!next) setMetricSearch("");
              }}
            >
              <PopoverTrigger
                render={
                  <Button
                    size="sm"
                    variant={metricPickerOpen ? "outline" : "secondary"}
                    className={cn(
                      "gap-1",
                      metricPickerOpen &&
                        "border-link bg-link-surface text-link",
                    )}
                  />
                }
              >
                <AddIcon className="size-3.5" aria-hidden />
                <span>Add metric</span>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                sideOffset={6}
                className="w-[min(calc(100vw-2rem),56rem)] gap-0 overflow-hidden p-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-canvas px-3 py-2">
                  <div className="relative min-w-0 flex-1 sm:max-w-80">
                    <SearchIcon
                      className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                      aria-hidden
                    />
                    <Input
                      value={metricSearch}
                      onChange={(e) => setMetricSearch(e.target.value)}
                      placeholder="Filter metrics (protein, sleep, spend…)"
                      aria-label="Filter metrics"
                      className="h-7 ps-8 text-xs"
                    />
                  </div>
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {series.length} of 6 selected
                  </span>
                </div>

                <div className="max-h-[min(60vh,28rem)] overflow-y-auto p-3">
                  {metricsByDomain.length === 0 ? (
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      No metrics match “{metricSearch.trim()}”.
                    </div>
                  ) : (
                    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                      {metricsByDomain.map(([domain, list]) => {
                        const DomainIcon = PLOT_DOMAIN_ICONS[domain];
                        return (
                          <div key={domain}>
                            <div className="mb-1.5 flex items-center gap-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                              <DomainIcon
                                className="size-3.5 shrink-0"
                                aria-hidden
                              />
                              <span>{DOMAIN_LABELS[domain]}</span>
                            </div>
                            <div className="flex flex-col gap-0.5">
                              {list.map((m) => {
                                const MetricIcon = PLOT_METRIC_ICONS[m.id];
                                const isSelected = activeMetricIds.has(m.id);
                                const isDisabled =
                                  (!isSelected && series.length >= 6) ||
                                  (isSelected && series.length <= 1);
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    aria-pressed={isSelected}
                                    disabled={isDisabled}
                                    onClick={() => toggleMetric(m)}
                                    className={cn(
                                      "flex w-full items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45",
                                      isSelected
                                        ? "bg-link-surface text-foreground-strong"
                                        : "text-foreground hover:bg-well",
                                    )}
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      <MetricIcon
                                        className={cn(
                                          "size-4 shrink-0",
                                          isSelected
                                            ? "text-link"
                                            : "text-muted-foreground",
                                        )}
                                        weight={isSelected ? "fill" : "regular"}
                                        aria-hidden
                                      />
                                      <span className="truncate font-medium">
                                        {m.label}
                                      </span>
                                    </span>
                                    <span className="inline-flex shrink-0 items-center gap-1.5">
                                      <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                                        {plotUnitLabel(m.unit)}
                                      </span>
                                      {isSelected ? (
                                        <CheckIcon
                                          className="size-3.5 text-link"
                                          weight="bold"
                                          aria-hidden
                                        />
                                      ) : null}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between border-t border-border bg-canvas px-3 py-1.5 text-2xs text-muted-foreground">
                  <span>Click any metric to toggle · stays open</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-2xs"
                    onClick={() => setMetricPickerOpen(false)}
                  >
                    Done
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </Row>

          {/* Window, granularity, compare, layout controls */}
          <Row
            justify="between"
            align="center"
            className="flex-wrap gap-3 pt-1"
          >
            <Row gap="xs" align="center" className="flex-wrap">
              <Picker
                mode="segmented"
                compact
                label="Explore date range"
                value={
                  isAllTime && dateTo === today
                    ? "all"
                    : dateTo === today
                      ? (RANGE_PRESETS.find((r) => {
                          if (r.id === "all") return false;
                          const targetFrom =
                            r.id === "ytd"
                              ? `${today.slice(0, 4)}-01-01`
                              : householdDaysAgo(r.days - 1);
                          return dateFrom === targetFrom;
                        })?.id ?? "")
                      : ""
                }
                onValueChange={(id) => {
                  const preset = RANGE_PRESETS.find((r) => r.id === id);
                  if (!preset) return;
                  if (preset.id === "all") {
                    onSearchChange({
                      ...search,
                      from: ALL_TIME_SEARCH_VALUE,
                      to: undefined,
                      compare: "none",
                    });
                    return;
                  }
                  const targetFrom =
                    preset.id === "ytd"
                      ? `${today.slice(0, 4)}-01-01`
                      : householdDaysAgo(preset.days - 1);
                  onSearchChange({
                    ...search,
                    from: targetFrom,
                    to: today,
                  });
                }}
                options={RANGE_PRESETS.map((r) => ({
                  value: r.id,
                  label: r.label,
                }))}
              />

              <Row gap="xs" align="center" className="flex-wrap">
                <div className="w-[176px] sm:w-[152px]">
                  <DatePickerInput
                    value={displayedDateFrom}
                    onChange={(val) =>
                      val && onSearchChange({ ...search, from: val })
                    }
                    placeholder="From"
                  />
                </div>
                <span className="text-xs text-muted-foreground">→</span>
                <div className="w-[176px] sm:w-[152px]">
                  <DatePickerInput
                    value={dateTo}
                    onChange={(val) =>
                      val && onSearchChange({ ...search, to: val })
                    }
                    placeholder="To"
                  />
                </div>
              </Row>
            </Row>

            <Row gap="xs" align="center" className="flex-wrap">
              <Picker
                mode="segmented"
                compact
                label="Granularity"
                value={granularity}
                onValueChange={(val) =>
                  val &&
                  onSearchChange({
                    ...search,
                    granularity: val as PlotGranularity,
                  })
                }
                options={[
                  { value: "day", label: "Day" },
                  { value: "week", label: "Week" },
                  { value: "month", label: "Month" },
                ]}
              />

              <div className="w-[164px] sm:w-[144px]">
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
                      compare: (val || "none") as PlotCompareMode,
                    })
                  }
                  label="Comparison period"
                />
              </div>

              <div className="w-[164px] sm:w-[144px]">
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
                      layout: (val || "auto") as PlotLayoutMode,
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
        <Skeleton className="h-[400px] w-full rounded-sheet" />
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
            trendline={trendline}
            onTrendlineChange={(next) =>
              onSearchChange({
                ...search,
                trendline: next,
              })
            }
            title={
              !search.series && activePreset
                ? activePreset.title
                : series
                    .map(
                      (s) => metricById.get(s.metric)?.shortLabel ?? s.metric,
                    )
                    .join(" · ")
            }
            subtitle={`${formatHumanDateRange(displayedDateFrom, displayedDateTo)} · ${granularity} buckets${
              plotQuery.data.compareRange
                ? ` · vs ${formatHumanDateRange(plotQuery.data.compareRange.dateFrom, plotQuery.data.compareRange.dateTo)}`
                : ""
            }`}
            height={380}
            showNetLine={series.some(
              (s) => s.metric === "spending_net" && s.groupBy,
            )}
            csvFilename={`cubby-explore-${displayedDateFrom}-${displayedDateTo}.csv`}
          />
        </Stack>
      ) : null}
    </Stack>
  );
}
