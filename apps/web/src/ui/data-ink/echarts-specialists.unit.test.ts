import { describe, expect, it, vi } from "vite-plus/test";

import {
  createEChartSpecialistLoader,
  defaultEChartSpecialistLoader,
  detectEChartSpecialists,
  snapshotLoadedSpecialists,
  type EChartSpecialistKey,
  type EChartsExtension,
  type SpecialistImportMap,
} from "./echarts-specialists";

function createDeferred<T>() {
  let resolveDeferred!: (value: T) => void;
  let rejectDeferred!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveDeferred = resolve;
    rejectDeferred = reject;
  });
  return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

describe("detectEChartSpecialists", () => {
  it("returns an empty list for common canvas charts", () => {
    expect(
      detectEChartSpecialists({
        grid: { top: 8, bottom: 24 },
        tooltip: { trigger: "axis" },
        axisPointer: { type: "line" },
        dataZoom: [{ type: "inside" }],
        xAxis: { type: "category", data: ["A", "B"] },
        yAxis: { type: "value" },
        series: [
          { type: "line", data: [1, 2], markLine: { data: [] } },
          { type: "bar", data: [3, 4], markArea: { data: [] } },
          { type: "scatter", data: [[0, 1]], markPoint: { data: [] } },
        ],
      }),
    ).toEqual([]);
  });

  it("detects specialist series types, components, labelLayout and the SVG renderer", () => {
    expect(
      detectEChartSpecialists({
        visualMap: { min: 0, max: 10 },
        series: [{ type: "heatmap", data: [[0, 0, 5]] }],
      }).sort(),
    ).toEqual(["heatmap", "visualMap"]);

    expect(
      detectEChartSpecialists({
        series: { type: "boxplot", data: [[1, 2, 3, 4, 5]] },
      }),
    ).toEqual(["boxplot"]);

    expect(
      detectEChartSpecialists(
        {
          calendar: { range: "2026" },
          graphic: [{ type: "text", style: { text: "Total" } }],
          legend: { show: true },
          series: [
            { type: "pie", data: [] },
            { type: "sankey", data: [] },
            { type: "sunburst", data: [] },
            { type: "tree", data: [] },
            { type: "treemap", data: [] },
            { type: "custom", data: [] },
            { type: "line", labelLayout: { moveOverlap: "shiftY" }, data: [] },
          ],
        },
        { renderer: "svg" },
      ).sort(),
    ).toEqual([
      "calendar",
      "custom",
      "graphic",
      "labelLayout",
      "legend",
      "pie",
      "sankey",
      "sunburst",
      "svg",
      "tree",
      "treemap",
    ]);
  });

  it("ignores null, false, and empty array component entries", () => {
    expect(
      detectEChartSpecialists({
        calendar: undefined,
        graphic: [],
        legend: false,
        toolbox: { show: false },
        visualMap: [],
        series: [{ type: "line", labelLayout: false, data: [1, 2] }],
      }),
    ).toEqual([]);
  });
});

describe("createEChartSpecialistLoader", () => {
  it("deduplicates concurrent loads, caches loaded keys, and retries after failures", async () => {
    const heatmapDeferred = createDeferred<EChartsExtension>();
    let boxplotAttempts = 0;
    const boxplotSpy = vi.fn(async () => {
      boxplotAttempts += 1;
      if (boxplotAttempts === 1) {
        throw new Error("chunk 404");
      }
      return { id: "boxplot-ext" } as unknown as EChartsExtension;
    });
    const heatmapSpy = vi.fn(() => heatmapDeferred.promise);
    const register = vi.fn();

    const loaders = {
      heatmap: heatmapSpy,
      boxplot: boxplotSpy,
    } as unknown as SpecialistImportMap;

    const loader = createEChartSpecialistLoader(loaders, register);

    expect(loader.hasLoaded(["heatmap"])).toBe(false);

    // Two concurrent requests for heatmap share one in-flight load.
    const p1 = loader.load(["heatmap"]);
    const p2 = loader.load(["heatmap", "heatmap"]);
    expect(heatmapSpy).toHaveBeenCalledTimes(1);

    const ext = { id: "heatmap-ext" } as unknown as EChartsExtension;
    heatmapDeferred.resolve(ext);
    await Promise.all([p1, p2]);

    expect(loader.hasLoaded(["heatmap"])).toBe(true);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(ext);

    // Already loaded key short-circuits without invoking loader again.
    await loader.load(["heatmap"]);
    expect(heatmapSpy).toHaveBeenCalledTimes(1);

    // First boxplot load fails and is evicted from in-flight cache.
    await expect(loader.load(["boxplot"])).rejects.toThrow("chunk 404");
    expect(loader.hasLoaded(["boxplot"])).toBe(false);

    // Retry succeeds and registers boxplot while skipping already-loaded heatmap.
    await loader.load(["heatmap", "boxplot"]);
    expect(heatmapSpy).toHaveBeenCalledTimes(1);
    expect(boxplotSpy).toHaveBeenCalledTimes(2);
    expect(loader.hasLoaded(["heatmap", "boxplot"])).toBe(true);
    expect(register).toHaveBeenCalledTimes(2);
    expect([...snapshotLoadedSpecialists(loader)].sort()).toEqual([
      "boxplot",
      "heatmap",
    ]);
  });
});

describe("defaultEChartSpecialistLoader", () => {
  it("resolves and registers real specialist chunks on demand", async () => {
    const keys: EChartSpecialistKey[] = [
      "heatmap",
      "visualMap",
      "boxplot",
      "custom",
      "pie",
      "sankey",
      "treemap",
      "svg",
      "labelLayout",
    ];
    await defaultEChartSpecialistLoader.load(keys);
    expect(defaultEChartSpecialistLoader.hasLoaded(keys)).toBe(true);
  });
});
