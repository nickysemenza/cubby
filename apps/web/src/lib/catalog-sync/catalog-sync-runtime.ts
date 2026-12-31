import type { SearchableEntity } from "@cubby/schemas/search";
import { createClientOnlyFn } from "@tanstack/react-start";
import { useMemo, useSyncExternalStore } from "react";

import { subscribeHouseholdChangeWake } from "~/integrations/tanstack-query/database-changes";
import {
  getMutationAttemptActorScope,
  isKnownActorScope,
  subscribeMutationAttemptActorScope,
} from "~/integrations/tanstack-query/mutation-attempt";

import type {
  CatalogLocalSearchOptions,
  CatalogLocalSearchResult,
} from "./catalog-search-index";
import {
  buildCatalogScopeDescriptor,
  isCatalogSyncEntity,
  type CatalogSyncSnapshot,
} from "./catalog-types";

/**
 * Strictly client-only dynamic import boundary so Cloudflare Worker SSR
 * bundles (`pnpm build` + `check-server-closure`) NEVER pull in TanStack DB,
 * OPFS workers, or WA-SQLite WASM.
 */
const loadCatalogBrowserRuntime = createClientOnlyFn(
  () => import("./catalog-browser-runtime"),
);

const IDLE_SNAPSHOT: CatalogSyncSnapshot = {
  phase: "idle",
  backend: null,
  scopeKey: null,
  itemCount: 0,
  bootstrapped: false,
  cursor: null,
  serverRevision: null,
  lastError: null,
  version: 0,
};

export interface CatalogSearchProvider {
  getSnapshot(): CatalogSyncSnapshot;
  search(
    query: string,
    options?: CatalogLocalSearchOptions,
  ): CatalogLocalSearchResult;
  triggerSync(): Promise<void>;
  dispose(options?: { destroyStorage?: boolean }): Promise<void>;
}

let activeProvider: CatalogSearchProvider | null = null;
let activeScopeKey: string | null = null;
let currentSnapshot: CatalogSyncSnapshot = IDLE_SNAPSHOT;
let bootSequence = 0;
let bootAbortController: AbortController | null = null;
let mountCount = 0;
let lifecycleCleanup: (() => void) | null = null;
let externalOverride: CatalogSearchProvider | null = null;
let externalSnapshot: CatalogSyncSnapshot | null = null;

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function setSnapshot(next: CatalogSyncSnapshot): void {
  currentSnapshot = next;
  notifyListeners();
}

function getEffectiveProvider(): CatalogSearchProvider | null {
  return externalOverride ?? activeProvider;
}

function getCatalogSyncSnapshot(): CatalogSyncSnapshot {
  if (externalOverride) {
    const next = externalOverride.getSnapshot();
    if (
      externalSnapshot &&
      externalSnapshot.version === next.version &&
      externalSnapshot.itemCount === next.itemCount &&
      externalSnapshot.phase === next.phase &&
      externalSnapshot.bootstrapped === next.bootstrapped &&
      externalSnapshot.cursor === next.cursor
    ) {
      return externalSnapshot;
    }
    externalSnapshot = next;
    return next;
  }
  return currentSnapshot;
}

function subscribeCatalogSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Override the active catalog search provider (primarily for UI tests that
 * verify instant local search + server merge deterministically). Returns a
 * restore function.
 */
export function bindCatalogSearchProvider(
  provider: CatalogSearchProvider | null,
): () => void {
  externalOverride = provider;
  externalSnapshot = provider ? provider.getSnapshot() : null;
  notifyListeners();
  return () => {
    if (externalOverride === provider) {
      externalOverride = null;
      externalSnapshot = null;
      notifyListeners();
    }
  };
}

function triggerActiveSync(): void {
  const provider = getEffectiveProvider();
  if (!provider) return;
  void provider.triggerSync().catch(() => {
    // SILENT: sync errors are captured on the engine snapshot (`lastError`).
  });
}

async function stopActiveProvider(options?: {
  destroyStorage?: boolean;
}): Promise<void> {
  bootSequence += 1;
  bootAbortController?.abort();
  bootAbortController = null;

  const previous = activeProvider;
  activeProvider = null;
  activeScopeKey = null;
  setSnapshot({
    ...IDLE_SNAPSHOT,
    version: currentSnapshot.version + 1,
  });

  if (previous) {
    await previous.dispose(options);
  } else if (options?.destroyStorage && typeof window !== "undefined") {
    try {
      const runtime = await loadCatalogBrowserRuntime();
      await runtime.purgeStaleCatalogDatabase(null);
    } catch {
      // SILENT: best-effort storage cleanup on sign-out.
    }
  }
}

async function reconcileActorScope(memberUserId: string | null): Promise<void> {
  if (typeof window === "undefined") return;
  if (!memberUserId || !isKnownActorScope(memberUserId)) {
    await stopActiveProvider({ destroyStorage: true });
    return;
  }

  const origin = window.location.origin;
  const descriptor = buildCatalogScopeDescriptor({ origin, memberUserId });
  if (activeScopeKey === descriptor.scopeKey && activeProvider) {
    triggerActiveSync();
    return;
  }

  // Member or origin changed: drop previous local catalog state immediately.
  const hadDifferentScope =
    activeScopeKey !== null && activeScopeKey !== descriptor.scopeKey;
  await stopActiveProvider({ destroyStorage: hadDifferentScope });

  const myBoot = ++bootSequence;
  const controller = new AbortController();
  bootAbortController = controller;
  activeScopeKey = descriptor.scopeKey;

  try {
    const runtime = await loadCatalogBrowserRuntime();
    if (myBoot !== bootSequence || controller.signal.aborted) return;

    const engine = await runtime.createBrowserCatalogSyncEngine({
      origin,
      memberUserId,
      signal: controller.signal,
      onChange: (snapshot) => {
        if (activeProvider === engine) {
          setSnapshot(snapshot);
        }
      },
    });

    if (myBoot !== bootSequence || controller.signal.aborted) {
      await engine.dispose();
      return;
    }

    activeProvider = engine;
    setSnapshot(engine.getSnapshot());
  } catch (error) {
    if (myBoot !== bootSequence || controller.signal.aborted) return;
    activeScopeKey = null;
    setSnapshot({
      ...IDLE_SNAPSHOT,
      phase: "error",
      lastError: error,
      version: currentSnapshot.version + 1,
    });
  }
}

/**
 * Start and keep the browser on-device catalog sync alive while an
 * authenticated shell is mounted. Listens to:
 * - Actor scope changes (auto-start on sign-in, wipe on sign-out/member switch)
 * - Doorbell `household.changed` wake-only signal
 * - Tab `visibilitychange` (`visible`) and browser `online` events
 */
export function startCatalogSyncLifecycle(): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  mountCount += 1;
  if (mountCount === 1) {
    const unsubscribeActor = subscribeMutationAttemptActorScope((userId) => {
      void reconcileActorScope(userId);
    });
    const unsubscribeDoorbell = subscribeHouseholdChangeWake(() => {
      triggerActiveSync();
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerActiveSync();
      }
    };
    const onOnline = () => {
      if (document.visibilityState === "visible") {
        triggerActiveSync();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);

    lifecycleCleanup = () => {
      unsubscribeActor();
      unsubscribeDoorbell();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
    };

    const currentActor = getMutationAttemptActorScope();
    if (isKnownActorScope(currentActor)) {
      void reconcileActorScope(currentActor);
    }
  } else {
    const currentActor = getMutationAttemptActorScope();
    if (isKnownActorScope(currentActor)) {
      void reconcileActorScope(currentActor);
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    mountCount = Math.max(0, mountCount - 1);
    if (mountCount === 0) {
      lifecycleCleanup?.();
      lifecycleCleanup = null;
      // If the user signed out before unmount, storage was already destroyed by
      // reconcileActorScope(null). On normal page unmount keep local cache.
      const actor = getMutationAttemptActorScope();
      void stopActiveProvider({ destroyStorage: !isKnownActorScope(actor) });
    }
  };
}

export interface UseLocalCatalogSearchResult {
  readonly active: boolean;
  readonly snapshot: CatalogSyncSnapshot;
  readonly result: CatalogLocalSearchResult | null;
}

/**
 * Synchronously evaluate the local on-device catalog index (<5ms, zero
 * debounce) whenever the catalog has hydrated or started populating, and the
 * requested scope includes replicated catalog kinds.
 */
export function useLocalCatalogSearch(
  query: string,
  entityKind: SearchableEntity | undefined,
  limit = 12,
): UseLocalCatalogSearchResult {
  const snapshot = useSyncExternalStore(
    subscribeCatalogSync,
    getCatalogSyncSnapshot,
    () => IDLE_SNAPSHOT,
  );
  const trimmed = query.trim();
  const hasLocalData = snapshot.bootstrapped || snapshot.itemCount > 0;
  const scopeEligible = !entityKind || isCatalogSyncEntity(entityKind);
  const active = hasLocalData && scopeEligible && trimmed.length > 0;

  const result = useMemo(() => {
    if (!active || snapshot.version < 0) return null;
    const provider = getEffectiveProvider();
    if (!provider) return null;
    return provider.search(trimmed, { entityKind, limit });
  }, [active, entityKind, limit, snapshot.version, trimmed]);

  return {
    active,
    snapshot,
    result,
  };
}
