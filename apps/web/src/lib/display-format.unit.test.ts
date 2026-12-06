import { measureEstimate } from "@cubby/schemas/nutrition";
import vectors from "@cubby/shared/golden-vectors/display-format.json";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { formatCalendarDay } from "~/lib/date-format";
import { formatText } from "~/lib/display-format";
import {
  formatCount,
  formatCurrency,
  formatCurrencyRange,
} from "~/lib/number-format";
import {
  compactEstimateText,
  formatEstimate,
  formatKcal,
} from "~/lib/nutrition-format";
import { wasmFormat } from "~/lib/wasm";

const estimateMeasure = z.enum(["cost", "kcal", "macro", "share"]);

// Currency, number, kcal, and estimates are formatted by one Rust
// implementation (recipebridge `display_format`, which also reads this file);
// these cases check the web bindings. Native reads the file too (CubbyKit
// ValueFormatTests). Plain dates and empty text use that same Rust owner.
describe("display-format golden vectors", () => {
  it.each(vectors.currency)("currency $value -> $out", ({ value, out }) => {
    expect(formatCurrency(value)).toBe(out);
  });

  it.each(vectors.signedCurrency)(
    "signedCurrency $value -> $out",
    ({ value, out }) => {
      expect(formatCurrency(value)).toBe(out);
    },
  );

  it.each(vectors.plainDate)("plainDate $in -> $out", (vector) => {
    expect(formatCalendarDay(vector.in, "dateShort")).toBe(vector.out);
  });

  it.each(vectors.text)(
    "text $value -> $out",
    ({ value, emptyLabel, detail, out }) => {
      expect(formatText(value, emptyLabel ?? undefined, detail)).toBe(out);
    },
  );

  it.each(vectors.count)("count $value -> $out", ({ value, decimals, out }) => {
    expect(formatCount(value, decimals)).toBe(out);
  });

  // The generic renderer hands a bare number field to React, which prints
  // String(n); the vector pins what that prints, and the Rust formatter
  // native calls must agree with it.
  it.each(vectors.number)("number $value -> $out", ({ value, out }) => {
    expect(String(value)).toBe(out);
    expect(wasmFormat.format_number(value)).toBe(out);
  });

  it.each(vectors.compactEstimate)(
    "compactEstimate $unit $estimate.status -> $out",
    ({ unit, estimate, out }) => {
      expect(
        compactEstimateText(
          measureEstimate.parse(estimate),
          unit === "kcal" ? "kcal" : "macro",
        ),
      ).toBe(out);
    },
  );

  it.each(vectors.estimate)(
    "estimate $measure $estimate.status -> $out",
    ({ measure, estimate, out, ...rest }) => {
      expect(
        formatEstimate(
          measureEstimate.parse(estimate),
          estimateMeasure.parse(measure),
          "unit" in rest ? rest.unit : undefined,
        ),
      ).toBe(out);
    },
  );

  it.each(vectors.kcal)("kcal $value -> $out", ({ value, out }) => {
    expect(formatKcal(value)).toBe(out);
  });

  it.each(vectors.currencyRange)(
    "currencyRange $lower..$upper -> $out",
    ({ lower, upper, out }) => {
      expect(formatCurrencyRange(lower, upper ?? undefined)).toBe(out);
    },
  );
});

// formatText mirrors recipebridge `format_text` so the shell never loads the
// WASM for it; these cases pin it to the real WASM output.
describe("formatText matches the WASM formatter", () => {
  const values = [undefined, null, "", "0", "No", " ", "Pantry"];
  const labels = [undefined, "", "Unknown"];
  it.each(values)("value %j", (value) => {
    for (const label of labels) {
      for (const detail of [false, true]) {
        expect(formatText(value, label, detail)).toBe(
          wasmFormat.format_text(value ?? undefined, label, detail),
        );
      }
    }
  });
});
