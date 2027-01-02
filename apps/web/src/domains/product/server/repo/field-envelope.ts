import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import {
  fieldEnvelopeFor,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  productAveragePrice,
  type ProductAveragePrice,
  productCost,
  productMeasuredPrice,
  type ProductMeasuredPrice,
} from "@cubby/schemas/product-fields";
import { productReadFacts } from "@cubby/schemas/product-read-fields";
import { z } from "zod";

import { projectProductUnitPrices } from "~/domains/product/server/repo/list-enrichment";
import { formatCurrency } from "~/lib/number-format";
import { formatMeasuredRateLabel } from "~/lib/unit-price-format";
import {
  buildFieldEnvelopeRow,
  type FieldEnvelopeProjector,
} from "~/server/generic/derived/repo/envelope";
import {
  currentReadFacts,
  type StoredDerivedRead,
} from "~/server/generic/derived/repo/read-context";

const rowPricingAverage = z.object({
  pricing: z
    .object({
      averagePrices: z.array(productAveragePrice).nullish(),
    })
    .nullish(),
});

function readStoredOrRowPricingList<T>(
  row: Record<string, unknown>,
  stored: ReadonlyMap<string, StoredDerivedRead> | undefined,
  key: "measuredPrices" | "averagePrices",
  itemSchema: z.ZodType<T>,
  fallback: T[],
): T[];
function readStoredOrRowPricingList<T>(
  row: Record<string, unknown>,
  stored: ReadonlyMap<string, StoredDerivedRead> | undefined,
  key: "measuredPrices" | "averagePrices",
  itemSchema: z.ZodType<T>,
  fallback: undefined,
): T[] | undefined;
function readStoredOrRowPricingList<T>(
  row: Record<string, unknown>,
  stored: ReadonlyMap<string, StoredDerivedRead> | undefined,
  key: "measuredPrices" | "averagePrices",
  itemSchema: z.ZodType<T>,
  fallback: T[] | undefined,
): T[] | undefined {
  const listSchema = z.array(itemSchema).nullish();
  const evidenceSchema = z.object({ [key]: listSchema });
  const rowSchema = z.object({ pricing: evidenceSchema.nullish() });

  const priceRead = stored?.get("price");
  if (priceRead?.resultExists && priceRead.evidence !== undefined) {
    const parsed = evidenceSchema.safeParse(priceRead.evidence);
    if (parsed.success && parsed.data[key] != null) {
      return parsed.data[key];
    }
  }
  const readFacts = stored?.get("readFacts");
  if (readFacts?.resultExists) {
    const parsed = productReadFacts.safeParse(readFacts.value);
    if (parsed.success) {
      const value = parsed.data.pricing[key] as T[] | null | undefined;
      if (value != null) return value;
      if (key === "measuredPrices") return fallback;
    }
  }
  const fromRow = rowSchema.safeParse(row);
  if (fromRow.success && fromRow.data.pricing?.[key] != null) {
    return fromRow.data.pricing[key];
  }
  return fallback;
}

function readMeasuredPrices(
  row: Record<string, unknown>,
  stored: ReadonlyMap<string, StoredDerivedRead> | undefined,
): ProductMeasuredPrice[] {
  return readStoredOrRowPricingList(
    row,
    stored,
    "measuredPrices",
    productMeasuredPrice,
    [],
  );
}

function readAveragePrices(
  row: Record<string, unknown>,
  stored: ReadonlyMap<string, StoredDerivedRead> | undefined,
): ProductAveragePrice[] | undefined {
  return readStoredOrRowPricingList(
    row,
    stored,
    "averagePrices",
    productAveragePrice,
    undefined,
  );
}

/** The row's averages are at least as new as the stored ones, and explain its unit price. */
function withRowAverages(
  pricing: ReadableFieldEnvelope,
  row: Record<string, unknown>,
): ReadableFieldEnvelope {
  const { result } = pricing;
  const averagePrices =
    rowPricingAverage.safeParse(row).data?.pricing?.averagePrices;
  if (
    averagePrices == null ||
    result.kind === "missing" ||
    result.decision.outcome.kind !== "value"
  )
    return pricing;
  const value = z
    .record(z.string(), z.unknown())
    .parse(result.decision.outcome.value);
  return {
    ...pricing,
    result: {
      ...result,
      decision: {
        ...result.decision,
        outcome: { kind: "value", value: { ...value, averagePrices } },
      },
    },
  };
}

/** Cost and unit-price reads share the selected valuation, even when price is not returned. */
export function projectProductFieldEnvelopes({
  entity,
  row,
  stored,
  assignments,
  built,
}: Parameters<FieldEnvelopeProjector>[0]): ReturnType<FieldEnvelopeProjector> {
  const cost = fieldEnvelopeFor(built, "cost");
  const unitFields = ["unitPrice", "unitPriceLabel", "unitPriceDetailLabel"];
  const needsUnitPrice = unitFields.some((key) => fieldEnvelopeFor(built, key));
  if (!cost && !needsUnitPrice) return built;
  let price = fieldEnvelopeFor(built, "price");
  if (!price) {
    const productSchema = productFieldEnvelopeSchemas.output;
    if (
      !(productSchema instanceof z.ZodObject) ||
      !(productSchema.shape.fields instanceof z.ZodObject)
    )
      throw new Error("Product output requires concrete envelope fields");
    price = fieldEnvelopeFor(
      buildFieldEnvelopeRow({
        schema: z.object({
          fields: productSchema.shape.fields.pick({ price: true }),
        }),
        entity,
        row,
        stored,
        assignments,
      }),
      "price",
    );
  }
  if (!price)
    throw new Error(
      "Product price projections require their selected valuation",
    );
  const measuredPrices = readMeasuredPrices(row, stored);
  const averagePrices = readAveragePrices(row, stored);
  const selectedFields = currentReadFacts.parse(built.fields);
  if (cost)
    selectedFields.cost = projectProductCost(
      price,
      cost,
      measuredPrices[0] ?? null,
    );
  const pricing = fieldEnvelopeFor(built, "pricing");
  if (pricing) selectedFields.pricing = withRowAverages(pricing, row);
  let output = built;
  // A Product's own read already bound its unit quotes, from live averages.
  // Recomputing them here would bring back the stored ones.
  if (
    needsUnitPrice &&
    (!Object.hasOwn(row, "unitMappings") ||
      unitFields.some((key) => Object.hasOwn(row, key)))
  ) {
    for (const key of unitFields) {
      const original = fieldEnvelopeFor(built, key);
      if (original) selectedFields[key] = original;
    }
    return { ...built, fields: selectedFields };
  }
  if (needsUnitPrice) {
    const selectedPrice = z.number().nullable().parse(fieldValueOf(price));
    const service =
      price.result.kind !== "missing" &&
      price.result.decision.outcome.kind === "empty" &&
      price.result.decision.outcome.reason === "not_applicable";
    const units = projectProductUnitPrices({
      product: row,
      price: selectedPrice,
      measuredPrices: service ? [] : measuredPrices,
      averagePrices: service ? [] : averagePrices,
      service,
    });
    output = { ...built, unitPriceMappings: units.unitPriceMappings };
    // This is a current computation over selected inputs, not the historical
    // graph that produced a cached price. Keep its decision computed.
    for (const [key, value] of Object.entries(units.values)) {
      const original = fieldEnvelopeFor(built, key);
      if (!original) continue;
      selectedFields[key] = {
        current: original.current,
        result:
          value === null && price.result.kind === "missing"
            ? { kind: "missing" }
            : {
                kind: "live",
                decision: {
                  outcome:
                    value === null
                      ? {
                          kind: "empty",
                          reason: units.service ? "not_applicable" : "unset",
                        }
                      : { kind: "value", value },
                  provenance: { kind: "computed" },
                },
              },
      };
    }
  }
  return { ...output, fields: selectedFields };
}

const serviceChargeCost = productCost.options[1];

function withServiceCostLabel(
  serviceCost: ReadableFieldEnvelope,
): ReadableFieldEnvelope {
  if (
    serviceCost.result.kind === "missing" ||
    serviceCost.result.decision.outcome.kind !== "value"
  ) {
    return serviceCost;
  }
  const parsed = serviceChargeCost.safeParse(
    serviceCost.result.decision.outcome.value,
  );
  if (!parsed.success || parsed.data.label !== undefined) {
    return serviceCost;
  }
  return {
    ...serviceCost,
    result: {
      ...serviceCost.result,
      decision: {
        ...serviceCost.result.decision,
        outcome: {
          kind: "value",
          value: {
            ...parsed.data,
            label: `${formatCurrency(parsed.data.amount)} / charge`,
          },
        },
      },
    },
  };
}

/** Physical Cost has the selected valuation price, else the first measured price. */
function projectProductCost(
  price: ReadableFieldEnvelope,
  serviceCost: ReadableFieldEnvelope,
  measuredPrice: ProductMeasuredPrice | null,
): ReadableFieldEnvelope {
  const result = price.result;
  if (
    result.kind !== "missing" &&
    result.decision.outcome.kind === "empty" &&
    result.decision.outcome.reason === "not_applicable"
  )
    return withServiceCostLabel(serviceCost);
  return {
    current: {
      assignment: null,
      controls: { kind: "readonly", reason: "computed" },
    },
    result:
      result.kind === "missing"
        ? result
        : result.decision.outcome.kind === "value"
          ? (() => {
              const amount = z.number().parse(result.decision.outcome.value);
              return {
                ...result,
                decision: {
                  ...result.decision,
                  outcome: {
                    kind: "value",
                    value: {
                      kind: "item",
                      amount,
                      label: formatCurrency(amount),
                    },
                  },
                },
              };
            })()
          : measuredPrice
            ? (() => {
                const rate = measuredPrice.price / measuredPrice.amount.value;
                return {
                  ...result,
                  decision: {
                    outcome: {
                      kind: "value",
                      value: {
                        kind: "measured",
                        rate,
                        unit: measuredPrice.amount.unit,
                        basis: measuredPrice.basis,
                        id: measuredPrice.id,
                        seller: measuredPrice.seller,
                        seenOn: measuredPrice.seenOn,
                        estimated: measuredPrice.estimated,
                        receiptCount: measuredPrice.receiptCount,
                        label: formatMeasuredRateLabel(
                          rate,
                          measuredPrice.amount.unit,
                        ),
                      },
                    },
                    provenance:
                      measuredPrice.basis === "saved" && measuredPrice.id
                        ? {
                            kind: "inherited",
                            source: {
                              entityKind: "price",
                              entityId: measuredPrice.id,
                              name: measuredPrice.seller,
                            },
                          }
                        : { kind: "computed" },
                  },
                };
              })()
            : result,
  };
}
