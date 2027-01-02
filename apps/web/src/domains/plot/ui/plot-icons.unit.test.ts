import { ENTITY_ANALYTICS_MEASURES } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { ENTITY_ICONS } from "~/entity/generated/entity-icon-data.gen";

import { plotCsvUnitLabel } from "./plot-format";
import { PLOT_METRIC_ICONS } from "./plot-icons";

describe("plot icon & unit presentation", () => {
  it("inherits the entity glyph for manifest measures", () => {
    for (const { id, entity } of ENTITY_ANALYTICS_MEASURES) {
      expect(PLOT_METRIC_ICONS[id]).toBe(ENTITY_ICONS[entity]);
    }
  });

  it("labels CSV money columns in dollars, matching the exported cells", () => {
    expect(plotCsvUnitLabel("currency_cents")).toBe("USD");
    expect(plotCsvUnitLabel("usd")).toBe("USD");
    expect(plotCsvUnitLabel("hours")).toBe("h");
    expect(plotCsvUnitLabel("bmi")).toBe("kg/m²");
  });
});
