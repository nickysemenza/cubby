import type { Entity } from "@cubby/schemas/entity";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";

import { freezeMetadata } from "~/entity/immutable-metadata";
import type { EntityMetadataSlice } from "~/entity/model/metadata-types";

type MetadataModule = { metadata: EntityMetadataSlice };
// Playwright fixtures also load this module directly in Node, outside Vite.
// A relative template import keeps the per-entity chunks in the Worker build.
// SAFETY: the generated metadata modules use exactly the declaration key roster.
export const entityMetadataLoaders = Object.fromEntries(
  ENTITY_KEYS.map((entity) => [
    entity,
    async () => {
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- load only the requested entity metadata in both Node and the Worker.
      const { metadata }: MetadataModule = await import(
        `../../../../../../packages/schemas/src/generated/entity-metadata.${entity}.gen.ts`
      );
      return freezeMetadata(metadata);
    },
  ]),
) as Record<Entity, () => Promise<EntityMetadataSlice>>;
