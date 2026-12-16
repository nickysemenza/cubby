import { fdcId } from "@cubby/schemas/usda-food";
import { z } from "zod";
import { amount, positiveAmount, dateTime } from "./codec";
import { productShortcode } from "./identifier-fields";

const sourceMetadata = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("product"),
    productId: productShortcode,
    inferredZero: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("food"),
    fdcId,
  }),
  z.object({
    type: z.literal("manual"),
  }),
]);

// A known zero is a valid one-way conversion from a positive source amount.
const mappingTargetAmount = amount.refine((a) => a.value >= 0, {
  error: "Mapping target must be zero or greater",
  path: ["value"],
});

export const unitMappingInput = z
  .object({
    a: positiveAmount
      .describe('left side of the pair, e.g. { value: 8, unit: "oz" }')
      .meta({ title: "From" }),
    b: mappingTargetAmount
      .describe('right side of the pair, e.g. { value: 10, unit: "dollar" }')
      .meta({ title: "Equivalent to" }),
    source: z
      .string()
      .nullable()
      .describe('provenance note (null if unknown), e.g. "manual"'),
    id: z.uuid().optional(),
  })
  // Structured editors draw `a` and `b` as one compact `A = B` equation.
  .meta({ layout: "pair" });

export type UnitMappingInput = z.infer<typeof unitMappingInput>;

export const unitMappingWithMetadata = z.object({
  a: amount.describe('left side of the pair, e.g. { value: 8, unit: "oz" }'),
  b: amount.describe(
    'right side of the pair, e.g. { value: 10, unit: "dollar" }',
  ),
  source: z
    .string()
    .nullable()
    .describe('provenance note (null if unknown), e.g. "manual"'),
  sourceMetadata,
});

export const unitMappingOut = z.object({
  id: z.uuid(),
  a: amount.describe('left side of the pair, e.g. { value: 8, unit: "oz" }'),
  b: amount.describe(
    'right side of the pair, e.g. { value: 10, unit: "dollar" }',
  ),
  source: z
    .string()
    .nullable()
    .describe('provenance note (null if unknown), e.g. "manual"'),
  sourceMetadata,
  createdAt: dateTime,
  updatedAt: dateTime,
});

export type UnitMapping = z.infer<typeof unitMappingWithMetadata>;

/**
 * Build a `UnitMapping` edge with the "manual" provenance stamp — the shape that
 * the enrichment workbench's live preview, design fixtures, and unit tests all
 * hand-rolled identically (`{ a, b, source, sourceMetadata: { type: "manual" } }`).
 * For DB-backed rows that also carry `id`/timestamps, build `unitMappingOut`
 * directly; this is only for the in-memory edge type.
 */
export const manualUnitMapping = (
  a: UnitMapping["a"],
  b: UnitMapping["b"],
  source: string | null = "manual",
): UnitMapping => ({ a, b, source, sourceMetadata: { type: "manual" } });
