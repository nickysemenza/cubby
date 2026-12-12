import type { Entity } from "@cubby/schemas/entity";

import type { EntityMetadataByEntity } from "../generated/entity-metadata-types.gen";
export type EntityMetadataSlice = EntityMetadataByEntity[Entity];

/**
 * Lightweight dependency projection loaded on the browser for referenced entities.
 * Excludes primary-only list/filter/connection/editor payloads (`filterDescriptors`,
 * `listFields`, `connections`, `relatedViews`, `structuredSchemas`, `createDefaults`,
 * `sort`, `editIntents`); opening the entity as primary loads its full slice on demand.
 */
export type DependencyMetadataSlice<E extends Entity = Entity> = Pick<
  EntityMetadataByEntity[E],
  "entity" | "descriptor" | "summary" | "fields"
>;
