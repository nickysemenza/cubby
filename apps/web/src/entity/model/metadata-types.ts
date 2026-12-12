import type { EntityMetadataSlice } from "@cubby/schemas/entity-metadata-types";

export type { EntityMetadataSlice };

/**
 * Lightweight dependency projection loaded on the browser for referenced entities.
 * Excludes primary-only list/filter/connection/editor payloads (`filterDescriptors`,
 * `listFields`, `connections`, `relatedViews`, `structuredSchemas`, `createDefaults`,
 * `sort`, `editIntents`); opening the entity as primary loads its full slice on demand.
 */
export type DependencyMetadataSlice = Pick<
  EntityMetadataSlice,
  "entity" | "descriptor" | "summary" | "fields"
>;

export type EntityMetadataBundle = {
  primary: EntityMetadataSlice;
  dependencies: readonly DependencyMetadataSlice[];
};
