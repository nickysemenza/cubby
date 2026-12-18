import type { Entity } from "@cubby/schemas/entity";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";

export type RawEntityPluginLoader = (
  entity: Entity,
) => Promise<{ readonly entity: Entity } | null>;

let pluginLoader: RawEntityPluginLoader | undefined;
const loadedPlugins = new Map<Entity, { readonly entity: Entity }>();
const inFlightPlugins = new Map<Entity, Promise<{ readonly entity: Entity }>>();

export function setRawEntityPluginLoader(loader: RawEntityPluginLoader): void {
  pluginLoader = loader;
}

export function hasRawEntityPluginLoader(): boolean {
  return pluginLoader !== undefined;
}

export function getRawEntityWebPlugin(
  entity: Entity,
): { readonly entity: Entity } | undefined {
  return loadedPlugins.get(entity);
}

export function loadedRawEntityWebPlugins(): ReadonlyMap<
  Entity,
  { readonly entity: Entity }
> {
  return loadedPlugins;
}

export function ensureRawEntityWebPlugin(
  entity: Entity,
): Promise<{ readonly entity: Entity }> {
  const existing = loadedPlugins.get(entity);
  if (existing !== undefined) return Promise.resolve(existing);
  const loader = pluginLoader;
  if (loader === undefined) {
    return Promise.resolve({ entity });
  }
  const inFlight = inFlightPlugins.get(entity);
  if (inFlight !== undefined) return inFlight;
  const promise = loader(entity)
    .then((plugin) => {
      const resolved = plugin ?? { entity };
      loadedPlugins.set(entity, resolved);
      inFlightPlugins.delete(entity);
      return resolved;
    })
    .catch((error: unknown) => {
      inFlightPlugins.delete(entity);
      throw error;
    });
  inFlightPlugins.set(entity, promise);
  return promise;
}

/** Preloads an entity's web plugin without pulling plugin UI types into metadata loaders. */
export async function preloadEntityWebPlugin(entity: Entity): Promise<void> {
  await ensureRawEntityWebPlugin(entity);
}

export async function preloadAllEntityWebPlugins(): Promise<void> {
  await Promise.all(
    ENTITY_KEYS.map((entity) => ensureRawEntityWebPlugin(entity)),
  );
}
