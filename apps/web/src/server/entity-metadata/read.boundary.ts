import type { Entity } from "@cubby/schemas/entity";

import type {
  SchemaOverview,
  SchemaEntity,
  OverrideRow,
} from "~/entity/platform/entity-schema-model";

import * as implementation from "./schema-presentation.server";

/** Annotated declarations keep server implementations outside the client checker.
 * The real handlers still demand-load and validate the canonical sources. */
export async function loadSchemaOverview(): Promise<SchemaOverview> {
  return implementation.loadSchemaOverview();
}
export async function loadSchemaOverrides(): Promise<OverrideRow[]> {
  return implementation.loadSchemaOverrides();
}
export async function loadSchemaEntity(entity: Entity): Promise<SchemaEntity> {
  return implementation.loadSchemaEntity(entity);
}
