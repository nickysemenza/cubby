import { z } from "zod";
import { entitySchema } from "../entity-core";
import { sortDirection } from "../pagination";

const createSeedPathRegex =
  /^[A-Za-z_]\w*(?:\[\d+\])*(?:\.[A-Za-z_]\w*(?:\[\d+\])*)*$/u;

export const createSeedScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

/** One declarative create-form seed value: a path on the parent record or a fixed literal. */
const createSeedValueSchema = z.union([
  z.strictObject({
    from: z
      .string()
      .regex(createSeedPathRegex, { error: "must be a dotted record path" }),
  }),
  z.strictObject({ value: createSeedScalarSchema }),
]);
export type CreateSeedValue = z.infer<typeof createSeedValueSchema>;

export const createSeedMapSchema = z.record(
  z.string().min(1),
  createSeedValueSchema,
);

/** Static relation semantics resolved once against the complete entity graph. */
export const relationSectionPlanSchema = z.object({
  target: entitySchema,
  descriptorId: z.string(),
  filterKey: z.string(),
  urlKey: z.string(),
  subtree: z.string().nullable(),
  seed: z
    .object({
      intent: z.string(),
      field: z.string(),
      fields: z.array(z.string()),
    })
    .nullable(),
  seedMultiple: z.boolean(),
  /** Additional parent-derived or literal create-form fields beyond `seed.field`. */
  createSeed: createSeedMapSchema.optional(),
  columns: z.array(z.string()).nullable(),
  sort: z.object({ field: z.string(), direction: sortDirection }),
  limit: z.number().int().positive().nullable(),
  pageSize: z.number().int().positive(),
  groupBy: z.string().nullable(),
  backReferenceColumn: z.string().nullable(),
  derived: z.boolean(),
});

export type CompiledRelationSectionPlan = z.infer<
  typeof relationSectionPlanSchema
>;
