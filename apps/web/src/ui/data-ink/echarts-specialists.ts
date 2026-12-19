import * as echarts from "echarts/core";
import type { EChartsCoreOption } from "echarts/core";

export type EChartSpecialistKey =
  | "boxplot"
  | "calendar"
  | "custom"
  | "graphic"
  | "heatmap"
  | "labelLayout"
  | "legend"
  | "pie"
  | "sankey"
  | "sunburst"
  | "svg"
  | "tree"
  | "treemap"
  | "visualMap";

const ALL_SPECIALIST_KEYS = [
  "boxplot",
  "calendar",
  "custom",
  "graphic",
  "heatmap",
  "labelLayout",
  "legend",
  "pie",
  "sankey",
  "sunburst",
  "svg",
  "tree",
  "treemap",
  "visualMap",
] as const satisfies readonly EChartSpecialistKey[];

/**
 * Snapshot which specialist keys are already registered in `loader`.
 * ECharts snapshots `dataProcessorFuncs` and `visualFuncs` inside `new Scheduler`
 * at `echarts.init()` time, so an instance can only safely render specialist
 * options whose modules were already registered before that instance was created.
 */
export function snapshotLoadedSpecialists(
  loader: EChartSpecialistLoader,
): ReadonlySet<EChartSpecialistKey> {
  const loaded = new Set<EChartSpecialistKey>();
  for (const key of ALL_SPECIALIST_KEYS) {
    if (loader.hasLoaded([key])) {
      loaded.add(key);
    }
  }
  return loaded;
}

export type EChartsExtension = Parameters<typeof echarts.use>[0];

export interface EChartSpecialistLoader {
  hasLoaded(keys: readonly EChartSpecialistKey[]): boolean;
  load(keys: readonly EChartSpecialistKey[]): Promise<void>;
}

const SPECIALIST_SERIES_TYPES: ReadonlySet<string> =
  new Set<EChartSpecialistKey>([
    "boxplot",
    "custom",
    "heatmap",
    "pie",
    "sankey",
    "sunburst",
    "tree",
    "treemap",
  ]);

const SPECIALIST_COMPONENT_KEYS = [
  "calendar",
  "graphic",
  "legend",
  "visualMap",
  "labelLayout",
] as const satisfies readonly EChartSpecialistKey[];

function hasOptionEntry(value: unknown): boolean {
  if (value == null || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function collectOptionSpecialists(
  raw: unknown,
  found: Set<EChartSpecialistKey>,
): void {
  if (!raw || typeof raw !== "object") return;
  const opt = raw as Record<string, unknown>;

  for (const key of SPECIALIST_COMPONENT_KEYS) {
    if (hasOptionEntry(opt[key])) {
      found.add(key);
    }
  }

  const series = opt.series;
  const seriesList = Array.isArray(series)
    ? series
    : series && typeof series === "object"
      ? [series]
      : [];

  for (const item of seriesList) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.type === "string" &&
      SPECIALIST_SERIES_TYPES.has(entry.type)
    ) {
      found.add(entry.type as EChartSpecialistKey);
    }
    if (hasOptionEntry(entry.labelLayout)) {
      found.add("labelLayout");
    }
  }

  if (opt.baseOption && typeof opt.baseOption === "object") {
    collectOptionSpecialists(opt.baseOption, found);
  }
  if (Array.isArray(opt.options)) {
    for (const sub of opt.options) {
      collectOptionSpecialists(sub, found);
    }
  }
}

/**
 * Inspect an ECharts option and renderer flags to determine which lazy
 * specialist modules must be registered before `init` / `setOption`.
 * Common Canvas charts (`line`, `bar`, `scatter` + core components) return `[]`.
 */
export function detectEChartSpecialists(
  option: EChartsCoreOption | null | undefined,
  {
    renderer = "canvas",
  }: {
    renderer?: "canvas" | "svg";
  } = {},
): EChartSpecialistKey[] {
  const found = new Set<EChartSpecialistKey>();
  if (renderer === "svg") {
    found.add("svg");
  }
  collectOptionSpecialists(option, found);
  return [...found];
}

export type SpecialistImportMap = Record<
  EChartSpecialistKey,
  () => Promise<EChartsExtension>
>;

/**
 * Build a deduplicating, failure-resilient specialist loader.
 * Already-registered modules short-circuit synchronously via `hasLoaded`.
 * Concurrent requests for the same key share one in-flight promise, and
 * failed loads are evicted from the in-flight map so later retries succeed.
 */
export function createEChartSpecialistLoader(
  loaders: SpecialistImportMap,
  register: (ext: EChartsExtension) => void = echarts.use,
): EChartSpecialistLoader {
  const loaded = new Set<EChartSpecialistKey>();
  const inFlight = new Map<EChartSpecialistKey, Promise<void>>();

  return {
    hasLoaded(keys) {
      for (const key of keys) {
        if (!loaded.has(key)) return false;
      }
      return true;
    },
    load(keys) {
      const uniqueMissing: EChartSpecialistKey[] = [];
      for (const key of keys) {
        if (!loaded.has(key) && !uniqueMissing.includes(key)) {
          uniqueMissing.push(key);
        }
      }
      if (uniqueMissing.length === 0) {
        return Promise.resolve();
      }
      return Promise.all(
        uniqueMissing.map((key) => {
          const existing = inFlight.get(key);
          if (existing) return existing;
          const pending = loaders[key]()
            .then((ext) => {
              register(ext);
              loaded.add(key);
            })
            .finally(() => {
              inFlight.delete(key);
            });
          inFlight.set(key, pending);
          return pending;
        }),
      ).then(() => undefined);
    },
  };
}

const DEFAULT_SPECIALIST_IMPORTS: SpecialistImportMap = {
  boxplot: () =>
    import("./echarts-specialist-boxplot").then((m) => m.BoxplotChart),
  calendar: () =>
    import("./echarts-specialist-heatmap").then((m) => m.CalendarComponent),
  custom: () =>
    import("./echarts-specialist-custom").then((m) => m.CustomChart),
  graphic: () =>
    import("./echarts-specialist-pie").then((m) => m.GraphicComponent),
  heatmap: () =>
    import("./echarts-specialist-heatmap").then((m) => m.HeatmapChart),
  labelLayout: () =>
    import("./echarts-specialist-extras").then((m) => m.LabelLayout),
  legend: () =>
    import("./echarts-specialist-extras").then((m) => m.LegendComponent),
  pie: () => import("./echarts-specialist-pie").then((m) => m.PieChart),
  sankey: () =>
    import("./echarts-specialist-sankey").then((m) => m.SankeyChart),
  sunburst: () =>
    import("./echarts-specialist-hierarchy").then((m) => m.SunburstChart),
  svg: () => import("./echarts-specialist-svg").then((m) => m.SVGRenderer),
  tree: () => import("./echarts-specialist-hierarchy").then((m) => m.TreeChart),
  treemap: () =>
    import("./echarts-specialist-hierarchy").then((m) => m.TreemapChart),
  visualMap: () =>
    import("./echarts-specialist-heatmap").then((m) => m.VisualMapComponent),
};

export const defaultEChartSpecialistLoader = createEChartSpecialistLoader(
  DEFAULT_SPECIALIST_IMPORTS,
);
