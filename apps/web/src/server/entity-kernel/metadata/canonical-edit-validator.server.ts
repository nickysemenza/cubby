import type { z } from "zod";

import type { CanonicalEditResult } from "~/entity/editing/edit-validation-contract";
import type { generatedEditableEntities } from "~/entity/generated/entity-edit-validation-types.gen";

type EditableEntity = (typeof generatedEditableEntities)[number];

type SchemaBindings = Readonly<{
  createInput: z.ZodType | null;
  updateInput: z.ZodType | null;
  bulkUpdateInput: z.ZodType | null;
}>;

const OPERATION_SCHEMA_KEY = {
  create: "createInput",
  update: "updateInput",
  bulkUpdate: "bulkUpdateInput",
} as const;

// A relative template import, not `import.meta.glob`: Playwright fixtures load
// server modules directly under Node, and Vite still splits one chunk per entity.
/** Canonical schemas retain required checks, transforms and cross-field refinements. */
export async function validateEntityEditInput(input: {
  entity: EditableEntity;
  operation: "create" | "update" | "bulkUpdate";
  value: unknown;
}): Promise<CanonicalEditResult> {
  const mod: Record<string, SchemaBindings | undefined> = await import(
    `../../../entity/generated/entity-schema-bindings.${input.entity}.gen.ts`
  );
  const bindings = mod[`${input.entity}SchemaBindings`];
  const schema = bindings?.[OPERATION_SCHEMA_KEY[input.operation]] ?? null;
  if (!schema)
    throw new Error(`${input.entity} does not support ${input.operation}`);
  const result = schema.safeParse(input.value);
  return result.success
    ? // SAFETY: `schema` is the entity's canonical generated edit validator for `input.operation`.
      {
        ok: true as const,
        value: result.data as Extract<
          CanonicalEditResult,
          { ok: true }
        >["value"],
      }
    : {
        ok: false as const,
        issues: result.error.issues.map(({ path, message }) => ({
          path: path.map(String),
          message,
        })),
      };
}
