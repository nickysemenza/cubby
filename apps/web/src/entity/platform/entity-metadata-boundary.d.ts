import type { Entity } from "@cubby/schemas/entity";

import type {
  OverrideRow,
  SchemaEntity,
  SchemaOverview,
} from "~/entity/platform/entity-schema-model";

/**
 * Type-only boundary for `#web/entity-metadata-boundary` so the browser
 * program never traces server schema-presentation implementations.
 */
export declare function loadSchemaOverview(): Promise<SchemaOverview>;
export declare function loadSchemaOverrides(): Promise<OverrideRow[]>;
export declare function loadSchemaEntity(entity: Entity): Promise<SchemaEntity>;
