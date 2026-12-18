import {
  PLOT_METRICS,
  plotMetricIdSchema,
  type PlotUnit,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { plotCsvUnitLabel, plotUnitLabel } from "./plot-format";
import { PLOT_DOMAIN_ICONS, PLOT_METRIC_ICONS } from "./plot-icons";

describe("plot icon & unit presentation", () => {
  it("provides a semantic icon for every declared plot metric and domain", () => {
    for (const metric of PLOT_METRICS) {
      expect(PLOT_METRIC_ICONS[metric.id]).toBeDefined();
      expect(PLOT_DOMAIN_ICONS[metric.domain]).toBeDefined();
    }
  });

  it("keys icons by the canonical namespaced metric ids only", () => {
    expect(Object.keys(PLOT_METRIC_ICONS).sort()).toEqual(
      [...plotMetricIdSchema.options].sort(),
    );
  });

  it("formats every plot unit into a human-readable short label without raw enum tokens", () => {
    const expected: Record<PlotUnit, string> = {
      currency_cents: "$",
      usd: "$",
      count: "count",
      hours: "h",
      days: "days",
      minutes: "min",
      kcal: "kcal",
      pounds: "lb",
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

  it("labels CSV money columns in dollars, matching the exported cells", () => {
    expect(plotCsvUnitLabel("currency_cents")).toBe("USD");
    expect(plotCsvUnitLabel("usd")).toBe("USD");
    expect(plotCsvUnitLabel("hours")).toBe("h");
  });
});
