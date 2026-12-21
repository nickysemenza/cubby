import type { Entity } from "@cubby/schemas/entity";
import { use } from "react";

import {
  ensureRawEntityWebPlugin,
  getRawEntityWebPlugin,
  hasRawEntityPluginLoader,
  loadedRawEntityWebPlugins,
  preloadAllEntityWebPlugins,
  setRawEntityPluginLoader,
} from "./plugin-loader-core";
import type { AnyEntityWebPlugin } from "./plugin-types";

export type EntityWebPluginLoader = (
  entity: Entity,
) => Promise<AnyEntityWebPlugin | null>;

/**
 * Registers the feature-side dynamic plugin loader without `entity/` importing
 * `domains/`. Must run before `router.options.hydrate` so SSR hydration
 * preloads entity plugins alongside entity metadata.
 */
export function registerEntityPluginLoader(
  loader: EntityWebPluginLoader,
): void {
  setRawEntityPluginLoader(loader);
}

/** Synchronous read of a loaded entity web plugin (undefined if not yet loaded). */
export function getEntityWebPlugin(
  entity: Entity,
): AnyEntityWebPlugin | undefined {
  return getRawEntityWebPlugin(entity);
}

/** Snapshot of all currently loaded plugins (for manifest exhaustiveness tests and lookups). */
export function loadedEntityWebPlugins(): ReadonlyMap<
  Entity,
  AnyEntityWebPlugin
> {
  return loadedRawEntityWebPlugins();
}

/**
 * Loads and caches the web plugin for `entity` once. Concurrent calls share the
 * same in-flight promise. Resolves to an empty plugin shell if `entity` has no
 * custom plugin or if no loader is registered (unit tests without features).
 */
export function ensureEntityWebPlugin(
  entity: Entity,
): Promise<AnyEntityWebPlugin> {
  return ensureRawEntityWebPlugin(entity);
}

/** Loads every entity's web plugin in parallel (used by manifest coverage tests). */
export async function ensureAllEntityWebPlugins(): Promise<void> {
  await preloadAllEntityWebPlugins();
}

// A suspended read must consume the same thenable on retry, even after
// the loader has populated its synchronous cache. Preloaded routes skip it.
const suspendedPlugins = new Map<Entity, Promise<AnyEntityWebPlugin>>();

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
  const suspended = suspendedPlugins.get(entity);
  if (suspended) return use(suspended);
  const loaded = getEntityWebPlugin(entity);
  if (loaded !== undefined) return loaded;
  if (!hasRawEntityPluginLoader()) return undefined;
  const pending = ensureEntityWebPlugin(entity);
  suspendedPlugins.set(entity, pending);
  void pending.catch(() => suspendedPlugins.delete(entity));
  return use(pending);
}
