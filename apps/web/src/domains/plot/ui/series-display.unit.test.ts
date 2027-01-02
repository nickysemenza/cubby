import { describe, expect, it } from "vite-plus/test";

import { series as makeSeries } from "./plot-readout.fixtures";
import {
  countSeriesDisplayOverrides,
  resetSeriesDisplayEntry,
  resolveSeriesDisplay,
  seriesDisplaySchema,
  updateSeriesDisplayEntry,
  type SeriesDisplay,
} from "./series-display";

describe("seriesDisplaySchema and state helpers", () => {
  it("parses valid per-requestId overrides and rejects invalid values or empty keys", () => {
    const parsed = seriesDisplaySchema.parse({
      req_weight: {
        trendline: "linear",
        gapMode: "bridge_single",
        scaleMode: "focus",
        showCompare: false,
      },
      req_steps: {
        scaleMode: "log",
      },
    });
    expect(parsed.req_weight?.trendline).toBe("linear");
    expect(parsed.req_weight?.showCompare).toBe(false);
    expect(parsed.req_steps?.scaleMode).toBe("log");

    expect(
      seriesDisplaySchema.safeParse({
        "": { scaleMode: "log" },
      }).success,
    ).toBe(false);

    expect(
      seriesDisplaySchema.safeParse({
        req_weight: { scaleMode: "symlog" },
      }).success,
    ).toBe(false);
  });

  it("merges updates, prunes empty entries on revert to inherit, and preserves siblings", () => {
    const initial: SeriesDisplay = {
      r0: { trendline: "rolling" },
      r1: { scaleMode: "log" },
    };

    const updated = updateSeriesDisplayEntry(initial, "r0", {
      gapMode: "bridge_single",
    });
    expect(updated).toEqual({
      r0: { trendline: "rolling", gapMode: "bridge_single" },
      r1: { scaleMode: "log" },
    });
    expect(countSeriesDisplayOverrides(updated.r0)).toBe(2);

    const revertedField = updateSeriesDisplayEntry(updated, "r0", {
      trendline: undefined,
    });
    expect(revertedField.r0).toEqual({ gapMode: "bridge_single" });

    const pruned = updateSeriesDisplayEntry(revertedField, "r0", {
      gapMode: undefined,
    });
    expect(pruned).toEqual({ r1: { scaleMode: "log" } });
    expect("r0" in pruned).toBe(false);

    const cleared = resetSeriesDisplayEntry(pruned, "r1");
    expect(cleared).toEqual({});
  });
});

describe("resolveSeriesDisplay", () => {
  const basePanel = {
    trendline: "rolling" as const,
    gapMode: "open" as const,
    scaleMode: "auto" as const,
    compareMode: "previous_period" as const,
  };

  it("inherits panel settings by default when no override exists for requestId", () => {
    const s = makeSeries({
      id: "s0",
      requestId: "r0",
      metric: "coaching.scale_weight",
      missingPolicy: "gap",
      additive: false,
      aggregation: "avg",
      compareValues: [165, 166, 167],
    });
    const resolved = resolveSeriesDisplay({
      series: s,
      display: undefined,
      panel: basePanel,
      layout: "lanes",
      useBar: false,
      sharedOverlayAxis: false,
    });

    expect(resolved.trendline).toBe("rolling");
    expect(resolved.gapMode).toBe("open");
    expect(resolved.effectiveScaleMode).toBe("auto");
    expect(resolved.showCompare).toBe(true);
    expect(resolved.notices).toEqual([]);
  });

  it("applies per-series overrides independently in synced lanes", () => {
    const s = makeSeries({
      id: "s0",
      requestId: "r0",
      metric: "coaching.scale_weight",
      missingPolicy: "gap",
      additive: false,
      aggregation: "avg",
      compareValues: [165, 166, 167],
    });
    const resolved = resolveSeriesDisplay({
      series: s,
      display: {
        r0: {
          trendline: "linear",
          gapMode: "bridge_single",
          scaleMode: "log",
          showCompare: false,
        },
      },
      panel: basePanel,
      layout: "lanes",
      useBar: false,
      sharedOverlayAxis: false,
    });

    expect(resolved.trendline).toBe("linear");
    expect(resolved.gapMode).toBe("bridge_single");
    expect(resolved.effectiveScaleMode).toBe("log");
    expect(resolved.showCompare).toBe(false);
    expect(resolved.notices).toEqual([]);
  });

  it("flags per-series scale as incompatible in multi-series overlays and falls back to panel scale", () => {
    const s = makeSeries({
      id: "s0",
      requestId: "r0",
      metric: "coaching.scale_weight",
      missingPolicy: "gap",
      additive: false,
    });
    const resolved = resolveSeriesDisplay({
      series: s,
      display: { r0: { scaleMode: "log" } },
      panel: { ...basePanel, scaleMode: "linear" },
      layout: "overlay",
      useBar: false,
      sharedOverlayAxis: true,
    });

    expect(resolved.effectiveScaleMode).toBe("linear");
    expect(resolved.scaleIncompatibleReason).toContain("synced lanes");
    expect(resolved.notices).toContain(resolved.scaleIncompatibleReason);
  });

  it("flags unavailable comparison baseline when showCompare is forced on without panel compare or baseline values", () => {
    const sNoBaseline = makeSeries({
      id: "s0",
      requestId: "r0",
      compareValues: null,
    });

    const panelOff = resolveSeriesDisplay({
      series: sNoBaseline,
      display: { r0: { showCompare: true } },
      panel: { ...basePanel, compareMode: "none" },
      layout: "lanes",
      useBar: false,
      sharedOverlayAxis: false,
    });
    expect(panelOff.showCompare).toBe(false);
    expect(panelOff.compareUnavailableReason).toContain(
      "enable Compare on the panel",
    );

    const missingValues = resolveSeriesDisplay({
      series: sNoBaseline,
      display: { r0: { showCompare: true } },
      panel: basePanel,
      layout: "lanes",
      useBar: false,
      sharedOverlayAxis: false,
    });
    expect(missingValues.showCompare).toBe(false);
    expect(missingValues.compareUnavailableReason).toContain(
      "Comparison baseline unavailable",
    );
  });

  it("guards against double smoothing modeled trends and bridging bars", () => {
    const modeled = makeSeries({
      id: "trend",
      requestId: "r_trend",
      metric: "coaching.trend_weight",
      missingPolicy: "zero",
      additive: false,
    });
    const resolved = resolveSeriesDisplay({
      series: modeled,
      display: {
        r_trend: { trendline: "rolling", gapMode: "bridge_single" },
      },
      panel: basePanel,
      layout: "lanes",
      useBar: true,
      sharedOverlayAxis: false,
    });

    expect(resolved.trendline).toBe("none");
    expect(resolved.gapMode).toBe("open");
    expect(resolved.trendlineIncompatibleReason).toContain("modeled trend");
    expect(resolved.gapIncompatibleReason).toContain("bar series");
  });

  it("resets inherited panel trendline on non-lane layouts and reports modeled-trend notices", () => {
    const scaleWeight = makeSeries({
      id: "scale",
      requestId: "r_scale",
      metric: "coaching.scale_weight",
      missingPolicy: "gap",
      additive: false,
    });
    const nonLane = resolveSeriesDisplay({
      series: scaleWeight,
      display: undefined,
      panel: { ...basePanel, trendline: "rolling" },
      layout: "normalized",
      useBar: false,
      sharedOverlayAxis: false,
    });
    expect(nonLane.trendline).toBe("none");
    expect(nonLane.trendlineIncompatibleReason).toContain(
      "synced lanes or overlay",
    );
    expect(nonLane.notices).toContain(nonLane.trendlineIncompatibleReason);

    const modeled = makeSeries({
      id: "trend",
      requestId: "r_trend",
      metric: "coaching.trend_weight",
      missingPolicy: "zero",
      additive: false,
    });
    const inheritedModeled = resolveSeriesDisplay({
      series: modeled,
      display: undefined,
      panel: { ...basePanel, trendline: "rolling" },
      layout: "lanes",
      useBar: false,
      sharedOverlayAxis: false,
    });
    expect(inheritedModeled.trendline).toBe("none");
    expect(inheritedModeled.trendlineIncompatibleReason).toContain(
      "modeled trend",
    );
    expect(inheritedModeled.notices).toContain(
      inheritedModeled.trendlineIncompatibleReason,
    );

    const optedOut = resolveSeriesDisplay({
      series: modeled,
      display: { r_trend: { trendline: "none" } },
      panel: { ...basePanel, trendline: "rolling" },
      layout: "normalized",
      useBar: false,
      sharedOverlayAxis: false,
    });
    expect(optedOut.trendline).toBe("none");
    expect(optedOut.trendlineIncompatibleReason).toBeNull();
    expect(optedOut.notices).toEqual([]);
  });
});
