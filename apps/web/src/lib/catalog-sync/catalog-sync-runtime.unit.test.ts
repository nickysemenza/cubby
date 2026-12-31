import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createBrowserCatalogSyncEngine,
  purgeCatalogDatabases,
  wipeCatalogPersistenceBackends,
} from "./catalog-browser-runtime";
import {
  createCatalogSyncRuntime,
  type CatalogBrowserRuntimeModule,
  type CatalogSearchProvider,
} from "./catalog-sync-runtime";
import {
  buildCatalogScopeDescriptor,
  type CatalogSyncSnapshot,
} from "./catalog-types";

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeSnapshot(scopeKey: string, version = 1): CatalogSyncSnapshot {
  return {
    phase: "ready",
    backend: "opfs-sqlite",
    scopeKey,
    itemCount: 3,
    bootstrapped: true,
    cursor: "cur-1",
    serverRevision: "1",
    lastError: null,
    version,
  };
}

function createMockProvider(
  scopeKey: string,
  disposeImpl?: (options?: { destroyStorage?: boolean }) => Promise<void>,
): CatalogSearchProvider & {
  disposeCalls: Array<{ destroyStorage?: boolean } | undefined>;
} {
  const disposeCalls: Array<{ destroyStorage?: boolean } | undefined> = [];
  const snapshot = makeSnapshot(scopeKey);
  return {
    disposeCalls,
    getSnapshot: () => snapshot,
    search: () => ({
      groups: [],
      countsByKind: {},
      totalMatchCount: 0,
      durationMs: 0,
    }),
    triggerSync: async () => {},
    dispose: async (options) => {
      disposeCalls.push(options);
      if (disposeImpl) {
        await disposeImpl(options);
      }
    },
  };
}

function createFakeStorageAndIdb() {
  const removedOpfsEntries: Array<{
    name: string;
    options?: FileSystemRemoveOptions;
  }> = [];
  const deletedIdbNames: string[] = [];

  const storage: Pick<StorageManager, "getDirectory"> = {
    async getDirectory() {
      return {
        async removeEntry(name: string, options?: FileSystemRemoveOptions) {
          removedOpfsEntries.push({ name, options });
        },
      } as unknown as FileSystemDirectoryHandle;
    },
  };

  const idbFactory = {
    deleteDatabase(name: string) {
      deletedIdbNames.push(name);
      const target = new EventTarget();
      queueMicrotask(() => {
        target.dispatchEvent(new Event("success"));
      });
      return target as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return {
    storage,
    idbFactory,
    removedOpfsEntries,
    deletedIdbNames,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createCatalogSyncRuntime generation race protection", () => {
  const ORIGIN = "https://cubby.test";
  const scopeA = buildCatalogScopeDescriptor({
    origin: ORIGIN,
    memberUserId: "member-a",
  });
  const scopeB = buildCatalogScopeDescriptor({
    origin: ORIGIN,
    memberUserId: "member-b",
  });
  const scopeC = buildCatalogScopeDescriptor({
    origin: ORIGIN,
    memberUserId: "member-c",
  });

  it("never resurrects scope B under overlapping A -> B -> sign-out when A teardown resolves last", async () => {
    const teardownA = createDeferred<void>();
    const providerA = createMockProvider(
      scopeA.scopeKey,
      () => teardownA.promise,
    );
    const createdMembers: string[] = [];
    const purgedCalls: Array<{
      names: readonly string[];
      keepDatabaseName?: string | null;
    }> = [];

    const browserRuntime: CatalogBrowserRuntimeModule = {
      async createBrowserCatalogSyncEngine(options) {
        createdMembers.push(options.memberUserId);
        if (options.memberUserId === "member-a") return providerA;
        return createMockProvider(
          buildCatalogScopeDescriptor({
            origin: options.origin,
            memberUserId: options.memberUserId,
          }).scopeKey,
        );
      },
      async purgeCatalogDatabases(names, options) {
        purgedCalls.push({
          names: [...names],
          keepDatabaseName: options?.keepDatabaseName,
        });
      },
    };

    const runtime = createCatalogSyncRuntime({
      getOrigin: () => ORIGIN,
      isKnownActor: (userId): userId is string => Boolean(userId),
      loadBrowserRuntime: async () => browserRuntime,
    });

    // Establish scope A.
    await runtime.reconcileActorScope("member-a");
    expect(runtime.getActiveScopeKey()).toBe(scopeA.scopeKey);
    expect(runtime.getActiveProvider()).toBe(providerA);

    // Start transition A -> B; blocks on deferred teardown of A.
    const transitionToB = runtime.reconcileActorScope("member-b");
    await vi.waitFor(() => {
      expect(providerA.disposeCalls).toHaveLength(1);
    });
    expect(providerA.disposeCalls[0]).toEqual({ destroyStorage: true });

    // Before A teardown finishes, user signs out.
    await runtime.reconcileActorScope(null);
    expect(runtime.getActiveProvider()).toBeNull();
    expect(runtime.getActiveScopeKey()).toBeNull();
    expect(runtime.getSnapshot().phase).toBe("idle");

    // Sign-out must have purged both tracked scope DB names (A and B).
    expect(purgedCalls.length).toBeGreaterThanOrEqual(1);
    const allPurged = purgedCalls.flatMap((c) => c.names);
    expect(allPurged).toContain(scopeA.databaseName);
    expect(allPurged).toContain(scopeB.databaseName);

    // Now A's deferred teardown resolves out of order: B MUST NOT boot or install!
    teardownA.resolve();
    await transitionToB;

    expect(createdMembers).toEqual(["member-a"]);
    expect(runtime.getActiveProvider()).toBeNull();
    expect(runtime.getActiveScopeKey()).toBeNull();
    expect(runtime.getSnapshot().phase).toBe("idle");
  });

  it("never installs scope B under overlapping A -> B -> C when A teardown resolves after C is active", async () => {
    const teardownA = createDeferred<void>();
    const providerA = createMockProvider(
      scopeA.scopeKey,
      () => teardownA.promise,
    );
    const providerC = createMockProvider(scopeC.scopeKey);
    const createdMembers: string[] = [];

    const browserRuntime: CatalogBrowserRuntimeModule = {
      async createBrowserCatalogSyncEngine(options) {
        createdMembers.push(options.memberUserId);
        if (options.memberUserId === "member-a") return providerA;
        if (options.memberUserId === "member-c") return providerC;
        return createMockProvider(scopeB.scopeKey);
      },
      async purgeCatalogDatabases() {},
    };

    const runtime = createCatalogSyncRuntime({
      getOrigin: () => ORIGIN,
      isKnownActor: (userId): userId is string => Boolean(userId),
      loadBrowserRuntime: async () => browserRuntime,
    });

    await runtime.reconcileActorScope("member-a");
    expect(runtime.getActiveProvider()).toBe(providerA);

    // Start A -> B (suspends on teardownA).
    const transitionToB = runtime.reconcileActorScope("member-b");
    await vi.waitFor(() => {
      expect(providerA.disposeCalls).toHaveLength(1);
    });

    // While A teardown is still pending, switch to C and let C finish booting.
    await runtime.reconcileActorScope("member-c");
    expect(runtime.getActiveProvider()).toBe(providerC);
    expect(runtime.getActiveScopeKey()).toBe(scopeC.scopeKey);

    // Now A's teardown resolves out of order: B MUST NOT replace C!
    teardownA.resolve();
    await transitionToB;

    expect(createdMembers).toEqual(["member-a", "member-c"]);
    expect(runtime.getActiveProvider()).toBe(providerC);
    expect(runtime.getActiveScopeKey()).toBe(scopeC.scopeKey);
    expect(providerC.disposeCalls).toHaveLength(0);
  });

  it("disposes a superseded runtime immediately if createBrowserCatalogSyncEngine resolves after sign-out or scope C", async () => {
    const createB = createDeferred<CatalogSearchProvider>();
    const createBStarted = createDeferred<void>();
    const providerA = createMockProvider(scopeA.scopeKey);
    const providerB = createMockProvider(scopeB.scopeKey);
    const providerC = createMockProvider(scopeC.scopeKey);

    const browserRuntime: CatalogBrowserRuntimeModule = {
      async createBrowserCatalogSyncEngine(options) {
        if (options.memberUserId === "member-a") return providerA;
        if (options.memberUserId === "member-b") {
          createBStarted.resolve();
          return await createB.promise;
        }
        return providerC;
      },
      async purgeCatalogDatabases() {},
    };

    const runtime = createCatalogSyncRuntime({
      getOrigin: () => ORIGIN,
      isKnownActor: (userId): userId is string => Boolean(userId),
      loadBrowserRuntime: async () => browserRuntime,
    });

    await runtime.reconcileActorScope("member-a");
    const transitionToB = runtime.reconcileActorScope("member-b");

    // Wait until B has actually entered createBrowserCatalogSyncEngine.
    await createBStarted.promise;

    // Switch to C before B's engine creation finishes.
    await runtime.reconcileActorScope("member-c");
    expect(runtime.getActiveProvider()).toBe(providerC);

    // Now B's engine resolves late: it must be disposed immediately without installing!
    createB.resolve(providerB);
    await transitionToB;

    expect(providerB.disposeCalls).toEqual([{ destroyStorage: true }]);
    expect(runtime.getActiveProvider()).toBe(providerC);
    expect(runtime.getActiveScopeKey()).toBe(scopeC.scopeKey);
  });

  it("disposes a superseded runtime immediately if createBrowserCatalogSyncEngine resolves after sign-out", async () => {
    const createB = createDeferred<CatalogSearchProvider>();
    const createBStarted = createDeferred<void>();
    const providerB = createMockProvider(scopeB.scopeKey);

    const browserRuntime: CatalogBrowserRuntimeModule = {
      async createBrowserCatalogSyncEngine(options) {
        if (options.memberUserId === "member-b") {
          createBStarted.resolve();
          return await createB.promise;
        }
        return createMockProvider(scopeA.scopeKey);
      },
      async purgeCatalogDatabases() {},
    };

    const runtime = createCatalogSyncRuntime({
      getOrigin: () => ORIGIN,
      isKnownActor: (userId): userId is string => Boolean(userId),
      loadBrowserRuntime: async () => browserRuntime,
    });

    const transitionToB = runtime.reconcileActorScope("member-b");
    await createBStarted.promise;

    // Sign out while B's engine creation is still pending.
    await runtime.reconcileActorScope(null);
    expect(runtime.getActiveProvider()).toBeNull();

    // B resolves after sign-out: must dispose with destroyStorage=true and never install.
    createB.resolve(providerB);
    await transitionToB;

    expect(providerB.disposeCalls).toEqual([{ destroyStorage: true }]);
    expect(runtime.getActiveProvider()).toBeNull();
    expect(runtime.getActiveScopeKey()).toBeNull();
    expect(runtime.getSnapshot().phase).toBe("idle");
  });

  it("does not create a superseded runtime if dynamic import resolves after a newer generation", async () => {
    const importForB = createDeferred<CatalogBrowserRuntimeModule>();
    const providerC = createMockProvider(scopeC.scopeKey);
    const createdMembers: string[] = [];
    let loadCount = 0;

    const fastRuntime: CatalogBrowserRuntimeModule = {
      async createBrowserCatalogSyncEngine(options) {
        createdMembers.push(options.memberUserId);
        return providerC;
      },
      async purgeCatalogDatabases() {},
    };

    const runtime = createCatalogSyncRuntime({
      getOrigin: () => ORIGIN,
      isKnownActor: (userId): userId is string => Boolean(userId),
      loadBrowserRuntime: () => {
        loadCount += 1;
        if (loadCount === 1) return importForB.promise;
        return Promise.resolve(fastRuntime);
      },
    });

    const transitionToB = runtime.reconcileActorScope("member-b");
    await runtime.reconcileActorScope("member-c");
    expect(runtime.getActiveProvider()).toBe(providerC);

    // B's dynamic import resolves late; must bail before creating engine.
    importForB.resolve(fastRuntime);
    await transitionToB;

    expect(createdMembers).toEqual(["member-c"]);
    expect(runtime.getActiveProvider()).toBe(providerC);
  });
});

describe("sign-out persistence wipe across BOTH OPFS and IndexedDB backends", () => {
  const ORIGIN = "https://cubby.test";
  const scopeA = buildCatalogScopeDescriptor({
    origin: ORIGIN,
    memberUserId: "member-wipe-a",
  });

  it("attempts deletion of BOTH OPFS SQLite files and IndexedDB database for a scope", async () => {
    const { storage, idbFactory, removedOpfsEntries, deletedIdbNames } =
      createFakeStorageAndIdb();

    await wipeCatalogPersistenceBackends(scopeA.databaseName, {
      storage,
      indexedDB: idbFactory,
    });

    expect(removedOpfsEntries.map((entry) => entry.name)).toEqual([
      scopeA.databaseName,
      `${scopeA.databaseName}-journal`,
      `${scopeA.databaseName}-wal`,
      `${scopeA.databaseName}-shm`,
    ]);
    expect(deletedIdbNames).toEqual([scopeA.databaseName]);
  });

  it("wipes BOTH OPFS and IndexedDB when destroying an engine even if it fell back to memory", async () => {
    const { storage, idbFactory, removedOpfsEntries, deletedIdbNames } =
      createFakeStorageAndIdb();

    // Stub globals so createBrowserCatalogSyncEngine falls back to `memory`
    // (no Worker for OPFS, indexedDB.open unavailable) while both OPFS storage
    // and indexedDB.deleteDatabase are present for cleanup!
    vi.stubGlobal("window", {
      location: { origin: ORIGIN },
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    });
    vi.stubGlobal("navigator", { storage });
    vi.stubGlobal("indexedDB", idbFactory);
    vi.stubGlobal("Worker", undefined);

    const engine = await createBrowserCatalogSyncEngine({
      origin: ORIGIN,
      memberUserId: "member-wipe-a",
      fetchDelta: async () => ({
        resetRequired: false,
        schemaVersion: 1,
        serverRevision: "1",
        items: [],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-1",
      }),
      onChange: () => {},
    });

    expect(engine.backend).toBe("memory");
    await engine.dispose({ destroyStorage: true });

    expect(removedOpfsEntries.map((entry) => entry.name)).toEqual([
      scopeA.databaseName,
      `${scopeA.databaseName}-journal`,
      `${scopeA.databaseName}-wal`,
      `${scopeA.databaseName}-shm`,
    ]);
    expect(deletedIdbNames).toEqual([scopeA.databaseName]);
  });

  it("remembers the active scope databaseName in memory and wipes BOTH backends on sign-out even before browser runtime finishes initializing", async () => {
    const { storage, idbFactory, removedOpfsEntries, deletedIdbNames } =
      createFakeStorageAndIdb();
    const slowImport = createDeferred<CatalogBrowserRuntimeModule>();
    let importCalls = 0;

    const cleanupRuntime: CatalogBrowserRuntimeModule = {
      createBrowserCatalogSyncEngine: async () => {
        throw new Error("should not create engine during sign-out");
      },
      purgeCatalogDatabases: (names, options) =>
        purgeCatalogDatabases(names, {
          keepDatabaseName: options?.keepDatabaseName,
          env: { storage, indexedDB: idbFactory },
        }),
    };

    const runtime = createCatalogSyncRuntime({
      getOrigin: () => ORIGIN,
      isKnownActor: (userId): userId is string => Boolean(userId),
      loadBrowserRuntime: () => {
        importCalls += 1;
        // First call is member-wipe-a boot (deferred); second call is sign-out cleanup.
        if (importCalls === 1) return slowImport.promise;
        return Promise.resolve(cleanupRuntime);
      },
    });

    // Start boot for member-wipe-a, which suspends before browser runtime loads.
    const bootA = runtime.reconcileActorScope("member-wipe-a");
    expect(runtime.getLastActiveDatabaseName()).toBe(scopeA.databaseName);

    // Sign out immediately BEFORE browser runtime has initialized AND without localStorage.
    await runtime.reconcileActorScope(null);

    expect(removedOpfsEntries.map((entry) => entry.name)).toEqual([
      scopeA.databaseName,
      `${scopeA.databaseName}-journal`,
      `${scopeA.databaseName}-wal`,
      `${scopeA.databaseName}-shm`,
    ]);
    expect(deletedIdbNames).toEqual([scopeA.databaseName]);
    expect(runtime.getLastActiveDatabaseName()).toBeNull();

    // Finish slow boot import: must bail cleanly without installing.
    slowImport.resolve(cleanupRuntime);
    await bootA;
    expect(runtime.getActiveProvider()).toBeNull();
  });
});
