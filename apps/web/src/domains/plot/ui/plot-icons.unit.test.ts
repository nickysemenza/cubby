import {
  PLOT_METRICS,
  ENTITY_ANALYTICS_MEASURES,
  type PlotUnit,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { ENTITY_ICONS } from "~/entity/generated/entity-icon-data.gen";

import { plotCsvUnitLabel, plotUnitLabel } from "./plot-format";
import { PLOT_DOMAIN_ICONS, PLOT_METRIC_ICONS } from "./plot-icons";

describe("plot icon & unit presentation", () => {
  it("provides a semantic icon for every declared plot metric and domain", () => {
    for (const metric of PLOT_METRICS) {
      expect(PLOT_METRIC_ICONS[metric.id]).toBeDefined();
      expect(PLOT_DOMAIN_ICONS[metric.domain]).toBeDefined();
    }
  });

  it("inherits the entity glyph for manifest measures", () => {
    for (const { id, entity } of ENTITY_ANALYTICS_MEASURES) {
      expect(PLOT_METRIC_ICONS[id]).toBe(ENTITY_ICONS[entity]);
    }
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
      bmi: "kg/m²",
      kilowatt_hours: "kWh",
      therms: "therms",
      gallons: "gal",
      points: "points",
    };
    for (const [unit, label] of Object.entries(expected)) {
      expect(plotUnitLabel(unit as PlotUnit)).toBe(label);
    }
  });

  it("labels CSV money columns in dollars, matching the exported cells", () => {
    expect(plotCsvUnitLabel("currency_cents")).toBe("USD");
    expect(plotCsvUnitLabel("usd")).toBe("USD");
    expect(plotCsvUnitLabel("hours")).toBe("h");
    expect(plotCsvUnitLabel("bmi")).toBe("kg/m²");
  });
});
