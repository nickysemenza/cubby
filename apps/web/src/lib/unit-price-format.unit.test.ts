import type { ProductMeasuredPrice } from "@cubby/schemas/product-fields";
import { describe, expect, it } from "vite-plus/test";

import { measuredPricesOf } from "./unit-price-format";

const sampleMeasured: ProductMeasuredPrice = {
  price: 6.99,
  amount: { value: 1, unit: "lb" },
  basis: "paid",
  id: null,
  seller: null,
  seenOn: null,
  estimated: false,
  receiptCount: 2,
};

describe("measuredPricesOf", () => {
  it("returns an empty list when cached rows omit fields or fields.pricing", () => {
    expect(measuredPricesOf(undefined)).toEqual([]);
    expect(measuredPricesOf(null)).toEqual([]);
    expect(measuredPricesOf({})).toEqual([]);
    expect(measuredPricesOf({ pricing: undefined })).toEqual([]);
    expect(measuredPricesOf({ pricing: null })).toEqual([]);
  });

  it("returns an empty list when the pricing envelope is missing or empty", () => {
    expect(
      measuredPricesOf({
        pricing: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: { kind: "missing" },
        },
      }),
    ).toEqual([]);
    expect(
      measuredPricesOf({
        pricing: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "unset" },
              provenance: null,
            },
          },
        },
      }),
    ).toEqual([]);
  });

  it("reads measuredPrices when present on the pricing envelope", () => {
    expect(
      measuredPricesOf({
        pricing: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: {
                kind: "value",
                value: { measuredPrices: [sampleMeasured] },
              },
              provenance: null,
            },
          },
        },
      }),
    ).toEqual([sampleMeasured]);
  });
});
