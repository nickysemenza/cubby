import type { Entity } from "@cubby/schemas/entity";
import type { GeneratedListFieldPresentation } from "@cubby/schemas/entity-projection-types";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import {
  queryOptions,
  type QueryClient,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { createIsomorphicFn } from "@tanstack/react-start";

import type {
  EntityMetadataSlice,
  EntityMetadataByEntity,
} from "~/entity/generated/entity-metadata-types.gen";
import {
  loadBrowserEntityMetadata,
  loadEntityAttributeIcons,
} from "~/entity/metadata-loader";
import type {
  DependencyMetadataSlice,
  EntityMetadataBundle,
} from "~/entity/model/metadata-types";
import { preloadEntityWebPlugin } from "~/entity/plugin-loader-core";

const readEntityMetadata = createIsomorphicFn()
  .server(async (entity: Entity): Promise<EntityMetadataBundle> => {
    const [{ loadEntityMetadata }] = await Promise.all([
      import("~/server/entity-kernel/metadata/read.boundary"),
      preloadEntityWebPlugin(entity),
      // Server-rendered attribute glyphs must match the hydrated ones.
      loadEntityAttributeIcons(entity),
    ]);
    return loadEntityMetadata(entity);
  })
  .client(loadBrowserEntityMetadata);

const metadataKey = (entity: Entity) => ["entity-metadata", entity] as const;

/** The compiled field vocabulary is shared by every list surface. */
export function listFieldPresentation(
  queryClient: QueryClient,
  entity: Entity,
  key: string,
): GeneratedListFieldPresentation | undefined {
  const fields: Readonly<Record<string, GeneratedListFieldPresentation>> =
    entityMetadata(queryClient, entity).listFields.presentation;
  return fields[key];
}

/** Saved aliases stay addressable while menus select their canonical choice. */
export function listGroupingMenuKey(
  queryClient: QueryClient,
  entity: Entity,
  key: string,
): string {
  const group = listFieldPresentation(queryClient, entity, key)?.group;
  return group?.supported ? group.key : key;
}
export type EntityMetadataFor<E extends Entity> = EntityMetadataByEntity[E];

/** Metadata belongs to this document's QueryClient, just like its SSR data.
 * Complete bundles stay query data; the router transports only their admission
 * identities and restores the same bundles from immutable public chunks. */
export const entityMetadataQueryOptions = (entity: Entity) =>
  queryOptions({
    queryKey: metadataKey(entity),
    queryFn: () => readEntityMetadata(entity),
    staleTime: Infinity,
    gcTime: Infinity,
  });

export async function ensureEntityMetadata(
  queryClient: QueryClient,
  entity: Entity,
) {
  // A dependency slice alone never proves its own dependencies are present.
  await queryClient.ensureQueryData(entityMetadataQueryOptions(entity));
  return entityMetadata(queryClient, entity);
}

/**
 * An entity's metadata when this document has admitted it, else undefined.
 * For surfaces that mix entity kinds (the Records roster) and must render a
 * row whose kind's metadata no loader fetched.
 */
export function peekEntityMetadata(
  queryClient: QueryClient,
  entity: Entity,
): EntityMetadataSlice | DependencyMetadataSlice | undefined {
  const bundle = queryClient.getQueryData(
    entityMetadataQueryOptions(entity).queryKey,
  );
  if (bundle?.primary.entity === entity) return bundle.primary;
  // Only bundles explicitly admitted to this document participate; this never
  // imports or hydrates the entity catalog or follows dependencies recursively.
  for (const [, admitted] of queryClient.getQueriesData<EntityMetadataBundle>({
    queryKey: ["entity-metadata"],
  })) {
    const dependency = admitted?.dependencies.find(
      (slice) => slice.entity === entity,
    );
    if (dependency) return dependency;
  }
  return undefined;
}

/** Loaders admit metadata before synchronous filter/editor compilation. */
export function entityMetadata<E extends Entity>(
  queryClient: QueryClient,
  entity: E,
): EntityMetadataFor<E>;
export function entityMetadata(
  queryClient: QueryClient,
  entity: Entity,
): EntityMetadataSlice {
  const metadata = peekEntityMetadata(queryClient, entity);
  if (metadata) {
    // SAFETY: primary routes admit full `EntityMetadataSlice`; dependency reads
    // only touch `entity`, `descriptor`, `summary`, and `fields`.
    return metadata as EntityMetadataSlice;
  }
  throw new Error(`Metadata for ${entity} must be loaded before use`);
}

export function useEntityMetadata<E extends Entity>(
  entity: E,
): EntityMetadataFor<E> {
  const queryClient = useQueryClient();
  useSuspenseQuery(entityMetadataQueryOptions(entity));
  return entityMetadata(queryClient, entity);
}

/**
 * A field's attribute icon by its key, else its label, when this document has
 * admitted the entity's metadata; undefined otherwise. For surfaces that name
 * fields outside a field-driven layout (merge decisions, audit diffs,
 * suggestions), so each can fall back without loading metadata.
 */
export function fieldAttributeIcon(
  queryClient: QueryClient,
  entity: Entity,
  keyOrLabel: string,
): CrossPlatformIconName | undefined {
  const fields = peekEntityMetadata(queryClient, entity)?.fields.fields;
  if (!fields) return undefined;
  const label = keyOrLabel.toLocaleLowerCase();
  return (
    fields.find((field) => field.key === keyOrLabel) ??
    fields.find((field) => field.label.toLocaleLowerCase() === label)
  )?.icon;
}
