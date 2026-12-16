import { PLOT_METRICS, type PlotUnit } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { plotUnitLabel } from "./plot-format";
import { PLOT_DOMAIN_ICONS, PLOT_METRIC_ICONS } from "./plot-icons";

describe("plot icon & unit presentation", () => {
  it("provides a semantic icon for every declared plot metric and domain", () => {
    for (const metric of PLOT_METRICS) {
      expect(PLOT_METRIC_ICONS[metric.id]).toBeDefined();
      expect(PLOT_DOMAIN_ICONS[metric.domain]).toBeDefined();
    }
  });

  it("formats every plot unit into a human-readable short label without raw enum tokens", () => {
    const expected: Record<PlotUnit, string> = {
      currency_cents: "$",
      usd: "$",
      count: "count",
      hours: "h",
      minutes: "min",
      kcal: "kcal",
      kilograms: "kg",
      grams: "g",
      bpm: "bpm",
      ms: "ms",
      steps: "steps",
      percent: "%",
    };
    for (const [unit, label] of Object.entries(expected)) {
      expect(plotUnitLabel(unit as PlotUnit)).toBe(label);
    }
  });
});
