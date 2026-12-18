import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  PLOT_METRIC_BY_ID,
  type PlotGroupBy,
  type PlotLayoutMode,
  type PlotQueryOutput,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";

import { formatCount } from "~/lib/number-format";

import { EXPLORE_GROUP_BY_LABELS } from "./explore-state";
import type { PlotFacetDisplayMode, PlotFacetState } from "./plot-facets-state";
import { canUseShareLayout } from "./plot-layout";
import { isBarSeriesForPlot, type BreakdownDisplayMode } from "./plot-options";

export const FACET_OTHER_KEY = "__other__";
export const FACET_UNSPLIT_REMAINDER_KEY = "__unsplit_remainder__";

/** Maximum synchronized small-multiple panes drawn before prompting the ledger. */
export const MAX_FACET_PANES = 6;
/** Maximum distinct color categories drawn per pane before prompting the ledger. */
export const MAX_FACET_COLORS = 6;

export const FACET_DISPLAY_LABELS: Record<PlotFacetDisplayMode, string> = {
  overlay: "Overlay",
  separate: "Separate",
  volume: "Volume",
  share: "Share",
};

export type FacetCategoryKind = "named" | "other" | "missing";

export interface FacetRoles {
  color: PlotGroupBy;
  panel: PlotGroupBy;
  choice: PlotGroupBy | null;
}

export interface FacetChoiceOption {
  key: string;
  label: string;
  kind: FacetCategoryKind;
  seriesCount: number;
}

export interface FacetColorCategory {
  /** Stable cross-pane color key (`<dimension>:<key>`). */
  colorKey: string;
  key: string;
  label: string;
  kind: FacetCategoryKind;
  /** Shared 0-based palette rank applied across every pane for named categories. */
  colorRank: number;
  role: PlotSeriesOut["role"];
  semanticTone: PlotSeriesOut["semanticTone"];
}

export interface FacetPane {
  key: string;
  label: string;
  kind: FacetCategoryKind;
  /** Pane-scoped `PlotQueryOutput` reusing exact server leaf series (plus exact prefix rollup if available). */
  data: PlotQueryOutput;
  /** Display series in this pane (same IDs, full paths, and drill targets as originals). */
  series: readonly PlotSeriesOut[];
  /** Shared color keys aligned 1:1 with `series`. */
  colorKeys: readonly string[];
}

export interface FacetDensityCue {
  isCapped: boolean;
  shownPaneCount: number;
  totalPaneCount: number;
  hiddenPaneCount: number;
  shownColorCount: number;
  totalColorCount: number;
  hiddenColorCount: number;
  shownSeriesCount: number;
  totalSliceSeriesCount: number;
  hiddenSeriesCount: number;
  /** Exact plain-language cue pointing to Pivot / Rows when visual density is capped. */
  message: string | null;
}

export interface FacetPlan {
  eligible: true;
  dimensions: readonly PlotGroupBy[];
  roles: FacetRoles;
  choiceOptions: readonly FacetChoiceOption[];
  activeChoiceKey: string | null;
  activeChoiceLabel: string | null;
  availableDisplayModes: readonly PlotFacetDisplayMode[];
  displayMode: PlotFacetDisplayMode;
  canvasLayout: PlotLayoutMode;
  canvasBreakdownMode: BreakdownDisplayMode | undefined;
  colors: readonly FacetColorCategory[];
  panes: readonly FacetPane[];
  density: FacetDensityCue;
  /** Map from series ID back to the untouched original server `PlotSeriesOut`. */
  originalSeriesById: ReadonlyMap<string, PlotSeriesOut>;
}

export interface FacetIneligiblePlan {
  eligible: false;
  reason: string;
}

export type ResolvedFacetPlan = FacetPlan | FacetIneligiblePlan;

type PathSegment = NonNullable<PlotSeriesOut["path"]>[number];

export function facetDimensionLabel(dimension: PlotGroupBy): string {
  return EXPLORE_GROUP_BY_LABELS[dimension] ?? dimension;
}

function normalizeRemainderLabel(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === FACET_OTHER_KEY) return "Other";
  return trimmed;
}

function normalizeMissingLabel(
  dimension: PlotGroupBy,
  raw: string | undefined,
): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === FILTER_NONE) {
    return `No ${facetDimensionLabel(dimension).toLowerCase()}`;
  }
  return trimmed;
}

function seriesHasOtherPathSegment(series: PlotSeriesOut): boolean {
  return (
    series.role === "other" ||
    series.breakdownKey === FACET_OTHER_KEY ||
    Boolean(series.path?.some((seg) => seg.key === FACET_OTHER_KEY))
  );
}

function resolveCategoryForDimension(
  series: PlotSeriesOut,
  dimension: PlotGroupBy,
): { key: string; label: string; kind: FacetCategoryKind } {
  const segment: PathSegment | undefined = series.path?.find(
    (s) => s.dimension === dimension,
  );
  if (segment) {
    if (segment.key === FACET_OTHER_KEY) {
      return {
        key: FACET_OTHER_KEY,
        label: normalizeRemainderLabel(segment.label),
        kind: "other",
      };
    }
    if (segment.key === FILTER_NONE) {
      return {
        key: FILTER_NONE,
        label: normalizeMissingLabel(dimension, segment.label),
        kind: "missing",
      };
    }
    return {
      key: segment.key,
      label: segment.label.trim() || segment.key,
      kind: "named",
    };
  }

  // Server folded an earlier dimension into `Other`, leaving a shorter path.
  if (seriesHasOtherPathSegment(series)) {
    const otherSeg = series.path?.find((s) => s.key === FACET_OTHER_KEY);
    const suffix = otherSeg?.label?.trim()
      ? normalizeRemainderLabel(otherSeg.label)
      : "Other";
    return {
      key: FACET_UNSPLIT_REMAINDER_KEY,
      label: `${suffix} (unsplit)`,
      kind: "other",
    };
  }

  return {
    key: FILTER_NONE,
    label: normalizeMissingLabel(dimension, undefined),
    kind: "missing",
  };
}

/**
 * Ranking score used ONLY for ordering/capping categories by visual prominence.
 * Never displayed as a total or invented aggregate.
 */
function seriesMagnitudeForOrdering(series: PlotSeriesOut): number {
  if (series.total !== null && Number.isFinite(series.total)) {
    return Math.abs(series.total);
  }
  let sum = 0;
  for (const v of series.values) {
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      sum += Math.abs(v);
    }
  }
  return sum;
}

function kindSortOrder(kind: FacetCategoryKind): number {
  if (kind === "named") return 0;
  if (kind === "missing") return 1;
  return 2;
}

/**
 * Extract ordered unique dimensions from non-rollup leaf series.
 * Returns empty array if series span multiple requests, multiple units,
 * or fewer than 2 / more than 3 dimensions.
 */
export function extractFacetDimensions(data: PlotQueryOutput): PlotGroupBy[] {
  const leaves = data.series.filter((s) => s.role !== "rollup");
  if (leaves.length === 0) return [];
  const requestIds = new Set(leaves.map((s) => s.requestId));
  if (requestIds.size !== 1) return [];
  const units = new Set(leaves.map((s) => s.unit));
  if (units.size !== 1) return [];

  // Prefer the longest path first so canonical dimension order is preserved
  // even when a shorter remainder (`Other`) leaf appears earlier in the list.
  const ordered = [...leaves].sort(
    (a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0),
  );
  const dims: PlotGroupBy[] = [];
  const seen = new Set<PlotGroupBy>();
  for (const s of ordered) {
    for (const seg of s.path ?? []) {
      if (!seen.has(seg.dimension)) {
        seen.add(seg.dimension);
        dims.push(seg.dimension);
      }
    }
  }
  return dims.length >= 2 && dims.length <= 3 ? dims : [];
}

/**
 * Resolve valid, deduplicated `(color, panel, choice)` dimension roles for
 * 2D or 3D `PlotSeriesOut.path` dimensions.
 */
export function resolveFacetRoles(
  dimensions: readonly PlotGroupBy[],
  state?: PlotFacetState,
): FacetRoles {
  const valid = new Set(dimensions);
  const used = new Set<PlotGroupBy>();
  const take = (candidate: PlotGroupBy | undefined): PlotGroupBy | null => {
    if (!candidate || !valid.has(candidate) || used.has(candidate)) return null;
    used.add(candidate);
    return candidate;
  };
  const takeFirstRemaining = (): PlotGroupBy => {
    const next = dimensions.find((d) => !used.has(d));
    if (!next) {
      throw new Error("Expected at least two distinct facet dimensions");
    }
    used.add(next);
    return next;
  };

  const requestedColor = take(state?.color);
  const requestedPanel = take(state?.panel);
  const requestedChoice = dimensions.length === 3 ? take(state?.choice) : null;

  const color = requestedColor ?? takeFirstRemaining();
  const panel = requestedPanel ?? takeFirstRemaining();
  const choice =
    dimensions.length === 3 ? (requestedChoice ?? takeFirstRemaining()) : null;

  return { color, panel, choice };
}

/** Swap color and panel roles while preserving the 3rd dimension choice and display mode. */
export function swapFacetColorAndPanel(
  roles: FacetRoles,
  state?: PlotFacetState,
): PlotFacetState {
  return {
    ...state,
    raw: false,
    color: roles.panel,
    panel: roles.color,
    ...(roles.choice ? { choice: roles.choice } : {}),
  };
}

/**
 * Assign `targetDim` to `role`, swapping it with whichever role currently holds
 * `targetDim`. Clears `choiceKey` whenever the `choice` dimension changes.
 */
export function assignFacetRole(
  roles: FacetRoles,
  role: "color" | "panel" | "choice",
  targetDim: PlotGroupBy,
  state?: PlotFacetState,
): PlotFacetState {
  if (roles[role] === targetDim) {
    return {
      ...state,
      raw: false,
      color: roles.color,
      panel: roles.panel,
      ...(roles.choice ? { choice: roles.choice } : {}),
    };
  }

  let nextColor = roles.color;
  let nextPanel = roles.panel;
  let nextChoice = roles.choice;

  if (role === "color") {
    if (roles.panel === targetDim) nextPanel = roles.color;
    else if (roles.choice === targetDim) nextChoice = roles.color;
    nextColor = targetDim;
  } else if (role === "panel") {
    if (roles.color === targetDim) nextColor = roles.panel;
    else if (roles.choice === targetDim) nextChoice = roles.panel;
    nextPanel = targetDim;
  } else if (role === "choice" && roles.choice !== null) {
    if (roles.color === targetDim) nextColor = roles.choice;
    else if (roles.panel === targetDim) nextPanel = roles.choice;
    nextChoice = targetDim;
  }

  const choiceChanged = nextChoice !== roles.choice;
  return {
    ...state,
    raw: false,
    color: nextColor,
    panel: nextPanel,
    ...(nextChoice ? { choice: nextChoice } : {}),
    choiceKey: choiceChanged ? undefined : state?.choiceKey,
  };
}

function buildDensityCueMessage(input: {
  panelDim: PlotGroupBy;
  colorDim: PlotGroupBy;
  shownPaneCount: number;
  totalPaneCount: number;
  hiddenPaneCount: number;
  shownColorCount: number;
  totalColorCount: number;
  hiddenColorCount: number;
  shownSeriesCount: number;
  totalSliceSeriesCount: number;
}): string | null {
  const {
    panelDim,
    colorDim,
    shownPaneCount,
    totalPaneCount,
    hiddenPaneCount,
    shownColorCount,
    totalColorCount,
    hiddenColorCount,
    shownSeriesCount,
    totalSliceSeriesCount,
  } = input;
  if (hiddenPaneCount === 0 && hiddenColorCount === 0) return null;

  const panelName = facetDimensionLabel(panelDim);
  const colorName = facetDimensionLabel(colorDim);
  const parts: string[] = [];
  if (hiddenPaneCount > 0) {
    parts.push(
      `${formatCount(shownPaneCount)} of ${formatCount(totalPaneCount)} ${panelName} panes`,
    );
  }
  if (hiddenColorCount > 0) {
    parts.push(
      `${formatCount(shownColorCount)} of ${formatCount(totalColorCount)} ${colorName} categories`,
    );
  }
  const seriesDetail =
    shownSeriesCount < totalSliceSeriesCount
      ? ` (${formatCount(shownSeriesCount)} of ${formatCount(totalSliceSeriesCount)} series)`
      : "";

  return `Showing ${parts.join(" and ")}${seriesDetail}. Open Pivot or Rows for the full exact breakdown.`;
}

function mapDisplayModeToCanvas(displayMode: PlotFacetDisplayMode): {
  canvasLayout: PlotLayoutMode;
  canvasBreakdownMode: BreakdownDisplayMode | undefined;
} {
  switch (displayMode) {
    case "volume":
      return { canvasLayout: "breakdown", canvasBreakdownMode: "amount" };
    case "share":
      return { canvasLayout: "breakdown", canvasBreakdownMode: "percent" };
    case "separate":
      return { canvasLayout: "lanes", canvasBreakdownMode: undefined };
    case "overlay":
      return { canvasLayout: "overlay", canvasBreakdownMode: undefined };
  }
}

export interface ResolveFacetPlanOptions {
  maxPanes?: number;
  maxColors?: number;
  negativeKeys?: readonly string[];
}

/**
 * Build the complete guided facet plan from a multi-dimensional `PlotQueryOutput`.
 *
 * Guarantees:
 * - Never includes `role: "rollup"` alongside leaf series (no double counting).
 * - Never fabricates client-side sums/averages across dimensions (no invented aggregates).
 * - Preserves original series IDs, full `path`, and `drill` targets.
 * - Assigns one shared color key & rank per color category across all panes.
 * - Explicitly labels remainder (`Other`) and missing (`FILTER_NONE`) categories.
 * - Caps visual density with exact ledger counts.
 */
export function resolveFacetPlan(
  data: PlotQueryOutput,
  state?: PlotFacetState,
  options?: ResolveFacetPlanOptions,
): ResolvedFacetPlan {
  const maxPanes = options?.maxPanes ?? MAX_FACET_PANES;
  const maxColors = options?.maxColors ?? MAX_FACET_COLORS;

  const dimensions = extractFacetDimensions(data);
  if (dimensions.length < 2) {
    return {
      eligible: false,
      reason:
        "Guided facets require a single-measure query with 2 or 3 path dimensions.",
    };
  }

  const leaves = data.series.filter((s) => s.role !== "rollup");
  const rollups = data.series.filter((s) => s.role === "rollup");
  const originalSeriesById = new Map<string, PlotSeriesOut>(
    data.series.map((s) => [s.id, s]),
  );

  const roles = resolveFacetRoles(dimensions, state);

  // Step 1: Resolve 3rd dimension choice (if 3D).
  let choiceOptions: FacetChoiceOption[] = [];
  let activeChoiceKey: string | null = null;
  let activeChoiceLabel: string | null = null;
  let sliceSeries: PlotSeriesOut[] = leaves;

  if (roles.choice !== null) {
    const choiceDim = roles.choice;
    const byChoice = new Map<
      string,
      {
        key: string;
        label: string;
        kind: FacetCategoryKind;
        score: number;
        series: PlotSeriesOut[];
      }
    >();

    for (const s of leaves) {
      const cat = resolveCategoryForDimension(s, choiceDim);
      const existing = byChoice.get(cat.key);
      const mag = seriesMagnitudeForOrdering(s);
      if (existing) {
        existing.score += mag;
        existing.series.push(s);
      } else {
        byChoice.set(cat.key, {
          key: cat.key,
          label: cat.label,
          kind: cat.kind,
          score: mag,
          series: [s],
        });
      }
    }

    const sortedChoices = [...byChoice.values()].sort(
      (a, b) =>
        kindSortOrder(a.kind) - kindSortOrder(b.kind) ||
        b.score - a.score ||
        a.key.localeCompare(b.key),
    );

    choiceOptions = sortedChoices.map((c) => ({
      key: c.key,
      label: c.label,
      kind: c.kind,
      seriesCount: c.series.length,
    }));

    const selected =
      (state?.choiceKey
        ? sortedChoices.find((c) => c.key === state.choiceKey)
        : undefined) ?? sortedChoices[0];

    if (selected) {
      activeChoiceKey = selected.key;
      activeChoiceLabel = selected.label;
      sliceSeries = selected.series;
    } else {
      sliceSeries = [];
    }
  }

  // Step 2: Collect color categories and panel groups across the active slice.
  const colorBuckets = new Map<
    string,
    {
      key: string;
      label: string;
      kind: FacetCategoryKind;
      score: number;
      semanticTone: PlotSeriesOut["semanticTone"];
    }
  >();
  const panelBuckets = new Map<
    string,
    {
      key: string;
      label: string;
      kind: FacetCategoryKind;
      score: number;
      entries: Array<{
        original: PlotSeriesOut;
        colorKey: string;
      }>;
    }
  >();

  for (const s of sliceSeries) {
    const colorCat = resolveCategoryForDimension(s, roles.color);
    const panelCat = resolveCategoryForDimension(s, roles.panel);
    const mag = seriesMagnitudeForOrdering(s);

    const existingColor = colorBuckets.get(colorCat.key);
    if (existingColor) {
      existingColor.score += mag;
    } else {
      colorBuckets.set(colorCat.key, {
        key: colorCat.key,
        label: colorCat.label,
        kind: colorCat.kind,
        score: mag,
        semanticTone: s.semanticTone,
      });
    }

    const existingPanel = panelBuckets.get(panelCat.key);
    if (existingPanel) {
      existingPanel.score += mag;
      existingPanel.entries.push({ original: s, colorKey: colorCat.key });
    } else {
      panelBuckets.set(panelCat.key, {
        key: panelCat.key,
        label: panelCat.label,
        kind: panelCat.kind,
        score: mag,
        entries: [{ original: s, colorKey: colorCat.key }],
      });
    }
  }

  // Deterministic color ordering & shared ranks across every pane.
  const sortedColors = [...colorBuckets.values()].sort(
    (a, b) =>
      kindSortOrder(a.kind) - kindSortOrder(b.kind) ||
      b.score - a.score ||
      a.key.localeCompare(b.key),
  );
  let nextNamedRank = 0;
  const allColors: FacetColorCategory[] = sortedColors.map((c) => {
    const role: PlotSeriesOut["role"] =
      c.kind === "other"
        ? "other"
        : c.kind === "missing"
          ? "unresolved"
          : "named";
    const colorRank = c.kind === "named" ? nextNamedRank++ : 0;
    return {
      colorKey: `${roles.color}:${c.key}`,
      key: c.key,
      label: c.label,
      kind: c.kind,
      colorRank,
      role,
      semanticTone: c.kind === "named" ? c.semanticTone : null,
    };
  });

  const visibleColors = allColors.slice(0, maxColors);
  const visibleColorByKey = new Map(visibleColors.map((c) => [c.key, c]));
  const colorOrderByKey = new Map(visibleColors.map((c, idx) => [c.key, idx]));

  // Deterministic panel ordering & density cap.
  const sortedPanels = [...panelBuckets.values()].sort(
    (a, b) =>
      kindSortOrder(a.kind) - kindSortOrder(b.kind) ||
      b.score - a.score ||
      a.key.localeCompare(b.key),
  );

  // Filter out panes that would have 0 visible series after color capping.
  const populatedPanels = sortedPanels.filter((panel) =>
    panel.entries.some((e) => visibleColorByKey.has(e.colorKey)),
  );
  const visiblePanelBuckets = populatedPanels.slice(0, maxPanes);

  const hiddenColorCount = Math.max(0, allColors.length - visibleColors.length);
  const hiddenPaneCount = Math.max(
    0,
    sortedPanels.length - visiblePanelBuckets.length,
  );

  // Step 3: Build pane-scoped `PlotQueryOutput` preserving original IDs, paths & drills.
  const panes: FacetPane[] = visiblePanelBuckets.map((panel) => {
    const keptEntries = panel.entries
      .filter((entry) => visibleColorByKey.has(entry.colorKey))
      .sort(
        (a, b) =>
          (colorOrderByKey.get(a.colorKey) ?? 0) -
            (colorOrderByKey.get(b.colorKey) ?? 0) ||
          a.original.id.localeCompare(b.original.id),
      );

    const displaySeries: PlotSeriesOut[] = [];
    const colorKeys: string[] = [];

    for (const entry of keptEntries) {
      const colorMeta = visibleColorByKey.get(entry.colorKey)!;
      displaySeries.push({
        ...entry.original,
        // Keep `id`, `path`, `drill`, `values`, `total`, `meta` untouched;
        // unify `rank`/`role`/`label` so color keys match identically across panes.
        label: colorMeta.label,
        breakdownLabel: colorMeta.label,
        role: colorMeta.role,
        rank: colorMeta.colorRank,
        semanticTone: colorMeta.semanticTone,
      });
      colorKeys.push(colorMeta.colorKey);
    }

    // Attach an exact server-provided prefix rollup ONLY when 2D, uncapped,
    // and the server emitted an exact 1-segment rollup for this panel key.
    let exactPaneRollup: PlotSeriesOut | null = null;
    if (roles.choice === null && hiddenColorCount === 0) {
      const matched = rollups.find(
        (r) =>
          r.path?.length === 1 &&
          r.path[0]?.dimension === roles.panel &&
          r.path[0]?.key === panel.key,
      );
      if (matched) {
        // Strip `path` on the pane-scoped rollup copy so `PlotCanvas`'s
        // `splitRollupSeries` treats it as the pane's card-level rollup.
        exactPaneRollup = { ...matched, path: undefined };
      }
    }

    const paneData: PlotQueryOutput = {
      ...data,
      series: exactPaneRollup
        ? [...displaySeries, exactPaneRollup]
        : displaySeries,
      // Formulas belong to the top-level query, not individual facet panes.
      formulas: undefined,
    };

    return {
      key: panel.key,
      label: panel.label,
      kind: panel.kind,
      data: paneData,
      series: displaySeries,
      colorKeys,
    };
  });

  // Step 4: Determine meaningful display modes.
  const visiblePlottedSeries = panes.flatMap((p) => p.series);
  const negativeKeySet = options?.negativeKeys?.length
    ? new Set(options.negativeKeys)
    : undefined;

  const allAdditive =
    visiblePlottedSeries.length > 0 &&
    visiblePlottedSeries.every((s) => s.additive);
  const hasCumulative = visiblePlottedSeries.some(
    (s) => PLOT_METRIC_BY_ID.get(s.metric)?.cumulative === true,
  );
  const hasMultipleColors = visibleColors.length >= 2;

  const canVolume = allAdditive && !hasCumulative;
  // 100% share is only honest when values are additive, nonnegative, multi-category,
  // and no color categories were dropped by visual density capping.
  const canShare =
    canVolume &&
    hasMultipleColors &&
    hiddenColorCount === 0 &&
    canUseShareLayout(visiblePlottedSeries, negativeKeySet);
  const canSeparate = hasMultipleColors;

  const availableDisplayModes: PlotFacetDisplayMode[] = canVolume
    ? [
        "volume",
        ...(canShare ? (["share"] as const) : []),
        "overlay",
        ...(canSeparate ? (["separate"] as const) : []),
      ]
    : ["overlay", ...(canSeparate ? (["separate"] as const) : [])];

  const firstSeries = visiblePlottedSeries[0];
  const defaultDisplayMode: PlotFacetDisplayMode =
    canVolume && firstSeries && isBarSeriesForPlot(firstSeries)
      ? "volume"
      : "overlay";

  const displayMode: PlotFacetDisplayMode =
    state?.display && availableDisplayModes.includes(state.display)
      ? state.display
      : defaultDisplayMode;

  const { canvasLayout, canvasBreakdownMode } =
    mapDisplayModeToCanvas(displayMode);

  const shownSeriesCount = visiblePlottedSeries.length;
  const totalSliceSeriesCount = sliceSeries.length;
  const hiddenSeriesCount = Math.max(
    0,
    totalSliceSeriesCount - shownSeriesCount,
  );

  const density: FacetDensityCue = {
    isCapped: hiddenPaneCount > 0 || hiddenColorCount > 0,
    shownPaneCount: panes.length,
    totalPaneCount: sortedPanels.length,
    hiddenPaneCount,
    shownColorCount: visibleColors.length,
    totalColorCount: allColors.length,
    hiddenColorCount,
    shownSeriesCount,
    totalSliceSeriesCount,
    hiddenSeriesCount,
    message: buildDensityCueMessage({
      panelDim: roles.panel,
      colorDim: roles.color,
      shownPaneCount: panes.length,
      totalPaneCount: sortedPanels.length,
      hiddenPaneCount,
      shownColorCount: visibleColors.length,
      totalColorCount: allColors.length,
      hiddenColorCount,
      shownSeriesCount,
      totalSliceSeriesCount,
    }),
  };

  return {
    eligible: true,
    dimensions,
    roles,
    choiceOptions,
    activeChoiceKey,
    activeChoiceLabel,
    availableDisplayModes,
    displayMode,
    canvasLayout,
    canvasBreakdownMode,
    colors: visibleColors,
    panes,
    density,
    originalSeriesById,
  };
}
