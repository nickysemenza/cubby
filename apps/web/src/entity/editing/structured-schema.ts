import type { Entity } from "@cubby/schemas/entity";
import type { StructuredValueSchema } from "@cubby/schemas/structured-value-schema";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";

import { entityMetadata, useEntityMetadata } from "~/entity/metadata";

const schemaIn = (
  schemas: Readonly<Record<string, StructuredValueSchema>>,
  field: string,
) => (Object.hasOwn(schemas, field) ? schemas[field] : undefined);

/** Only the requested entity's serialized structured schemas enter an editor. */
export const structuredSchemaFor = (
  queryClient: QueryClient,
  entity: Entity,
  field: string,
): StructuredValueSchema | undefined =>
  schemaIn(entityMetadata(queryClient, entity).structuredSchemas, field);

/** Reads a declared structured-field schema from the entity cache or throws the coverage diagnostic. */
export function useRequiredStructuredFieldSchema(
  entity: Entity,
  field: string,
): StructuredValueSchema {
  const queryClient = useQueryClient();
  const schema = structuredSchemaFor(queryClient, entity, field);
  if (schema === undefined)
    throw new Error(
      `${entity}.${field} is a structured-field with no valueSchema; classify it in nativeCoverage.structuredField`,
    );
  return schema;
}

/** A bespoke form's structured field, read once its entity's metadata is admitted. */
export function useStructuredSchema(
  entity: Entity,
  field: string,
): StructuredValueSchema {
  const schema = schemaIn(useEntityMetadata(entity).structuredSchemas, field);
  if (schema === undefined)
    throw new Error(
      `${entity}.${field} is a structured field with no valueSchema.`,
    );
  return schema;
}
