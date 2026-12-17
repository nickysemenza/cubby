import type { Entity } from "@cubby/schemas/entity";
import { entityMetadataDependencies } from "@cubby/schemas/entity-roster";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";

import { CORE_ATTRIBUTE_ICONS } from "~/entity/generated/core-attribute-icons.gen";
import { ENTITY_ICONS } from "~/entity/generated/entity-icon-data.gen";
import { freezeMetadata } from "~/entity/immutable-metadata";
import type {
  DependencyMetadataSlice,
  EntityMetadataBundle,
  EntityMetadataSlice,
} from "~/entity/model/metadata-types";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { registerAttributeIcons } from "~/ui/domain/attribute-icon";
import type { Icon } from "~/ui/icon";

type MetadataModule = { metadata: EntityMetadataSlice };
type DescriptorModule = { descriptor: EntityMetadataSlice["descriptor"] };
type SummaryModule = { summary: EntityMetadataSlice["summary"] };
type FieldsModule = { fields: EntityMetadataSlice["fields"] };
type AttributeIconModule = { attributeIcons: Readonly<Record<string, Icon>> };

// Core and entity glyphs are eager so cold and embedded surfaces draw at once.
registerAttributeIcons(ENTITY_ICONS);
registerAttributeIcons(CORE_ATTRIBUTE_ICONS);

/**
 * Registers the attribute glyphs one entity's compiled fields name. Each
 * entity's chunk imports only its own leaves; core glyphs are already eager.
 */
export async function loadEntityAttributeIcons(entity: Entity): Promise<void> {
  const { attributeIcons }: AttributeIconModule = await import(
    `./generated/attribute-icon-data.${entity}.gen.ts`
  );
  registerAttributeIcons(attributeIcons);
}

// Relative template imports, not `import.meta.glob`: Playwright fixtures load
// this module under Node, and Vite still splits one chunk per entity.
// SAFETY: the generated metadata modules use exactly the declaration key roster.
export const publicEntityMetadataLoaders = Object.fromEntries(
  ENTITY_KEYS.map((entity) => [
    entity,
    async () => {
      const metadataPromise: Promise<MetadataModule> = import(
        `../../../../packages/schemas/src/generated/entity-metadata.${entity}.gen.ts`
      );
      const [{ metadata }] = await Promise.all([
        metadataPromise,
        loadEntityAttributeIcons(entity),
      ]);
      return freezeMetadata(metadata);
    },
  ]),
) as Record<Entity, () => Promise<EntityMetadataSlice>>;

// Dependency entities only need `descriptor`, `summary`, and `fields` — never
// the heavy `filterDescriptors`, `listFields.presentation`, `connections`, or
// `structuredSchemas` payload that `entity-metadata.<entity>.gen.ts` carries.
// SAFETY: the generated projection modules use exactly the declaration key roster.
const publicEntityDependencyMetadataLoaders = Object.fromEntries(
  ENTITY_KEYS.map((entity) => [
    entity,
    async (): Promise<DependencyMetadataSlice> => {
      const descriptorPromise: Promise<DescriptorModule> = import(
        `../../../../packages/schemas/src/generated/entity-metadata-descriptor.${entity}.gen.ts`
      );
      const summaryPromise: Promise<SummaryModule> = import(
        `../../../../packages/schemas/src/generated/entity-metadata-summary.${entity}.gen.ts`
      );
      const fieldsPromise: Promise<FieldsModule> = import(
        `../../../../packages/schemas/src/generated/entity-metadata-fields.${entity}.gen.ts`
      );
      const [{ descriptor }, { summary }, { fields }] = await Promise.all([
        descriptorPromise,
        summaryPromise,
        fieldsPromise,
      ]);
      // SAFETY: each leaf projection was generated for this exact entity key.
      return freezeMetadata({
        entity,
        descriptor,
        summary,
        fields,
      } as DependencyMetadataSlice);
    },
  ]),
) as Record<Entity, () => Promise<DependencyMetadataSlice>>;

/**
 * Admits the full primary metadata slice plus lightweight projection slices
 * (`descriptor`, `summary`, `fields`) for direct dependencies. Opening a
 * dependency as primary loads its full slice on demand.
 */
export async function loadBrowserEntityMetadata(
  entity: Entity,
): Promise<EntityMetadataBundle> {
  const [primary, dependencies] = await Promise.all([
    publicEntityMetadataLoaders[entity](),
    Promise.all(
      entityMetadataDependencies[entity].map((dependency) =>
        publicEntityDependencyMetadataLoaders[dependency](),
      ),
    ),
    ensureEntityWebPlugin(entity),
  ]);
  return { primary, dependencies };
}
