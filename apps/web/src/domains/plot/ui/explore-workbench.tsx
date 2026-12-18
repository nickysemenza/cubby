import {
  PLOT_PRESETS,
  plotSeriesRequestSchema,
  type PlotBucket,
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
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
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

import { AnalyticsRangeControls, QueryErrorSheet } from "./analytics-chrome";
import type { ExploreSearch } from "./explore-search";
import { PlotCanvas } from "./plot-canvas";
import {
  PlotEvidenceInspector,
  usePlotEvidence,
} from "./plot-evidence-inspector";
import {
  ALL_TIME_SEARCH_VALUE,
  formatHumanDateRange,
  plotUnitLabel,
} from "./plot-format";
import { PLOT_DOMAIN_ICONS, PLOT_METRIC_ICONS } from "./plot-icons";
import { shareLayoutUnavailableReason } from "./plot-layout";
import type { PlotTrendlineMode } from "./plot-trendline";
import { useAnalyticsWindow } from "./use-analytics-window";

const MAX_SERIES = 6;

const DOMAIN_LABELS: Record<PlotDomain, string> = {
  finance: "Finance",
  health: "Health",
  coaching: "Coaching",
  shipments: "Shipments",
  kitchen: "Kitchen",
  household: "Household",
  garden: "Garden",
  system: "System",
};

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
  purpose: "Purpose",
  trigger: "Trigger",
  status: "Status",
  routine: "Routine",
  ledgerPartyId: "Member",
  vendorId: "Vendor",
  classification: "Classification",
  importOutcome: "Import outcome",
  plantId: "Plant",
  locationId: "Location",
  outcome: "Outcome",
  accountId: "Account",
  kind: "Kind",
  proofTier: "Proof",
};

const DEFAULT_SERIES: PlotSeriesRequest[] = [
  { metric: "expense.spending_net", groupBy: "spendingCategory", topN: 7 },
];

function parseSeriesParam(raw: string | undefined): PlotSeriesRequest[] | null {
  if (!raw) return null;
  try {
    const res = z
      .array(plotSeriesRequestSchema)
      .min(1)
      .max(MAX_SERIES)
      .safeParse(JSON.parse(raw));
    return res.success ? res.data : null;
  } catch {
    // SILENT: a hand-edited or stale `?series=` falls back to the preset.
    return null;
  }
}

/** A metric whose only meaningful reading is per part (sleep stages). */
function defaultGroupBy(metric: PlotMetricDescriptor): PlotGroupBy | undefined {
  return metric.supportedGroupBys.includes("sleepStage")
    ? "sleepStage"
    : undefined;
}

export function ExploreWorkbench({
  search,
  onSearchChange,
}: {
  search: ExploreSearch;
  onSearchChange: (next: ExploreSearch) => void;
}) {
  const tokens = useChartTokens();
  const evidence = usePlotEvidence();

  const catalogQuery = useQuery(plot.catalog.queryOptions(undefined));
  const metrics = useMemo(
    () => catalogQuery.data?.metrics ?? [],
    [catalogQuery.data?.metrics],
  );
  const presets: readonly PlotPreset[] =
    catalogQuery.data?.presets ?? PLOT_PRESETS;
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

  const analyticsWindow = useAnalyticsWindow({
    value: { from: search.from, to: search.to },
    onChange: (next) =>
      onSearchChange({
        ...search,
        from: next.from,
        to: next.to,
        compare: next.from === ALL_TIME_SEARCH_VALUE ? "none" : search.compare,
      }),
    defaultRange: "1y",
    fallbackDays: activePreset?.defaultDays,
  });
  const { isAllTime, dateFrom, dateTo } = analyticsWindow;
  // The URL window before the first brush drag, for the one-click reset.
  const [preBrush, setPreBrush] = useState<{
    from?: string;
    to?: string;
  } | null>(null);
  const brushWindow = (start: PlotBucket, end: PlotBucket) => {
    const from = start.start < dateFrom ? dateFrom : start.start;
    const to = end.end > dateTo ? dateTo : end.end;
    if (from === dateFrom && to === dateTo) return;
    evidence.close();
    setPreBrush((saved) => saved ?? { from: search.from, to: search.to });
    onSearchChange({ ...search, from, to });
  };
  const resetWindow = () => {
    if (!preBrush) return;
    evidence.close();
    onSearchChange({ ...search, from: preBrush.from, to: preBrush.to });
    setPreBrush(null);
  };

  const granularity: PlotGranularity =
    search.granularity ?? activePreset?.granularity ?? "month";
  const compare: PlotCompareMode = isAllTime
    ? "none"
    : (search.compare ?? activePreset?.compare ?? "none");
  const layout: PlotLayoutMode =
    search.layout ?? activePreset?.layout ?? "auto";
  const trendline: PlotTrendlineMode =
    search.trendline ?? (layout === "lanes" ? "rolling" : "none");

  const series: PlotSeriesRequest[] = useMemo(
    () =>
      parseSeriesParam(search.series) ??
      (activePreset
        ? activePreset.series.map((s) => ({ ...s }))
        : DEFAULT_SERIES),
    [activePreset, search.series],
  );

  const plotQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty: isAllTime || undefined,
      series,
    }),
    placeholderData: (prev) => prev,
  });

  const displayedDateFrom =
    (isAllTime ? plotQuery.data?.dateFrom : undefined) ?? dateFrom;
  const displayedDateTo = plotQuery.data?.dateTo ?? dateTo;

  const applyPreset = (preset: PlotPreset) => {
    evidence.close();
    onSearchChange({
      preset: preset.id,
      from: undefined,
      to: undefined,
      granularity: preset.granularity,
      compare: preset.compare,
      layout: preset.layout,
      trendline: undefined,
      series: undefined,
    });
  };

  const updateSeries = (nextSeries: PlotSeriesRequest[]) => {
    evidence.close();
    onSearchChange({
      ...search,
      preset: undefined,
      from: analyticsWindow.storedFrom,
      to: search.to,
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

  /** Chip swatch: the first drawn series for that metric, styled by role/rank. */
  const swatchByMetric = useMemo(() => {
    const map = new Map<PlotMetricId, string>();
    for (const s of plotQuery.data?.series ?? []) {
      if (s.role === "rollup" || map.has(s.metric)) continue;
      map.set(s.metric, resolvePlotSeriesStyle(s, tokens).color);
    }
    return map;
  }, [plotQuery.data?.series, tokens]);

  const toggleMetric = (metric: PlotMetricDescriptor) => {
    const existingIdx = series.findIndex((s) => s.metric === metric.id);
    if (existingIdx >= 0) {
      if (series.length <= 1) return;
      updateSeries(series.filter((_, i) => i !== existingIdx));
      return;
    }
    if (series.length >= MAX_SERIES) return;
    updateSeries([
      ...series,
      { metric: metric.id, groupBy: defaultGroupBy(metric) },
    ]);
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

  /** Donut needs additive parts of one measure; disabled (with reason) otherwise. */
  const donutReason = useMemo(() => {
    if (plotQuery.data)
      return shareLayoutUnavailableReason(plotQuery.data.series);
    if (series.length !== 1)
      return "Shares need a single measure split into parts";
    const desc = metricById.get(series[0]!.metric);
    return desc && !desc.additive
      ? "These values do not add up to a whole (averages or percentiles)"
      : null;
  }, [metricById, plotQuery.data, series]);

  const title =
    !search.series && activePreset
      ? activePreset.title
      : series
          .map((s) => metricById.get(s.metric)?.shortLabel ?? s.metric)
          .join(" · ");

  return (
    <PlotEvidenceInspector
      selection={evidence.selection}
      onClose={evidence.close}
    >
      <Stack gap="md">
        {/* Quiet Ledger rail: one hairline strip directly on Canvas */}
        <div className="flex flex-col gap-2 border-b border-border pb-3">
          <Row gap="xs" align="center" className="flex-wrap">
            <PresetPicker
              presets={presets}
              activePresetId={!search.series ? activePreset?.id : undefined}
              onApply={applyPreset}
            />
            <span className="h-4 w-px bg-border" aria-hidden />
            {series.map((s, idx) => (
              <MetricChip
                key={s.seriesKey ?? `${s.metric}:${s.groupBy ?? "total"}`}
                request={s}
                desc={metricById.get(s.metric)}
                swatch={
                  swatchByMetric.get(s.metric) ??
                  tokens.palette[idx % tokens.palette.length] ??
                  tokens.foreground
                }
                removable={series.length > 1}
                onGroupBy={(g) => setGroupByAt(idx, g)}
                onRemove={() => removeSeriesAt(idx)}
              />
            ))}
            <MeasurePicker
              metrics={metrics}
              activeMetricIds={activeMetricIds}
              selectedCount={series.length}
              onToggle={toggleMetric}
            />
          </Row>

          <Row justify="between" align="center" className="flex-wrap gap-2">
            <AnalyticsRangeControls
              analyticsWindow={analyticsWindow}
              label="Explore date range"
              showDates
            />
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
              <div className="w-[164px] sm:w-[136px]">
                <Picker
                  mode="choose"
                  options={COMPARE_OPTIONS.map((c) => ({
                    value: c.id,
                    label: c.label,
                    disabledReason:
                      isAllTime && c.id !== "none"
                        ? "All time has no prior period"
                        : undefined,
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
              <div className="w-[164px] sm:w-[136px]">
                <Picker
                  mode="choose"
                  options={LAYOUT_OPTIONS.map((opt) => ({
                    value: opt.id,
                    label: opt.label,
                    disabledReason:
                      opt.id === "donut"
                        ? (donutReason ?? undefined)
                        : undefined,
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
        </div>

        {plotQuery.isLoading && !plotQuery.data ? (
          <Skeleton className="h-[400px] w-full rounded-sheet" />
        ) : plotQuery.error ? (
          <QueryErrorSheet label="this plot" error={plotQuery.error} />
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
            <Row gap="xs" align="center" className="flex-wrap">
              <span className="text-xs text-muted-foreground">
                Drag across the chart to zoom the window.
              </span>
              {preBrush ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={resetWindow}
                  className="font-sans"
                >
                  <CloseIcon aria-hidden="true" className="size-3" />
                  Reset window
                </Button>
              ) : null}
            </Row>
            <PlotCanvas
              data={plotQuery.data}
              layout={layout}
              onBrushRange={brushWindow}
              trendline={trendline}
              onTrendlineChange={(next) =>
                onSearchChange({ ...search, trendline: next })
              }
              title={title}
              subtitle={`${formatHumanDateRange(displayedDateFrom, displayedDateTo)} · ${granularity} buckets${
                plotQuery.data.compareRange
                  ? ` · vs ${formatHumanDateRange(plotQuery.data.compareRange.dateFrom, plotQuery.data.compareRange.dateTo)}`
                  : ""
              }`}
              height={380}
              showNetLine={series.some(
                (s) =>
                  Boolean(s.groupBy) &&
                  metricById.get(s.metric)?.unit === "currency_cents",
              )}
              onInspect={(target) =>
                plotQuery.data && evidence.inspect(target, plotQuery.data)
              }
              csvFilename={`cubby-explore-${displayedDateFrom}-${displayedDateTo}.csv`}
            />
          </Stack>
        ) : null}
      </Stack>
    </PlotEvidenceInspector>
  );
}

function PresetPicker({
  presets,
  activePresetId,
  onApply,
}: {
  presets: readonly PlotPreset[];
  activePresetId: string | undefined;
  onApply: (preset: PlotPreset) => void;
}) {
  const [open, setOpen] = useState(false);
  const [domain, setDomain] = useState<PlotDomain | "all">("all");
  const domains = useMemo(
    () => [...new Set(presets.map((p) => p.domain))],
    [presets],
  );
  const visible =
    domain === "all" ? presets : presets.filter((p) => p.domain === domain);
  const active = presets.find((p) => p.id === activePresetId);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button size="sm" variant="outline" className="gap-1" />}
      >
        <span className="max-w-[16rem] truncate">
          {active ? active.title : "Presets"}
        </span>
        <ChevronDownIcon className="size-3" aria-hidden />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-[min(calc(100vw-2rem),26rem)] gap-0 overflow-hidden p-0"
      >
        <fieldset
          aria-label="Preset domain"
          className="flex flex-wrap gap-1 border-b border-border px-3 py-2"
        >
          {(["all", ...domains] as const).map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={domain === d}
              onClick={() => setDomain(d)}
              className={cn(
                "rounded-chip px-2 py-0.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                domain === d
                  ? "bg-foreground-strong text-background"
                  : "bg-well text-muted-foreground hover:text-foreground",
              )}
            >
              {d === "all" ? "All" : DOMAIN_LABELS[d]}
            </button>
          ))}
        </fieldset>
        <ul className="max-h-[min(60vh,24rem)] overflow-y-auto p-1">
          {visible.map((preset) => {
            const DomainIcon = PLOT_DOMAIN_ICONS[preset.domain];
            const selected = preset.id === activePresetId;
            return (
              <li key={preset.id}>
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    onApply(preset);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-start gap-2 rounded-control px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    selected ? "bg-well" : "hover:bg-well",
                  )}
                >
                  <DomainIcon
                    className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-foreground-strong">
                      {preset.title}
                    </span>
                    <span className="block truncate text-2xs text-muted-foreground">
                      {preset.subtitle}
                    </span>
                  </span>
                  {selected ? (
                    <CheckIcon
                      className="mt-0.5 size-3.5 shrink-0 text-link"
                      weight="bold"
                      aria-hidden
                    />
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function MetricChip({
  request,
  desc,
  swatch,
  removable,
  onGroupBy,
  onRemove,
}: {
  request: PlotSeriesRequest;
  desc: PlotMetricDescriptor | undefined;
  swatch: string;
  removable: boolean;
  onGroupBy: (groupBy: PlotGroupBy | null) => void;
  onRemove: () => void;
}) {
  const MetricIcon = PLOT_METRIC_ICONS[request.metric];
  const supportedGroups = desc?.supportedGroupBys ?? [];
  const name = desc?.shortLabel ?? request.metric;
  return (
    <div className="inline-flex h-7 items-center gap-1.5 rounded-chip border border-hairline bg-sheet ps-2 pe-1 text-xs">
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: swatch }}
        aria-hidden
      />
      <MetricIcon
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-hidden
      />
      <span className="font-medium text-foreground-strong">{name}</span>
      {supportedGroups.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={`Group ${name}`}
            className="inline-flex h-5 items-center gap-0.5 rounded-chip px-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <span>
              {request.groupBy
                ? `by ${GROUP_BY_LABELS[request.groupBy]}`
                : "Total"}
            </span>
            <ChevronDownIcon className="size-2.5" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem
              onClick={() => onGroupBy(null)}
              className="justify-between"
            >
              <span>Total</span>
              {!request.groupBy ? (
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
                onClick={() => onGroupBy(g)}
                className="justify-between"
              >
                <span>by {GROUP_BY_LABELS[g]}</span>
                {request.groupBy === g ? (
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
      {removable ? (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${name}`}
          className="inline-flex size-5 items-center justify-center rounded-chip text-muted-foreground transition-colors hover:bg-well hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <CloseIcon className="size-3" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

/** `+ Measure`: searchable roster split into entity measures and domain providers. */
function MeasurePicker({
  metrics,
  activeMetricIds,
  selectedCount,
  onToggle,
}: {
  metrics: readonly PlotMetricDescriptor[];
  activeMetricIds: ReadonlySet<PlotMetricId>;
  selectedCount: number;
  onToggle: (metric: PlotMetricDescriptor) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = metrics.filter(
      (m) =>
        !q ||
        `${m.label} ${m.shortLabel} ${DOMAIN_LABELS[m.domain]} ${plotUnitLabel(m.unit)}`
          .toLowerCase()
          .includes(q),
    );
    const byDomain = (list: readonly PlotMetricDescriptor[]) => {
      const map = new Map<PlotDomain, PlotMetricDescriptor[]>();
      for (const m of list) {
        const bucket = map.get(m.domain) ?? [];
        bucket.push(m);
        map.set(m.domain, bucket);
      }
      return [...map.entries()];
    };
    return [
      {
        id: "providers",
        title: "Domain providers",
        hint: "Money, health, coaching, shipments, and AI usage",
        groups: byDomain(matches.filter((m) => m.source !== "entity")),
      },
      {
        id: "entity",
        title: "Entity measures",
        hint: "Counts declared on records",
        groups: byDomain(matches.filter((m) => m.source === "entity")),
      },
    ].filter((section) => section.groups.length > 0);
  }, [metrics, query]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger
        render={<Button size="sm" variant="ghost" className="gap-1" />}
      >
        <AddIcon className="size-3.5" aria-hidden />
        <span>Measure</span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-[min(calc(100vw-2rem),48rem)] gap-0 overflow-hidden p-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="relative min-w-0 flex-1 sm:max-w-80">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a measure (protein, sleep, spend…)"
              aria-label="Find a measure"
              className="h-7 ps-8 text-xs"
            />
          </div>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {selectedCount} of {MAX_SERIES} selected
          </span>
        </div>

        <div className="max-h-[min(60vh,28rem)] space-y-4 overflow-y-auto p-3">
          {sections.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              No measures match “{query.trim()}”.
            </p>
          ) : (
            sections.map((section) => (
              <section key={section.id} aria-label={section.title}>
                <div className="mb-2 flex items-baseline gap-2 border-b border-border pb-1">
                  <h3 className="text-xs font-semibold text-foreground-strong">
                    {section.title}
                  </h3>
                  <span className="text-2xs text-muted-foreground">
                    {section.hint}
                  </span>
                </div>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {section.groups.map(([domain, list]) => {
                    const DomainIcon = PLOT_DOMAIN_ICONS[domain];
                    return (
                      <div key={domain}>
                        <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                          <DomainIcon
                            className="size-3.5 shrink-0"
                            aria-hidden
                          />
                          <span>{DOMAIN_LABELS[domain]}</span>
                        </div>
                        <div className="flex flex-col gap-0.5">
                          {list.map((m) => (
                            <MeasureOption
                              key={m.id}
                              metric={m}
                              selected={activeMetricIds.has(m.id)}
                              selectedCount={selectedCount}
                              onToggle={onToggle}
                            />
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function MeasureOption({
  metric,
  selected,
  selectedCount,
  onToggle,
}: {
  metric: PlotMetricDescriptor;
  selected: boolean;
  selectedCount: number;
  onToggle: (metric: PlotMetricDescriptor) => void;
}) {
  const MetricIcon = PLOT_METRIC_ICONS[metric.id];
  const disabled =
    (!selected && selectedCount >= MAX_SERIES) ||
    (selected && selectedCount <= 1);
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      title={metric.description}
      onClick={() => onToggle(metric)}
      className={cn(
        "flex w-full items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45",
        selected
          ? "bg-link-surface text-foreground-strong"
          : "text-foreground hover:bg-well",
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <MetricIcon
          className={cn(
            "size-4 shrink-0",
            selected ? "text-link" : "text-muted-foreground",
          )}
          weight={selected ? "fill" : "regular"}
          aria-hidden
        />
        <span className="truncate font-medium">{metric.label}</span>
      </span>
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {plotUnitLabel(metric.unit)}
        </span>
        {selected ? (
          <CheckIcon className="size-3.5 text-link" weight="bold" aria-hidden />
        ) : null}
      </span>
    </button>
  );
}
