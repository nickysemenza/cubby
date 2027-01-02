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

export interface CatalogBrowserRuntimeModule {
  createBrowserCatalogSyncEngine(options: {
    origin: string;
    memberUserId: string;
    signal?: AbortSignal;
    onChange: (snapshot: CatalogSyncSnapshot) => void;
  }): Promise<CatalogSearchProvider>;
  purgeCatalogDatabases(
    databaseNames: readonly string[],
    options?: { keepDatabaseName?: string | null },
  ): Promise<void>;
}

interface CatalogSyncRuntimeDeps {
  readonly getOrigin: () => string | null;
  readonly isKnownActor?: (userId: string | null) => userId is string;
  readonly loadBrowserRuntime: () => Promise<CatalogBrowserRuntimeModule>;
}

interface CatalogSyncRuntimeController {
  getSnapshot(): CatalogSyncSnapshot;
  getActiveProvider(): CatalogSearchProvider | null;
  getActiveScopeKey(): string | null;
  getLastActiveDatabaseName(): string | null;
  subscribe(listener: () => void): () => void;
  bindExternalProvider(provider: CatalogSearchProvider | null): () => void;
  triggerActiveSync(): void;
  stopActiveProvider(options?: { destroyStorage?: boolean }): Promise<void>;
  reconcileActorScope(memberUserId: string | null): Promise<void>;
}

export function createCatalogSyncRuntime(
  deps: CatalogSyncRuntimeDeps,
): CatalogSyncRuntimeController {
  const checkKnownActor = deps.isKnownActor ?? isKnownActorScope;

  let activeProvider: CatalogSearchProvider | null = null;
  let activeScopeKey: string | null = null;
  let desiredScopeKey: string | null = null;
  let destroyOnSupersede = false;
  let lastActiveDatabaseName: string | null = null;
  const sessionDatabaseNames = new Set<string>();
  let currentSnapshot: CatalogSyncSnapshot = IDLE_SNAPSHOT;
  let generation = 0;
  let bootAbortController: AbortController | null = null;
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

  function getSnapshot(): CatalogSyncSnapshot {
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

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function bindExternalProvider(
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

  function detachActiveProvider(): {
    previousProvider: CatalogSearchProvider | null;
    previousDatabaseName: string | null;
  } {
    bootAbortController?.abort();
    bootAbortController = null;

    const previousProvider = activeProvider;
    const previousDatabaseName = lastActiveDatabaseName;
    activeProvider = null;
    activeScopeKey = null;

    setSnapshot({
      ...IDLE_SNAPSHOT,
      version: currentSnapshot.version + 1,
    });

    return { previousProvider, previousDatabaseName };
  }

  function collectDatabaseNamesToWipe(extra: string | null): string[] {
    const names = new Set<string>(sessionDatabaseNames);
    if (extra) names.add(extra);
    if (lastActiveDatabaseName) names.add(lastActiveDatabaseName);
    return [...names];
  }

  async function stopActiveProvider(options?: {
    destroyStorage?: boolean;
  }): Promise<void> {
    const destroyStorage = options?.destroyStorage ?? false;
    // Increment generation synchronously BEFORE any await so older overlapping
    // reconciliations cannot resume later and install a superseded scope.
    const runGeneration = ++generation;
    desiredScopeKey = null;
    destroyOnSupersede = destroyStorage;

    const { previousProvider, previousDatabaseName } = detachActiveProvider();
    const databasesToWipe = destroyStorage
      ? collectDatabaseNamesToWipe(previousDatabaseName)
      : [];
    if (destroyStorage) {
      lastActiveDatabaseName = null;
      sessionDatabaseNames.clear();
    }

    let previousDisposeFailed = false;
    if (previousProvider) {
      try {
        await previousProvider.dispose({ destroyStorage });
      } catch {
        // SILENT: fall through to explicit backend wipe if previous disposal fails.
        previousDisposeFailed = true;
      }
    }

    if (!destroyStorage || !deps.getOrigin()) return;

    const remainingToWipe =
      previousProvider && !previousDisposeFailed && previousDatabaseName
        ? databasesToWipe.filter((name) => name !== previousDatabaseName)
        : databasesToWipe;

    if (
      !previousProvider ||
      previousDisposeFailed ||
      remainingToWipe.length > 0
    ) {
      try {
        const runtime = await deps.loadBrowserRuntime();
        const keepDatabaseName =
          runGeneration === generation ? null : lastActiveDatabaseName;
        await runtime.purgeCatalogDatabases(remainingToWipe, {
          keepDatabaseName,
        });
      } catch {
        // SILENT: best-effort storage cleanup on sign-out.
      }
    }
  }

  async function reconcileActorScope(
    memberUserId: string | null,
  ): Promise<void> {
    const origin = deps.getOrigin();
    if (!origin) return;

    // Capture desired scope synchronously BEFORE any await.
    const knownActor =
      memberUserId && checkKnownActor(memberUserId) ? memberUserId : null;

    if (!knownActor) {
      await stopActiveProvider({ destroyStorage: true });
      return;
    }

    const descriptor = buildCatalogScopeDescriptor({
      origin,
      memberUserId: knownActor,
    });

    if (
      activeScopeKey === descriptor.scopeKey &&
      desiredScopeKey === descriptor.scopeKey &&
      activeProvider
    ) {
      triggerActiveSync();
      return;
    }

    // If a boot for this exact scope is already in flight, let it finish.
    if (
      desiredScopeKey === descriptor.scopeKey &&
      bootAbortController !== null &&
      !bootAbortController.signal.aborted &&
      !activeProvider
    ) {
      return;
    }

    // Increment generation synchronously BEFORE any await so overlapping
    // transitions (`A -> B -> sign-out` or `A -> B -> C`) never allow an older
    // reconciliation to resume after teardown and resurrect a superseded scope.
    const runGeneration = ++generation;
    const previousScopeKey = activeScopeKey;
    const previousDesiredScopeKey = desiredScopeKey;
    const previousDatabaseName = lastActiveDatabaseName;
    const hadDifferentScope =
      (previousScopeKey !== null && previousScopeKey !== descriptor.scopeKey) ||
      (previousDesiredScopeKey !== null &&
        previousDesiredScopeKey !== descriptor.scopeKey);

    desiredScopeKey = descriptor.scopeKey;
    destroyOnSupersede = false;

    const { previousProvider } = detachActiveProvider();
    const controller = new AbortController();
    bootAbortController = controller;

    // Remember the incoming scope's deterministic databaseName immediately in
    // memory so sign-out wipes both persistence backends even if teardown runs
    // before the browser runtime finishes initializing.
    sessionDatabaseNames.add(descriptor.databaseName);
    lastActiveDatabaseName = descriptor.databaseName;

    try {
      if (previousProvider) {
        try {
          await previousProvider.dispose({ destroyStorage: hadDifferentScope });
        } catch {
          // SILENT: teardown failures from a superseded provider must not block the new scope.
        }
      } else if (
        hadDifferentScope &&
        previousDatabaseName &&
        previousDatabaseName !== descriptor.databaseName
      ) {
        try {
          const cleanupRuntime = await deps.loadBrowserRuntime();
          await cleanupRuntime.purgeCatalogDatabases([previousDatabaseName], {
            keepDatabaseName:
              runGeneration === generation
                ? descriptor.databaseName
                : lastActiveDatabaseName,
          });
        } catch {
          // SILENT: best-effort cleanup of a prior mid-boot scope.
        }
      }

      // Re-check generation after teardown await.
      if (runGeneration !== generation || controller.signal.aborted) {
        return;
      }

      const runtime = await deps.loadBrowserRuntime();

      // Re-check generation after dynamic import await.
      if (runGeneration !== generation || controller.signal.aborted) {
        return;
      }

      const engine = await runtime.createBrowserCatalogSyncEngine({
        origin,
        memberUserId: knownActor,
        signal: controller.signal,
        onChange: (snapshot) => {
          if (activeProvider === engine && runGeneration === generation) {
            setSnapshot(snapshot);
          }
        },
      });

      // Re-check generation after provider creation/initialization await.
      // If superseded, dispose the newly created runtime immediately without
      // installing it or publishing its snapshot.
      if (runGeneration !== generation || controller.signal.aborted) {
        const shouldDestroySuperseded =
          desiredScopeKey !== descriptor.scopeKey &&
          (desiredScopeKey !== null || destroyOnSupersede);
        try {
          await engine.dispose({ destroyStorage: shouldDestroySuperseded });
        } catch {
          // SILENT: best-effort disposal of superseded runtime.
        }
        return;
      }

      activeProvider = engine;
      activeScopeKey = descriptor.scopeKey;
      setSnapshot(engine.getSnapshot());
    } catch (error) {
      if (runGeneration !== generation || controller.signal.aborted) {
        return;
      }
      activeProvider = null;
      activeScopeKey = null;
      setSnapshot({
        ...IDLE_SNAPSHOT,
        phase: "error",
        lastError: error,
        version: currentSnapshot.version + 1,
      });
    } finally {
      if (bootAbortController === controller) {
        bootAbortController = null;
      }
    }
  }

  return {
    getSnapshot,
    getActiveProvider: getEffectiveProvider,
    getActiveScopeKey: () => activeScopeKey,
    getLastActiveDatabaseName: () => lastActiveDatabaseName,
    subscribe,
    bindExternalProvider,
    triggerActiveSync,
    stopActiveProvider,
    reconcileActorScope,
  };
}

const defaultRuntime = createCatalogSyncRuntime({
  getOrigin: () =>
    typeof window !== "undefined" ? window.location.origin : null,
  loadBrowserRuntime: () => loadCatalogBrowserRuntime(),
});

let mountCount = 0;
let lifecycleCleanup: (() => void) | null = null;

/**
 * Override the active catalog search provider (primarily for UI tests that
 * verify instant local search + server merge deterministically). Returns a
 * restore function.
 */
export function bindCatalogSearchProvider(
  provider: CatalogSearchProvider | null,
): () => void {
  return defaultRuntime.bindExternalProvider(provider);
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
      void defaultRuntime.reconcileActorScope(userId);
    });
    const unsubscribeDoorbell = subscribeHouseholdChangeWake(() => {
      defaultRuntime.triggerActiveSync();
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        defaultRuntime.triggerActiveSync();
      }
    };
    const onOnline = () => {
      if (document.visibilityState === "visible") {
        defaultRuntime.triggerActiveSync();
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
      void defaultRuntime.reconcileActorScope(currentActor);
    }
  } else {
    const currentActor = getMutationAttemptActorScope();
    if (isKnownActorScope(currentActor)) {
      void defaultRuntime.reconcileActorScope(currentActor);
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
      void defaultRuntime.stopActiveProvider({
        destroyStorage: !isKnownActorScope(actor),
      });
    }
  };
}

interface UseLocalCatalogSearchResult {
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
    defaultRuntime.subscribe,
    defaultRuntime.getSnapshot,
    () => IDLE_SNAPSHOT,
  );
  const trimmed = query.trim();
  const hasLocalData = snapshot.bootstrapped || snapshot.itemCount > 0;
  const scopeEligible = !entityKind || isCatalogSyncEntity(entityKind);
  const active = hasLocalData && scopeEligible && trimmed.length > 0;

  const result = useMemo(() => {
    if (!active) return null;
    const provider = defaultRuntime.getActiveProvider();
    if (!provider) return null;
    return provider.search(trimmed, { entityKind, limit });
    // snapshot.version invalidates the local search index when the external store updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, entityKind, limit, snapshot.version, trimmed]);

  return {
    active,
    snapshot,
    result,
  };
}
