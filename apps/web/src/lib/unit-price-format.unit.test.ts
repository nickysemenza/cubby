import type {
  ProductAveragePrice,
  ProductMeasuredPrice,
} from "@cubby/schemas/product-fields";
import { describe, expect, it } from "vite-plus/test";

import {
  averagePricesOf,
  measuredPricesOf,
  productPriceInputs,
} from "./unit-price-format";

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

describe("averagePricesOf", () => {
  const sampleAverage: ProductAveragePrice = {
    unit: "each",
    price: 4,
    count: 2,
    estimated: false,
  };

  const envelopeWith = (value: {
    averagePrices?: readonly ProductAveragePrice[] | null;
  }) => ({
    pricing: {
      current: {
        assignment: null,
        controls: { kind: "readonly" as const, reason: "computed" as const },
      },
      result: {
        kind: "live" as const,
        decision: {
          outcome: { kind: "value" as const, value },
          provenance: null,
        },
      },
    },
  });

  it("distinguishes absent averagePrices (undefined) from an explicit empty array ([])", () => {
    expect(averagePricesOf(undefined)).toBeUndefined();
    expect(averagePricesOf({})).toBeUndefined();
    expect(averagePricesOf(envelopeWith({}))).toBeUndefined();
    expect(
      averagePricesOf(envelopeWith({ averagePrices: null })),
    ).toBeUndefined();
    expect(averagePricesOf(envelopeWith({ averagePrices: [] }))).toEqual([]);
    expect(
      averagePricesOf(envelopeWith({ averagePrices: [sampleAverage] })),
    ).toEqual([sampleAverage]);
  });
});

describe("productPriceInputs", () => {
  const measured: ProductMeasuredPrice = {
    price: 6,
    amount: { value: 1, unit: "lb" },
    basis: "paid",
    id: null,
    seller: null,
    seenOn: null,
    estimated: false,
    receiptCount: 1,
  };
  const stored = { price: 6, measuredPrices: [measured] };
  const group = (unit: string) => ({
    unit,
    price: 4,
    count: 1,
    estimated: false,
  });

  it("keeps stored prices only until average groups are known", () => {
    for (const averagePrices of [undefined, null])
      expect(productPriceInputs({ ...stored, averagePrices })).toEqual(stored);
    for (const [averagePrices, price] of [
      [[], null],
      [[group("lb")], null],
      [[group("lb"), group("each")], 6],
    ] as const)
      expect(productPriceInputs({ ...stored, averagePrices })).toEqual({
        price,
        measuredPrices: [],
        averagePrices,
      });
  });
});
