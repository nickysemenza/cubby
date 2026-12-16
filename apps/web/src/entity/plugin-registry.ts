import type { Entity } from "@cubby/schemas/entity";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";
import { use } from "react";

import type { AnyEntityWebPlugin } from "./plugin-types";

export type EntityWebPluginLoader = (
  entity: Entity,
) => Promise<AnyEntityWebPlugin | null>;

let pluginLoader: EntityWebPluginLoader | undefined;
const loadedPlugins = new Map<Entity, AnyEntityWebPlugin>();
const inFlightPlugins = new Map<Entity, Promise<AnyEntityWebPlugin>>();

/**
 * Registers the feature-side dynamic plugin loader without `entity/` importing
 * `domains/`. Must run before `router.options.hydrate` so SSR hydration
 * preloads entity plugins alongside entity metadata.
 */
export function registerEntityPluginLoader(
  loader: EntityWebPluginLoader,
): void {
  pluginLoader = loader;
}

/** Synchronous read of a loaded entity web plugin (undefined if not yet loaded). */
export function getEntityWebPlugin(
  entity: Entity,
): AnyEntityWebPlugin | undefined {
  return loadedPlugins.get(entity);
}

/** Snapshot of all currently loaded plugins (for manifest exhaustiveness tests and lookups). */
export function loadedEntityWebPlugins(): ReadonlyMap<
  Entity,
  AnyEntityWebPlugin
> {
  return loadedPlugins;
}

/**
 * Loads and caches the web plugin for `entity` once. Concurrent calls share the
 * same in-flight promise. Resolves to an empty plugin shell if `entity` has no
 * custom plugin or if no loader is registered (unit tests without features).
 */
export function ensureEntityWebPlugin(
  entity: Entity,
): Promise<AnyEntityWebPlugin> {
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
      const resolved: AnyEntityWebPlugin = plugin ?? { entity };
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

/** Loads every entity's web plugin in parallel (used by manifest coverage tests). */
export async function ensureAllEntityWebPlugins(): Promise<void> {
  await Promise.all(ENTITY_KEYS.map((entity) => ensureEntityWebPlugin(entity)));
}

/**
 * Suspense-ready plugin read for React components.
 * Fast path (SSR, SSR hydration, loaded routes): returns synchronously from
 * `loadedPlugins` with zero Suspense overhead.
 * Fallback path (lazy dialogs, relation tables, or palette): suspends via
 * React 19 `use()` until `ensureEntityWebPlugin(entity)` settles.
 */
export function useEntityWebPlugin(
  entity: Entity,
  enabled = true,
): AnyEntityWebPlugin | undefined {
  if (!enabled) return undefined;
  const loaded = loadedPlugins.get(entity);
  if (loaded !== undefined) return loaded;
  if (pluginLoader === undefined) return undefined;
  return use(ensureEntityWebPlugin(entity));
}
