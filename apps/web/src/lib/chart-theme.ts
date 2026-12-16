import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { useEffect, useMemo, useState } from "react";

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

const CHART_SEQ_VARS = [
  "var(--chart-seq-1)",
  "var(--chart-seq-2)",
  "var(--chart-seq-3)",
  "var(--chart-seq-4)",
  "var(--chart-seq-5)",
] as const;

let probeEl: HTMLSpanElement | null = null;
let probeCanvasCtx: CanvasRenderingContext2D | null | undefined;

function getProbeElement(): HTMLSpanElement | null {
  if (typeof document === "undefined") return null;
  if (!probeEl || !probeEl.isConnected) {
    probeEl = document.createElement("span");
    probeEl.setAttribute("aria-hidden", "true");
    probeEl.style.position = "fixed";
    probeEl.style.visibility = "hidden";
    probeEl.style.pointerEvents = "none";
    probeEl.style.width = "0";
    probeEl.style.height = "0";
    document.documentElement.appendChild(probeEl);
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
function resolveColorUncached(cssColor: string): string {
  const trimmed = cssColor.trim();
  if (!trimmed || trimmed === "transparent") return "transparent";
  if (SRGB_RE.test(trimmed)) return trimmed;

  const el = getProbeElement();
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
        if (a > 0)
          return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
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

function resolveChartTokens(epoch = 0): ChartTokens {
  const cache = new Map<string, string>();
  const resolveColor = (cssColor: string): string => {
    const cached = cache.get(cssColor);
    if (cached !== undefined) return cached;
    const resolved = resolveColorUncached(cssColor);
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

/**
 * Subscribe to Orchard theme / appearance changes (`data-theme`, `class`, and
 * `prefers-color-scheme`) and return resolved sRGB tokens for ECharts options.
 */
export function useChartTokens(): ChartTokens {
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined")
      return;
    const bump = () => setEpoch((n) => n + 1);
    const observer = new MutationObserver(bump);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class", "style"],
    });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", bump);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", bump);
    };
  }, []);

  return useMemo(() => resolveChartTokens(epoch), [epoch]);
}

/**
 * Resolve a plot series' semantic role, palette rank, and domain tone into one
 * concrete Orchard color plus optional Sunroom pattern. The wire carries
 * meaning (`role`, `rank`, `semanticTone`) and never CSS; every web chart maps
 * it here so Explore and the domain hubs draw a series identically.
 */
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
      return { color: tokens.resolveColor("var(--chart-6)"), pattern: null };
    case "sleep_rem":
      return { color: tokens.resolveColor("var(--chart-7)"), pattern: null };
    case "sleep_core":
      return { color: tokens.resolveColor("var(--chart-1)"), pattern: null };
    case "sleep_unspecified":
      return {
        color: tokens.resolveColor(
          "color-mix(in oklab, var(--chart-6) 50%, var(--card))",
        ),
        pattern: null,
      };
    case "sleep_awake":
      return { color: tokens.resolveColor("var(--chart-3)"), pattern: null };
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

/** Shared flat Orchard tooltip chrome matching `ChartTooltip`. */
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
    extraCssText: "border-radius: 8px; box-shadow: var(--shadow-overlay);",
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
