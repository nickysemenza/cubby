import { machineryCostLabel } from "@cubby/schemas/field-envelope-presentation";
import vectors from "@cubby/schemas/golden-vectors/display-format.json";
import { measureEstimate } from "@cubby/schemas/nutrition";
import { formatFxRate, formatSourceMoney } from "@cubby/schemas/values/money";
import { describe, expect, it } from "vite-plus/test";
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
import {
  formatDisplayQuantity,
  tryFormatAmount,
} from "~/lib/quantity-presentation-core";
import { wasmServerFormat } from "~/server/wasm";

const estimateMeasure = z.enum(["cost", "kcal", "macro", "share"]);

// Currency, number, kcal, and estimates are formatted by one Rust
// implementation (recipebridge `display_format`, which also reads this file);
// these cases check the web bindings. Native reads the file too (CubbyKit
// ValueFormatTests). Plain dates and empty text use that same Rust owner.
describe("display-format golden vectors", () => {
  it.each(vectors.currency)("currency $value -> $out", ({ value, out }) => {
    expect(formatCurrency(value, 2, { fixedCents: true })).toBe(out);
  });

  it.each(vectors.signedCurrency)(
    "signedCurrency $value -> $out",
    ({ value, out }) => {
      expect(formatCurrency(value, 2, { fixedCents: true })).toBe(out);
    },
  );

  it.each(vectors.money)("money $value -> $out", ({ value, out }) => {
    expect(formatCurrency(value)).toBe(out);
  });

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
    expect(wasmServerFormat.format_number(value)).toBe(out);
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

  it.each(vectors.amount)(
    "amount $value $unit -> $out",
    ({ unit, value, out, ...rest }) => {
      const upper = "upper" in rest ? rest.upper : undefined;
      expect(tryFormatAmount({ unit, value, upperValue: upper })).toBe(out);
    },
  );

  it.each(vectors.quantity)(
    "quantity $value $unit -> $out",
    ({ unit, value, out }) => {
      expect(formatDisplayQuantity(value, unit)).toBe(out);
    },
  );

  it.each(vectors.sourceMoney)(
    "sourceMoney $minor $currency -> $out",
    ({ minor, currency, out }) => {
      expect(formatSourceMoney(minor, currency)).toBe(out);
    },
  );

  it.each(vectors.fxRate)(
    "fxRate $rate $source/$quote -> $out",
    ({ rate, source, quote, out }) => {
      expect(formatFxRate(rate, source, quote)).toBe(out);
    },
  );

  it.each(vectors.machineryCost)(
    "machineryCost $micros -> $out",
    ({ micros, out }) => {
      expect(machineryCostLabel(micros)).toBe(out);
    },
  );
});

// formatText is pinned across Rust, web, and Swift by golden vectors above;
// these cases cover additional empty/non-empty edge combinations directly.
describe("formatText edge combinations", () => {
  it("preserves non-empty text including falsy strings and whitespace", () => {
    for (const value of ["0", "No", " ", "Pantry"]) {
      expect(formatText(value, "Unknown", false)).toBe(value);
      expect(formatText(value, "Unknown", true)).toBe(value);
    }
  });

  it("falls back to emptyLabel or list/detail default on missing/empty text", () => {
    for (const value of [undefined, null, ""]) {
      expect(formatText(value, undefined, false)).toBe("—");
      expect(formatText(value, undefined, true)).toBe("Not recorded");
      expect(formatText(value, "Unknown", false)).toBe("Unknown");
      expect(formatText(value, "", true)).toBe("");
    }
  });
});
