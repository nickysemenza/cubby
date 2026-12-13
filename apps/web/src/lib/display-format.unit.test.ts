import { machineryCostLabel } from "@cubby/schemas/field-envelope-presentation";
import { measureEstimate } from "@cubby/schemas/nutrition";
import { formatFxRate, formatSourceMoney } from "@cubby/shared";
import vectors from "@cubby/shared/golden-vectors/display-format.json";
import {
  isCredentialProperty,
  redactQueryString,
  redactUrlQueryParts,
  registerScrubBackend,
  scrubCredentialValues,
  scrubErrorMessage,
} from "@cubby/worker-tracing/scrub-error-message";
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
import { formatDisplayQuantity } from "~/lib/quantity-presentation-core";
import { wasm as workerWasm, wasmServerFormat } from "~/server/wasm";
import { tryFormatAmount } from "~/ui/primitives/format-amount";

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

describe("worker scrubber TS-vs-Rust parity and fallback", () => {
  const credentialSamples = [
    "Authorization: Bearer synthetic-bearer-0000",
    "Cookie: session=synthetic-cookie-value",
    "upstream said Basic dXNlcjpwYXNz",
    "Basic Tee",
    "password: hunter",
    "a=1&x-amz-signature=abc123&sig=xyz&key=secretval",
    "https://api.invalid/?access_token=synthetic&page=2&page_token=p2",
    "GET https://x.invalid/api/import/agent/oauth/callback?code=synthetic-code failed",
    "https://shop.invalid/cart?code=SAVE10&page=2",
    "Secret: password: alphabeticonly",
    "select * from session where token = $1 and secret=$2",
    "UPDATE service SET client_secret = NULL WHERE id = $1",
    'INSERT ... ON CONFLICT DO UPDATE SET "clientSecret" = "excluded"."clientSecret"',
    "postgres://user:synthetic@db.invalid/x",
    "id AKIA0000000000000000 denied",
    "sk-ultrawide-monitor-27in-2026",
  ];

  it("produces identical output across TS fallback and Rust WASM backend", () => {
    const rustBackend = {
      isCredentialProperty: workerWasm.is_credential_property,
      redactQueryString: workerWasm.redact_query_string,
      redactUrlQueryParts: workerWasm.redact_url_query_parts,
      scrubCredentialValues: workerWasm.scrub_credential_values,
      scrubErrorMessage: workerWasm.scrub_error_message,
    };
    const previousBackend = registerScrubBackend(null);
    try {
      for (const sample of credentialSamples) {
        registerScrubBackend(null);
        const tsVal = scrubCredentialValues(sample);
        const tsErr = scrubErrorMessage(sample);
        registerScrubBackend(rustBackend);
        expect(scrubCredentialValues(sample)).toBe(tsVal);
        expect(scrubErrorMessage(sample)).toBe(tsErr);
      }

      for (const prop of [
        "password",
        "client_secret",
        "apiKey",
        "access_token",
        "page_token",
        "name",
      ]) {
        registerScrubBackend(null);
        const tsProp = isCredentialProperty(prop);
        registerScrubBackend(rustBackend);
        expect(isCredentialProperty(prop)).toBe(tsProp);
      }

      registerScrubBackend(null);
      const tsQuery = redactQueryString(
        "token=abc&page_token=p2&code=xyz&session_cookie=c1&user_passwd=p1",
        "/api/auth/callback",
      );
      const tsUrl = redactUrlQueryParts(
        "https://cubby.invalid/api/auth/callback?code=xyz&page=1#access_token=tok",
      );
      registerScrubBackend(rustBackend);
      expect(
        redactQueryString(
          "token=abc&page_token=p2&code=xyz&session_cookie=c1&user_passwd=p1",
          "/api/auth/callback",
        ),
      ).toBe(tsQuery);
      expect(
        redactUrlQueryParts(
          "https://cubby.invalid/api/auth/callback?code=xyz&page=1#access_token=tok",
        ),
      ).toEqual(tsUrl);

      // Verify throwing backend falls back cleanly to TS instead of dropping logs.
      const boom = () => {
        throw new Error("simulated wasm trap");
      };
      registerScrubBackend({
        isCredentialProperty: boom,
        redactQueryString: boom,
        redactUrlQueryParts: boom,
        scrubCredentialValues: boom,
        scrubErrorMessage: boom,
      });
      expect(scrubCredentialValues("password: hunter")).toBe(
        "password: [REDACTED]",
      );
      expect(isCredentialProperty("client_secret")).toBe(true);
    } finally {
      registerScrubBackend(previousBackend);
    }
  });
});
