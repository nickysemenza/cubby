import type { z } from "zod";

import type { CanonicalEditResult } from "~/entity/editing/edit-validation-contract";
import type { generatedEditableEntities } from "~/entity/generated/entity-edit-validation-types.gen";

type EditableEntity = (typeof generatedEditableEntities)[number];

type EditValidationModule = Readonly<{
  create: z.ZodType | null;
  update: z.ZodType | null;
  bulkUpdate: z.ZodType | null;
}>;

const modules = import.meta.glob<EditValidationModule>(
  "../../../../../../packages/schemas/src/generated/entity-edit-validation.*.gen.ts",
);

/** Canonical schemas retain required checks, transforms and cross-field refinements. */
export async function validateEntityEditInput(input: {
  entity: EditableEntity;
  operation: "create" | "update" | "bulkUpdate";
  value: unknown;
}): Promise<CanonicalEditResult> {
  const loader =
    modules[
      `../../../../../../packages/schemas/src/generated/entity-edit-validation.${input.entity}.gen.ts`
    ];
  if (!loader)
    throw new Error(`No edit validation schemas for ${input.entity}`);
  const schemas = await loader();
  const schema = schemas[input.operation];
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
