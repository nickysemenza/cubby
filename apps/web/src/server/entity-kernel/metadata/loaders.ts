import type { Entity } from "@cubby/schemas/entity";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";

import { freezeMetadata } from "~/entity/immutable-metadata";
import type { EntityMetadataSlice } from "~/entity/model/metadata-types";

type MetadataModule = { metadata: EntityMetadataSlice };
// oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the metadata loader is a sanctioned per-entity lazy glob.
const modules = import.meta.glob<MetadataModule>(
  "../../../../../../packages/schemas/src/generated/entity-metadata.*.gen.ts",
);
// SAFETY: the generated metadata modules use exactly the declaration key roster.
export const entityMetadataLoaders = Object.fromEntries(
  ENTITY_KEYS.map((entity) => [
    entity,
    async () => {
      const loader =
        modules[
          `../../../../../../packages/schemas/src/generated/entity-metadata.${entity}.gen.ts`
        ];
      if (!loader) throw new Error(`No metadata module for ${entity}`);
      const { metadata } = await loader();
      return freezeMetadata(metadata);
    },
  ]),
) as Record<Entity, () => Promise<EntityMetadataSlice>>;
