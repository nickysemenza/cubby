import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { useContext, useMemo, useSyncExternalStore } from "react";

import { ColorSchemeOverrideContext } from "~/lib/hooks/use-appearance";
import { formatCompactCurrency } from "~/lib/number-format";

/**
 * How a series is drawn when it is not settled fact: `hatch` for projected,
 * committed or unreconciled amounts, `dots` for scenarios and estimates.
 */
export type SunroomPattern = "hatch" | "dots";

export interface ChartTokens {
  /** Monotonic counter bumped whenever the active appearance changes. */
  epoch: number;
  background: string;
  card: string;
  foreground: string;
  foregroundStrong: string;
  mutedForeground: string;
  border: string;
  positive: string;
  destructive: string;
  neutral: string;
  fontSans: string;
  fontMono: string;
  palette: readonly string[];
  seq: readonly string[];
  /** Resolve any CSS color expression (`var(--chart-1)`, `color-mix(...)`, `oklch(...)`) to sRGB/RGBA. */
  resolveColor: (cssColor: string) => string;
}

const FALLBACK_COLORS: Record<string, string> = {
  "var(--background)": "rgb(251, 252, 248)",
  "var(--card)": "rgb(255, 255, 255)",
  "var(--foreground)": "rgb(28, 36, 30)",
  "var(--foreground-strong)": "rgb(28, 36, 30)",
  "var(--foreground-secondary)": "rgb(77, 91, 80)",
  "var(--muted-foreground)": "rgb(97, 105, 95)",
  "var(--border)": "rgb(226, 230, 222)",
  "var(--hairline-strong)": "rgb(205, 214, 202)",
  "var(--positive)": "rgb(24, 110, 74)",
  "var(--destructive)": "rgb(186, 38, 57)",
  "var(--chart-positive)": "rgb(24, 110, 74)",
  "var(--chart-negative)": "rgb(186, 38, 57)",
  "var(--chart-neutral)": "rgb(97, 105, 95)",
  "var(--chart-remainder)": "rgb(159, 165, 158)",
  "var(--chart-gap)": "rgb(97, 105, 95)",
  "var(--slate)": "rgb(97, 105, 95)",
  "var(--chart-1)": "rgb(21, 117, 103)",
  "var(--chart-2)": "rgb(142, 92, 16)",
  "var(--chart-3)": "rgb(164, 73, 43)",
  "var(--chart-4)": "rgb(66, 112, 34)",
  "var(--chart-5)": "rgb(168, 58, 99)",
  "var(--chart-6)": "rgb(39, 88, 173)",
  "var(--chart-7)": "rgb(106, 78, 199)",
  "var(--chart-8)": "rgb(100, 95, 86)",
  "var(--series-1)": "rgb(15, 110, 232)",
  "var(--series-2)": "rgb(223, 88, 16)",
  "var(--series-3)": "rgb(138, 75, 211)",
  "var(--series-5)": "rgb(209, 52, 91)",
  "var(--series-6)": "rgb(196, 132, 16)",
  "var(--category-7)": "rgb(31, 132, 146)",
  "var(--chart-seq-1)": "rgb(220, 235, 233)",
  "var(--chart-seq-2)": "rgb(181, 213, 208)",
  "var(--chart-seq-3)": "rgb(126, 181, 173)",
  "var(--chart-seq-4)": "rgb(63, 144, 132)",
  "var(--chart-seq-5)": "rgb(21, 117, 103)",
};

export const CHART_PALETTE_VARS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
] as const;

const PARTY_MEMBER_COLOR_VARS = [
  "var(--series-3)", // Orchid (member 0)
  "var(--series-6)", // Marigold (member 1)
  "var(--category-7)", // Cerulean
  "var(--series-5)", // Crimson
  "var(--series-2)", // Persimmon
] as const;

/**
 * Canonical Orchard color token per LedgerParty across all Finance & Plot views.
 * Household anchors on Cobalt (`--series-1`); members step through Orchid
 * (`--series-3`) then Marigold (`--series-6`), avoiding emerald positive state.
 */
export function resolvePartyColorVar(
  kind: string | null | undefined,
  memberIndex: number,
): string {
  if (kind === "household") return "var(--series-1)";
  if (kind === "unattributed") return "var(--chart-gap)";
  const safeIndex = Math.max(0, memberIndex);
  return PARTY_MEMBER_COLOR_VARS[safeIndex % PARTY_MEMBER_COLOR_VARS.length]!;
}

const CHART_SEQ_VARS = [
  "var(--chart-seq-1)",
  "var(--chart-seq-2)",
  "var(--chart-seq-3)",
  "var(--chart-seq-4)",
  "var(--chart-seq-5)",
] as const;

type ChartScheme = "light" | "dark" | null;
const probes = new Map<ChartScheme, HTMLSpanElement>();
let probeCanvasCtx: CanvasRenderingContext2D | null | undefined;

function getProbeElement(scheme: ChartScheme): HTMLSpanElement | null {
  if (typeof document === "undefined") return null;
  let probeEl = probes.get(scheme);
  if (!probeEl?.isConnected) {
    probeEl = document.createElement("span");
    probes.set(scheme, probeEl);
    if (scheme) probeEl.dataset.theme = scheme;
    probeEl.setAttribute("aria-hidden", "true");
    // Even the 0.01ms reduced-motion rule makes consecutive computed reads
    // return the previous color when a browser has not painted between them.
    probeEl.style.setProperty("transition-property", "none", "important");
    probeEl.style.position = "fixed";
    probeEl.style.visibility = "hidden";
    probeEl.style.pointerEvents = "none";
    probeEl.style.width = "0";
    probeEl.style.height = "0";
    document.documentElement.append(probeEl);
  }
  return probeEl;
}

function getProbeCanvasCtx(): CanvasRenderingContext2D | null {
  if (probeCanvasCtx !== undefined) return probeCanvasCtx;
  if (typeof document === "undefined") {
    probeCanvasCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    probeCanvasCtx = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    // SILENT: jsdom and headless environments without Canvas2D fall back to FALLBACK_COLORS.
    probeCanvasCtx = null;
  }
  return probeCanvasCtx;
}

const SRGB_RE =
  /^rgba?\(\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?(?:\s*,\s*[\d.]+)?\s*\)$/u;

/**
 * Convert a CSS color expression (including `var(...)`, `oklch(...)`, and
 * `color-mix(...)`) into concrete `rgb(...)` / `rgba(...)` that ECharts's
 * Canvas2D & zrender color parser always understands.
 */
function resolveColorUncached(cssColor: string, scheme: ChartScheme): string {
  const trimmed = cssColor.trim();
  if (!trimmed || trimmed === "transparent") return "transparent";
  if (SRGB_RE.test(trimmed)) return trimmed;

  const el = getProbeElement(scheme);
  if (el && typeof window !== "undefined") {
    el.style.color = "";
    el.style.color = trimmed;
    const computed = window.getComputedStyle(el).color?.trim();
    if (computed && computed !== "") {
      if (SRGB_RE.test(computed)) return computed;
      const ctx = getProbeCanvasCtx();
      if (ctx) {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "rgba(0, 0, 0, 0)";
        ctx.fillStyle = computed;
        ctx.fillRect(0, 0, 1, 1);
        const data = ctx.getImageData(0, 0, 1, 1).data;
        const r = data[0] ?? 0;
        const g = data[1] ?? 0;
        const b = data[2] ?? 0;
        const a = data[3] ?? 255;
        if (a === 255) return `rgb(${r}, ${g}, ${b})`;
        if (a > 0) {
          // oxlint-disable-next-line cubby/no-raw-to-fixed -- CSS rgba() alpha channel serialization
          return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
        }
      }
    }
  }

  return FALLBACK_COLORS[trimmed] ?? trimmed;
}

function readFontToken(varName: string, fallback: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return fallback;
  }
  const value = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue(varName)
    .trim();
  return value || fallback;
}

function resolveChartTokens(epoch: number, scheme: ChartScheme): ChartTokens {
  const cache = new Map<string, string>();
  const resolveColor = (cssColor: string): string => {
    const cached = cache.get(cssColor);
    if (cached !== undefined) return cached;
    const resolved = resolveColorUncached(cssColor, scheme);
    cache.set(cssColor, resolved);
    return resolved;
  };

  return {
    epoch,
    background: resolveColor("var(--background)"),
    card: resolveColor("var(--card)"),
    foreground: resolveColor("var(--foreground)"),
    foregroundStrong: resolveColor("var(--foreground-strong)"),
    mutedForeground: resolveColor("var(--muted-foreground)"),
    border: resolveColor("var(--border)"),
    positive: resolveColor("var(--chart-positive)"),
    destructive: resolveColor("var(--chart-negative)"),
    neutral: resolveColor("var(--chart-neutral)"),
    fontSans: readFontToken(
      "--font-sans",
      "system-ui, -apple-system, sans-serif",
    ),
    fontMono: readFontToken(
      "--font-mono",
      "ui-monospace, SFMono-Regular, monospace",
    ),
    palette: CHART_PALETTE_VARS.map(resolveColor),
    seq: CHART_SEQ_VARS.map(resolveColor),
    resolveColor,
  };
}

// One appearance observer and one resolved token set shared by every chart:
// a table of 50 micro-charts resolves colors once, not 50 times.
let appearanceVersion = 0;
// A dark cockpit or split catalog pane may differ from the page theme.
const sharedTokens = new Map<ChartScheme, ChartTokens>();
const appearanceListeners = new Set<() => void>();
let stopAppearanceWatch: (() => void) | null = null;

function bumpAppearance() {
  appearanceVersion += 1;
  sharedTokens.clear();
  for (const listener of appearanceListeners) listener();
}

function subscribeAppearance(listener: () => void) {
  appearanceListeners.add(listener);
  if (
    !stopAppearanceWatch &&
    typeof window !== "undefined" &&
    typeof document !== "undefined"
  ) {
    const observer = new MutationObserver(bumpAppearance);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class", "style"],
    });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", bumpAppearance);
    stopAppearanceWatch = () => {
      observer.disconnect();
      media?.removeEventListener?.("change", bumpAppearance);
    };
  }
  return () => {
    appearanceListeners.delete(listener);
    if (appearanceListeners.size === 0 && stopAppearanceWatch) {
      stopAppearanceWatch();
      stopAppearanceWatch = null;
      // Changes while nobody listens are not observed; resolve afresh next time.
      sharedTokens.clear();
    }
  };
}

function getAppearanceVersion() {
  return appearanceVersion;
}

function tokensForVersion(version: number, scheme: ChartScheme): ChartTokens {
  const cached = sharedTokens.get(scheme);
  if (cached?.epoch === version) return cached;
  const resolved = resolveChartTokens(version, scheme);
  sharedTokens.set(scheme, resolved);
  return resolved;
}

/**
 * Subscribe to Orchard theme / appearance changes (`data-theme`, `class`, and
 * `prefers-color-scheme`) and return resolved sRGB tokens for ECharts options.
 */
export function useChartTokens(): ChartTokens {
  const version = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceVersion,
    getAppearanceVersion,
  );
  const scheme = useContext(ColorSchemeOverrideContext);
  return useMemo(() => tokensForVersion(version, scheme), [version, scheme]);
}

/**
 * Resolve a plot series' semantic role, palette rank, and domain tone into one
 * concrete Orchard color plus optional Sunroom pattern. The wire carries
 * meaning (`role`, `rank`, `semanticTone`) and never CSS; every web chart maps
 * it here so Explore and the domain hubs draw a series identically.
 */
/**
 * Canonical sleep-stage palette shared between stacked sleep-stage bars
 * (`resolvePlotSeriesStyle`) and the sleep mix `WaffleChart`.
 */
export const SLEEP_STAGE_COLORS = {
  asleepDeep: "var(--chart-6)",
  asleepCore: "var(--chart-1)",
  asleepREM: "var(--chart-7)",
  awake: "var(--chart-3)",
  asleepUnspecified: "color-mix(in oklab, var(--chart-6) 50%, var(--card))",
} as const satisfies Record<string, string>;

export function resolvePlotSeriesStyle(
  series: Pick<PlotSeriesOut, "role" | "rank" | "semanticTone">,
  tokens: ChartTokens,
): { color: string; pattern: SunroomPattern | null } {
  if (series.role === "unresolved") {
    return { color: tokens.resolveColor("var(--chart-gap)"), pattern: "hatch" };
  }
  if (series.role === "other") {
    return {
      color: tokens.resolveColor("var(--chart-remainder)"),
      pattern: null,
    };
  }
  if (series.role === "rollup") {
    return { color: tokens.foregroundStrong, pattern: null };
  }
  switch (series.semanticTone) {
    case "positive":
      return { color: tokens.positive, pattern: null };
    case "destructive":
      return { color: tokens.destructive, pattern: null };
    case "neutral":
      return { color: tokens.neutral, pattern: null };
    case "sleep_deep":
      return {
        color: tokens.resolveColor(SLEEP_STAGE_COLORS.asleepDeep),
        pattern: null,
      };
    case "sleep_rem":
      return {
        color: tokens.resolveColor(SLEEP_STAGE_COLORS.asleepREM),
        pattern: null,
      };
    case "sleep_core":
      return {
        color: tokens.resolveColor(SLEEP_STAGE_COLORS.asleepCore),
        pattern: null,
      };
    case "sleep_unspecified":
      return {
        color: tokens.resolveColor(SLEEP_STAGE_COLORS.asleepUnspecified),
        pattern: null,
      };
    case "sleep_awake":
      return {
        color: tokens.resolveColor(SLEEP_STAGE_COLORS.awake),
        pattern: null,
      };
    case null:
    case undefined:
      break;
  }
  const palette = tokens.palette;
  return {
    color: palette[series.rank % palette.length] ?? tokens.foreground,
    pattern: null,
  };
}

/**
 * ECharts `decal` config mirroring `ChartSwatch`'s diagonal hatch and dot
 * patterns for projected, committed, or unreconciled data.
 */
function echartsDecal(
  pattern: SunroomPattern,
  strokeColor: string,
  tokens: ChartTokens,
) {
  const color = tokens.resolveColor(strokeColor);
  if (pattern === "hatch") {
    return {
      symbol: "rect",
      dashArrayX: [1, 0],
      dashArrayY: [2, 3],
      rotation: -Math.PI / 4,
      color,
    };
  }
  return {
    symbol: "circle",
    symbolSize: 0.45,
    dashArrayX: [
      [1, 3],
      [0, 2, 1, 1],
    ],
    dashArrayY: [1, 3],
    color,
  };
}

/**
 * Resolve an itemStyle for a bar/slice that may carry a Sunroom pattern
 * (`hatch` or `dots`). Patterned marks draw on the sheet background (`--card`)
 * with their hue as the decal stroke and crisp 1px border so they match
 * `ChartSwatch`.
 */
export function patternedItemStyle(
  cssColor: string,
  pattern: SunroomPattern | undefined,
  tokens: ChartTokens,
) {
  const resolved = tokens.resolveColor(cssColor);
  if (!pattern) {
    return {
      color: resolved,
      borderColor: tokens.card,
      borderWidth: 1,
    };
  }
  return {
    color: tokens.card,
    borderColor: resolved,
    borderWidth: 1,
    decal: echartsDecal(pattern, resolved, tokens),
  };
}

/** Shared flat Orchard tooltip chrome matching `ChartCard`. */
export function orchardTooltipOption(tokens: ChartTokens) {
  return {
    confine: true,
    backgroundColor: tokens.card,
    borderColor: tokens.border,
    borderWidth: 1,
    padding: [8, 12] as [number, number],
    textStyle: {
      color: tokens.foreground,
      fontFamily: tokens.fontSans,
      fontSize: 12,
    },
    extraCssText: "border-radius: 10px; box-shadow: var(--shadow-overlay);",
  };
}

/** Shared flat Orchard chart defaults (`animation: false`, hairline grids, Sunroom tooltip). */
export function orchardBaseOption(tokens: ChartTokens) {
  return {
    animation: false,
    backgroundColor: "transparent",
    color: [...tokens.palette],
    textStyle: {
      color: tokens.foreground,
      fontFamily: tokens.fontSans,
      fontSize: 11,
    },
    tooltip: orchardTooltipOption(tokens),
  };
}

export function orchardAxisStyle(tokens: ChartTokens) {
  return {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: {
      color: tokens.mutedForeground,
      fontFamily: tokens.fontMono,
      fontSize: 11,
    },
    splitLine: {
      lineStyle: {
        color: tokens.border,
        width: 1,
        type: [2, 3] as [number, number],
      },
    },
  };
}

/** A category axis without grid lines; `label` picks its ticks and wording. */
export function categoryAxis(
  tokens: ChartTokens,
  data: readonly string[],
  label: object = {},
  extra: object = {},
) {
  const axis = orchardAxisStyle(tokens);
  return {
    type: "category" as const,
    data: [...data],
    ...axis,
    splitLine: { show: false },
    ...extra,
    axisLabel: { ...axis.axisLabel, ...label },
  };
}

/** A value axis whose ticks read through `formatter`; `extra` sets its range. */
export function valueAxis(
  tokens: ChartTokens,
  formatter: (value: number) => string,
  extra: object = {},
) {
  const axis = orchardAxisStyle(tokens);
  return {
    type: "value" as const,
    ...axis,
    ...extra,
    axisLabel: { ...axis.axisLabel, formatter },
  };
}

/** A tooltip for the hovered category; `render` gets its index and the series items there. */
export function axisTooltip(
  tokens: ChartTokens,
  render: (index: number, items: readonly unknown[]) => string,
  pointer: "line" | "shadow" = "line",
) {
  return {
    ...orchardTooltipOption(tokens),
    trigger: "axis" as const,
    axisPointer:
      pointer === "line"
        ? {
            type: "line" as const,
            lineStyle: { color: tokens.mutedForeground, opacity: 0.6 },
          }
        : { type: "shadow" as const },
    formatter: (params: unknown) => {
      const items: readonly unknown[] = Array.isArray(params)
        ? params
        : [params];
      const first = items[0] as { dataIndex?: number } | undefined;
      return typeof first?.dataIndex === "number"
        ? render(first.dataIndex, items)
        : "";
    },
  };
}

export function formatCurrencyAxisTick(value: number): string {
  return formatCompactCurrency(value);
}

/** Escape plain text before embedding inside an ECharts HTML tooltip formatter. */
export function escapeTooltipHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function tooltipSwatchHtml(
  color: string,
  pattern?: SunroomPattern,
): string {
  const safeColor = escapeTooltipHtml(color);
  if (pattern === "hatch") {
    return `<span style="display:inline-block;width:10px;height:10px;border-radius:3px;flex-shrink:0;background-color:var(--card);background-image:repeating-linear-gradient(-45deg,${safeColor} 0 2px,transparent 2px 5px);box-shadow:inset 0 0 0 1px ${safeColor};"></span>`;
  }
  if (pattern === "dots") {
    return `<span style="display:inline-block;width:10px;height:10px;border-radius:3px;flex-shrink:0;background-color:var(--card);background-image:radial-gradient(${safeColor} 1px,transparent 1.4px);background-size:4px 4px;box-shadow:inset 0 0 0 1px ${safeColor};"></span>`;
  }
  return `<span style="display:inline-block;width:10px;height:10px;border-radius:3px;flex-shrink:0;background:${safeColor};"></span>`;
}

export const tooltipHeadingHtml = (text: string) =>
  `<div style="margin-bottom:4px;font-weight:500;">${escapeTooltipHtml(text)}</div>`;

export const tooltipRowHtml = (
  swatchHtml: string,
  label: string,
  value: string,
) =>
  `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${swatchHtml}<span>${escapeTooltipHtml(label)}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(value)}</strong></div>`;

/** The hovered category, then one row per series; `format` returns `null` to skip a value. */
export function seriesTooltipHtml(
  tokens: ChartTokens,
  items: readonly unknown[],
  format: (value: number) => string | null,
): string {
  const heading = (items[0] as { axisValueLabel?: string } | undefined)
    ?.axisValueLabel;
  const rows = items.map((raw) => {
    const item = raw as {
      seriesName?: string;
      value?: number | null;
      color?: string;
    };
    const value = Number(item.value ?? Number.NaN);
    const text = Number.isFinite(value) ? format(value) : null;
    return text === null
      ? ""
      : tooltipRowHtml(
          tooltipSwatchHtml(item.color ?? tokens.palette[0] ?? ""),
          item.seriesName ?? "",
          text,
        );
  });
  return (heading ? tooltipHeadingHtml(heading) : "") + rows.join("");
}

// ---------------------------------------------------------------------------
// Orchard precision helpers. Pure ECharts option fragments grounded in
// `ChartTokens`; charts compose them instead of restating chrome inline.
// ---------------------------------------------------------------------------

/** True when finite values sit on both sides of zero (or touch it from below). */
export function crossesZero(values: Iterable<number | null | undefined>) {
  let negative = false;
  let positive = false;
  for (const value of values) {
    if (value == null || !Number.isFinite(value)) continue;
    if (value < 0) negative = true;
    else if (value > 0) positive = true;
    if (negative && positive) return true;
  }
  return negative;
}

/**
 * A solid 1px `markLine` at y = 0 in `--hairline-strong`. Apply it whenever a
 * chart's range crosses zero, and always on signed or cash-flow charts.
 */
export function zeroLine(tokens: ChartTokens) {
  return {
    silent: true,
    symbol: "none",
    label: { show: false },
    lineStyle: {
      color: tokens.resolveColor("var(--hairline-strong)"),
      width: 1,
      type: "solid" as const,
    },
    emphasis: { disabled: true },
    data: [{ yAxis: 0 }],
  };
}

/**
 * A percentile or normal-range envelope (p50–p90, 30-day normal, p50–p95
 * latency, prior-year range) drawn as an invisible base plus a filled span.
 * A bucket missing either edge is a gap, never a zero-height band.
 */
export function bandSeries({
  name,
  low,
  high,
  color,
  tokens,
  stackId,
}: {
  name: string;
  low: readonly (number | null)[];
  high: readonly (number | null)[];
  color: string;
  tokens: ChartTokens;
  /** Unique per band on the chart; defaults to the name. */
  stackId?: string;
}) {
  const stack = `band:${stackId ?? name}`;
  const resolved = tokens.resolveColor(color);
  const base = low.map((value, index) => {
    const top = high[index];
    return value == null || top == null ? null : Math.min(value, top);
  });
  const span = low.map((value, index) => {
    const top = high[index];
    return value == null || top == null ? null : Math.abs(top - value);
  });
  const common = {
    type: "line" as const,
    stack,
    stackStrategy: "all" as const,
    symbol: "none",
    silent: true,
    connectNulls: false,
    emphasis: { disabled: true },
    tooltip: { show: false },
  };
  return [
    {
      ...common,
      id: `${stack}:base`,
      name: `${name} (low)`,
      data: base,
      lineStyle: { opacity: 0 },
      areaStyle: { opacity: 0 },
    },
    {
      ...common,
      id: `${stack}:span`,
      name,
      data: span,
      lineStyle: { color: resolved, width: 1, opacity: 0.45 },
      areaStyle: { color: resolved, opacity: 0.16 },
    },
  ];
}

// ECharts 6.1 applies decal visuals to series data only. MarkArea needs
// an image pattern as its color. Reuse the series hatch pitch and rotation.
function horizonFill(tokens: ChartTokens) {
  const color = tokens.mutedForeground;
  if (typeof document === "undefined" || !getProbeCanvasCtx()) return color;
  const hatch = echartsDecal("hatch", color, tokens);
  const [ink = 2, gap = 3] = hatch.dashArrayY;
  const image = document.createElement("canvas");
  image.width = image.height = ink + gap;
  const context = image.getContext("2d");
  if (!context) return color;
  context.fillStyle = hatch.color;
  context.fillRect(0, 0, image.width, ink);
  return { image, repeat: "repeat" as const, rotation: hatch.rotation };
}

/**
 * The hatched horizon past the last imported day: a decal `markArea` from the
 * boundary bucket to the axis end plus a dashed boundary `markLine` with a mono
 * label such as "Imported Dec 15". Spread the result into any one series.
 */
export function importHorizonMarkArea({
  boundaryKey,
  label,
  tokens,
}: {
  boundaryKey: string;
  label: string;
  tokens: ChartTokens;
}) {
  const muted = tokens.mutedForeground;
  return {
    markArea: {
      silent: true,
      itemStyle: {
        color: horizonFill(tokens),
        borderWidth: 0,
        opacity: 0.35,
      },
      emphasis: { disabled: true },
      // Extend to the plot edge even if only the final bucket is stale.
      data: [[{ xAxis: boundaryKey }, { xAxis: Infinity }]],
    },
    markLine: {
      silent: true,
      symbol: "none",
      lineStyle: { color: muted, width: 1, type: [2, 2] as [number, number] },
      label: {
        show: true,
        position: "insideEndTop" as const,
        formatter: label,
        color: muted,
        fontFamily: tokens.fontMono,
        fontSize: 9,
      },
      emphasis: { disabled: true },
      data: [{ xAxis: boundaryKey }],
    },
  };
}

/**
 * Crisp solid crosshair at 40% `--foreground-strong` with mono value pills on
 * the axes. Use as `axisPointer` on the tooltip or on an axis.
 */
export function orchardAxisPointer(tokens: ChartTokens) {
  return {
    type: "line" as const,
    snap: true,
    lineStyle: {
      color: tokens.foregroundStrong,
      opacity: 0.4,
      width: 1,
      type: "solid" as const,
    },
    label: {
      show: true,
      backgroundColor: tokens.card,
      borderColor: tokens.border,
      borderWidth: 1,
      borderRadius: 3,
      padding: [2, 5] as [number, number],
      color: tokens.foreground,
      fontFamily: tokens.fontMono,
      fontSize: 10,
      shadowBlur: 0,
    },
  };
}

/**
 * A time-series tooltip that keeps the axis pointer and `showTip` sync alive
 * but never draws a floating box: the chart's live header readout states the
 * value. Item charts (donut, Sankey, treemap, scatter) keep
 * `orchardTooltipOption`.
 */
export function silentAxisTooltip(tokens: ChartTokens) {
  return {
    trigger: "axis" as const,
    showContent: false,
    axisPointer: orchardAxisPointer(tokens),
  };
}

/** A right-edge pill naming the latest value of a primary or rolling line. */
export function endValueLabel(
  tokens: ChartTokens,
  formatter: (value: number) => string,
  color?: string,
) {
  const fill = color ? tokens.resolveColor(color) : tokens.foregroundStrong;
  return {
    show: true,
    distance: 6,
    formatter: (params: { value?: unknown }) => {
      const raw = Array.isArray(params.value)
        ? params.value[params.value.length - 1]
        : params.value;
      return typeof raw === "number" && Number.isFinite(raw)
        ? formatter(raw)
        : "";
    },
    backgroundColor: fill,
    color: tokens.card,
    borderRadius: 3,
    padding: [2, 5] as [number, number],
    fontFamily: tokens.fontMono,
    fontSize: 10,
  };
}

/** The dash a partial bucket's line segment draws with. */
export const PARTIAL_LINE_DASH: [number, number] = [3, 2.5];

/**
 * Split a line so the segment into a partial (in-progress) bucket and beyond
 * draws dashed while settled segments stay solid. Returns the settled series
 * and, when a partial bucket exists, its dashed continuation (id suffixed
 * `:partial`). A `partialIndex` of 0 dashes the whole line.
 */
export function splitPartialLineSeries<S extends Record<string, unknown>>(
  values: readonly (number | null)[],
  partialIndex: number | null | undefined,
  baseSeries: S & { id?: string; lineStyle?: Record<string, unknown> },
) {
  if (
    partialIndex == null ||
    !Number.isInteger(partialIndex) ||
    partialIndex < 0 ||
    partialIndex >= values.length
  ) {
    return [{ ...baseSeries, data: [...values] }];
  }
  const settled = values.map((value, index) =>
    index < partialIndex ? value : null,
  );
  const partial = values.map((value, index) =>
    index >= partialIndex - 1 ? value : null,
  );
  const id = baseSeries.id ?? "line";
  const series = [
    {
      ...baseSeries,
      id: `${id}:partial`,
      data: partial,
      connectNulls: false,
      lineStyle: { ...baseSeries.lineStyle, type: PARTIAL_LINE_DASH },
      areaStyle: undefined,
      endLabel: baseSeries.endLabel,
    },
  ];
  if (partialIndex === 0) return series;
  return [
    {
      ...baseSeries,
      id,
      data: settled,
      connectNulls: false,
      endLabel: undefined,
    },
    ...series,
  ];
}

export interface TooltipRow {
  label: string;
  value: string;
  color?: string;
  pattern?: SunroomPattern;
  /** A quiet trailing note such as a share or count. */
  detail?: string;
}

/**
 * The one HTML formatter for item charts (donut, Sankey, treemap, scatter):
 * an optional title then swatch, label, and mono value per row. Every string
 * is escaped; time-series charts use the live readout instead.
 */
export function tooltipRowsHtml(
  title: string | null,
  rows: readonly TooltipRow[],
  tokens: ChartTokens,
): string {
  const head = title
    ? `<div style="font-weight:600;margin-bottom:4px;color:${escapeTooltipHtml(tokens.foreground)}">${escapeTooltipHtml(title)}</div>`
    : "";
  const body = rows
    .map((row) => {
      const swatch = row.color ? tooltipSwatchHtml(row.color, row.pattern) : "";
      const detail = row.detail
        ? `<span style="color:${escapeTooltipHtml(tokens.mutedForeground)}">${escapeTooltipHtml(row.detail)}</span>`
        : "";
      return `<div style="display:flex;align-items:center;gap:6px;line-height:1.5">${swatch}<span style="flex:1">${escapeTooltipHtml(row.label)}</span><span style="font-family:${escapeTooltipHtml(tokens.fontMono)};font-variant-numeric:tabular-nums">${escapeTooltipHtml(row.value)}</span>${detail}</div>`;
    })
    .join("");
  return head + body;
}
