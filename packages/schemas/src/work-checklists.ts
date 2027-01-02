import { z } from "zod";

import { dataCheck, qualityEntities } from "./data-quality";

export const workChecklistEntitySchema = z.enum(qualityEntities);
export type WorkChecklistEntity = z.infer<typeof workChecklistEntitySchema>;

export const workChecklistDomainSchema = z.enum([
  "plan",
  "cook",
  "pantry",
  "garden",
  "house",
  "purchases",
  "finance",
]);

export const workChecklistCheckSchema = z.object({
  check: dataCheck,
  label: z.string().min(1),
  countsAs: z.string().min(1),
  weight: z.int().min(0).max(3),
  kind: z.enum(["missing", "defect"]),
  tier: z.enum(["essential", "core", "polish"]).nullable(),
  failsWhen: z.string().min(1),
  passed: z.int().nonnegative().nullable(),
  applicable: z.int().nonnegative().nullable(),
});
export type WorkChecklistCheck = z.infer<typeof workChecklistCheckSchema>;

export const workChecklistTypeSchema = z.object({
  entity: workChecklistEntitySchema,
  label: z.string().min(1),
  scoreRule: z.enum(["0 to 100", "100 or blank"]),
  counts: z.object({
    essential: z.int().nonnegative(),
    core: z.int().nonnegative(),
    polish: z.int().nonnegative(),
    problem: z.int().nonnegative(),
  }),
  records: z.int().nonnegative().nullable(),
  openRecords: z.int().nonnegative().nullable(),
  available: z.boolean(),
  error: z.string().nullable(),
  checks: z.array(workChecklistCheckSchema),
});
export type WorkChecklistType = z.infer<typeof workChecklistTypeSchema>;

export const workChecklistGroupSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  domain: workChecklistDomainSchema.nullable(),
  types: z.array(workChecklistTypeSchema),
});
export type WorkChecklistGroup = z.infer<typeof workChecklistGroupSchema>;

export const workChecklistsInput = z.strictObject({
  entity: workChecklistEntitySchema.optional(),
});
export type WorkChecklistsInput = z.input<typeof workChecklistsInput>;

export const workChecklistsOutput = z.object({
  observedAt: z.iso.datetime(),
  totalTypes: z.int().nonnegative(),
  groups: z.array(workChecklistGroupSchema),
});
export type WorkChecklistsOutput = z.infer<typeof workChecklistsOutput>;
