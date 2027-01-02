import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import type { StoredDerivedRead } from "~/server/generic/derived/repo/read-context";

import { projectProductFieldEnvelopes } from "./field-envelope";

const PRODUCT_ID = testShortcode("product", "PRD-2345");

const baseReadFactsPricing = {
  derivedPrice: null,
  effectivePrice: null,
  source: "none" as const,
  knownExpenseCount: 0,
  unknownExpenseCount: 0,
  knownUnitCount: 0,
  partial: false,
};

function makeEmptyEnvelope() {
  return {
    current: {
      assignment: null,
      controls: { kind: "readonly" as const, reason: "computed" as const },
    },
    result: {
      kind: "live" as const,
      decision: {
        outcome: { kind: "empty" as const, reason: "unset" as const },
        provenance: { kind: "computed" as const },
      },
    },
  };
}

function makePricingEnvelope() {
  return {
    current: {
      assignment: null,
      controls: { kind: "readonly" as const, reason: "computed" as const },
    },
    result: {
      kind: "live" as const,
      decision: {
        outcome: {
          kind: "value" as const,
          value: { ...baseReadFactsPricing },
        },
        provenance: { kind: "computed" as const },
      },
    },
  };
}

function makeReadFacts(
  pricingOverrides: Record<string, unknown>,
): ReadonlyMap<string, StoredDerivedRead> {
  return new Map<string, StoredDerivedRead>([
    [
      "readFacts",
      {
        resultExists: true,
        value: {
          pricing: {
            ...baseReadFactsPricing,
            ...pricingOverrides,
          },
        },
        stale: false,
        evidence: undefined,
        computedAt: null,
      },
    ],
  ]);
}

describe("projectProductFieldEnvelopes", () => {
  it("falls through to row averagePrices when stored readFacts omits averagePrices", () => {
    const rowAveragePrices = [
      { unit: "lb", price: 6.5, count: 2, estimated: false },
    ];
    const row = {
      id: PRODUCT_ID,
      unitMappings: [],
      food: null,
      labelNutrition: null,
      pricing: {
        ...baseReadFactsPricing,
        averagePrices: rowAveragePrices,
      },
    };
    const built = {
      id: PRODUCT_ID,
      fields: {
        price: makeEmptyEnvelope(),
        pricing: makePricingEnvelope(),
        unitPrice: makeEmptyEnvelope(),
        unitPriceLabel: makeEmptyEnvelope(),
        unitPriceDetailLabel: makeEmptyEnvelope(),
      },
    };

    const projected = projectProductFieldEnvelopes({
      schema: z.object({}),
      entity: "product",
      row,
      stored: makeReadFacts({}),
      assignments: {},
      built,
    });

    const unitPriceLabel = fieldEnvelopeFor(projected, "unitPriceLabel");
    expect(unitPriceLabel?.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: { kind: "value", value: "$0.406/oz · $0.014/g" },
      },
    });
    const unitPriceDetailLabel = fieldEnvelopeFor(
      projected,
      "unitPriceDetailLabel",
    );
    expect(unitPriceDetailLabel?.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: {
          kind: "value",
          value: "$0.406/oz · $0.014/g · average of 2",
        },
      },
    });
    const pricing = fieldEnvelopeFor(projected, "pricing");
    expect(pricing?.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: {
          kind: "value",
          value: { averagePrices: rowAveragePrices },
        },
      },
    });
  });

  it("keeps the readFacts early stop for measuredPrices when readFacts omits measuredPrices", () => {
    const row = {
      id: PRODUCT_ID,
      unitMappings: [],
      food: null,
      labelNutrition: null,
      pricing: {
        ...baseReadFactsPricing,
        measuredPrices: [
          {
            price: 12,
            amount: { value: 2, unit: "lb" },
            basis: "paid",
            id: null,
            seller: "Synthetic Grocer",
            seenOn: "2026-01-10",
            estimated: false,
            receiptCount: 1,
          },
        ],
      },
    };
    const built = {
      id: PRODUCT_ID,
      fields: {
        price: makeEmptyEnvelope(),
        cost: makeEmptyEnvelope(),
      },
    };

    const projected = projectProductFieldEnvelopes({
      schema: z.object({}),
      entity: "product",
      row,
      stored: makeReadFacts({}),
      assignments: {},
      built,
    });

    const cost = fieldEnvelopeFor(projected, "cost");
    expect(cost?.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: { kind: "empty", reason: "unset" },
      },
    });
  });
});
