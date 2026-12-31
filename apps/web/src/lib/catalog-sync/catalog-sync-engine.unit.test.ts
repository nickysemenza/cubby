import {
  CATALOG_SYNC_SCHEMA_VERSION,
  type CatalogDeltaOutput,
  type CatalogDeltaUpsertItem,
} from "@cubby/schemas/sync";
import { testShortcode } from "@cubby/schemas/testing";
import type { PersistedCollectionPersistence } from "@tanstack/browser-db-sqlite-persistence";
import { describe, expect, it, vi } from "vite-plus/test";

type PersistenceAdapter = PersistedCollectionPersistence["adapter"];
type PersistedTx = Parameters<PersistenceAdapter["applyCommittedTx"]>[1];

import {
  CatalogSyncEngine,
  CatalogSyncResetLoopError,
} from "./catalog-sync-engine";
import {
  buildCatalogScopeDescriptor,
  type CatalogBackingStore,
  type CatalogCursorState,
  type CatalogDeltaFetcher,
  type CatalogRecord,
} from "./catalog-types";

function makeUpsert(
  overrides: Partial<CatalogDeltaUpsertItem> &
    Pick<CatalogDeltaUpsertItem, "entityId" | "id" | "title">,
): CatalogDeltaUpsertItem {
  return {
    op: "upsert",
    entityKind: "product",
    subtitle: null,
    typeHint: null,
    aliases: [],
    keywords: [],
    notesPreview: "",
    emoji: null,
    coverImageKey: null,
    facts: [],
    revision: "1",
    ...overrides,
  };
}

/**
 * In-memory atomic PersistenceAdapter exercising TanStack DB's real
 * `persistedCollectionOptions` + `SingleProcessCoordinator` transaction path
 * (rows + collection metadata committed atomically, with failure injection).
 */
function createInMemoryPersistedAdapter() {
  const rowsByCollection = new Map<
    string,
    Map<string | number, Record<string, unknown>>
  >();
  const metaByCollection = new Map<string, Map<string, unknown>>();
  let latestTerm = 0;
  let latestSeq = 0;
  let latestRowVersion = 0;
  let failNextCommit = false;

  const getRows = (collectionId: string) => {
    let map = rowsByCollection.get(collectionId);
    if (!map) {
      map = new Map();
      rowsByCollection.set(collectionId, map);
    }
    return map;
  };
  const getMeta = (collectionId: string) => {
    let map = metaByCollection.get(collectionId);
    if (!map) {
      map = new Map();
      metaByCollection.set(collectionId, map);
    }
    return map;
  };
  const targetId = (
    target: Parameters<PersistenceAdapter["applyCommittedTx"]>[0],
  ) =>
    target.kind === "eager" ? target.collectionId : target.storageCollectionId;

  const adapter: PersistenceAdapter = {
    async loadSubset(target) {
      return [...getRows(targetId(target)).entries()].map(([key, value]) => ({
        key,
        value,
      }));
    },
    async loadResumeSnapshot(target, ctx) {
      const id = targetId(target);
      const includeRows = ctx?.includeRows !== false;
      return {
        rows: includeRows
          ? [...getRows(id).entries()].map(([key, value]) => ({ key, value }))
          : [],
        collectionMetadata: [...getMeta(id).entries()].map(([key, value]) => ({
          key,
          value,
        })),
        latestTerm,
        latestSeq,
        latestRowVersion,
        resetEpoch: 0,
      };
    },
    async loadCollectionMetadata(target) {
      return [...getMeta(targetId(target)).entries()].map(([key, value]) => ({
        key,
        value,
      }));
    },
    async applyCommittedTx(target, tx: PersistedTx) {
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error("Simulated SQLite commit failure");
      }
      const id = targetId(target);
      const rows = getRows(id);
      const meta = getMeta(id);
      if (tx.truncate) {
        rows.clear();
      }
      for (const mutation of tx.mutations) {
        if (mutation.type === "delete") {
          rows.delete(mutation.key);
        } else {
          rows.set(mutation.key, mutation.value);
        }
      }
      for (const metaMutation of tx.collectionMetadataMutations ?? []) {
        if (metaMutation.type === "delete") {
          meta.delete(metaMutation.key);
        } else {
          meta.set(metaMutation.key, metaMutation.value);
        }
      }
      latestTerm = Math.max(latestTerm, tx.term);
      latestSeq = Math.max(latestSeq, tx.seq);
      latestRowVersion = Math.max(latestRowVersion, tx.rowVersion);
    },
    async ensureIndex() {},
  };

  const persistence: PersistedCollectionPersistence = { adapter };
  return {
    persistence,
    rowsByCollection,
    metaByCollection,
    setFailNextCommit(next: boolean) {
      failNextCommit = next;
    },
  };
}

function createMemoryBackingStore(): CatalogBackingStore & {
  items: Map<string, CatalogRecord>;
  cursorState: CatalogCursorState | null;
  failNextApply: boolean;
  destroyed: boolean;
} {
  const store = {
    items: new Map<string, CatalogRecord>(),
    cursorState: null as CatalogCursorState | null,
    failNextApply: false,
    destroyed: false,
    async loadSnapshot() {
      return {
        items: [...store.items.values()],
        cursorState: store.cursorState,
      };
    },
    async applyBatch(batch: {
      upserts: readonly CatalogRecord[];
      deleteIds: readonly string[];
      cursorState: CatalogCursorState;
    }) {
      if (store.failNextApply) {
        store.failNextApply = false;
        throw new Error("Simulated IndexedDB transaction failure");
      }
      for (const record of batch.upserts) {
        store.items.set(record.entityId, record);
      }
      for (const id of batch.deleteIds) {
        store.items.delete(id);
      }
      store.cursorState = batch.cursorState;
    },
    async reset() {
      store.items.clear();
      store.cursorState = null;
    },
    close() {},
    async destroy() {
      store.items.clear();
      store.cursorState = null;
      store.destroyed = true;
    },
  };
  return store;
}

describe("CatalogSyncEngine", () => {
  it("drains paginated bootstrap, applies incremental upserts, shortcode changes, and delete tombstones", async () => {
    const prodA = testShortcode("product", "PRD-A001");
    const prodARedirected = testShortcode("product", "PRD-A002");
    const recipeB = testShortcode("recipe", "RCP-B001");

    const responses: CatalogDeltaOutput[] = [
      {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "10",
        items: [
          makeUpsert({
            entityId: "uuid-a",
            id: prodA,
            title: "Matcha Powder",
            revision: "1",
          }),
        ],
        hasMore: true,
        hasPendingCommits: false,
        nextCursor: "cur-page-1",
      },
      {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "10",
        items: [
          makeUpsert({
            entityId: "uuid-b",
            entityKind: "recipe",
            id: recipeB,
            title: "Matcha Latte",
            revision: "2",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-page-2",
      },
      {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "12",
        items: [
          makeUpsert({
            entityId: "uuid-a",
            id: prodARedirected,
            title: "Ceremonial Matcha Powder",
            revision: "11",
          }),
          {
            op: "delete",
            entityKind: "recipe",
            entityId: "uuid-b",
            revision: "12",
          },
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-page-3",
      },
    ];

    const seenCursors: Array<string | null> = [];
    const fetchDelta: CatalogDeltaFetcher = vi.fn(async (input) => {
      seenCursors.push(input.cursor);
      const next = responses.shift();
      if (!next) throw new Error("Unexpected extra delta call");
      return next;
    });

    const engine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "test_catalog_pagination",
      backend: "memory",
      fetchDelta,
      autoSync: false,
    });

    try {
      await engine.triggerSync();

      expect(seenCursors).toEqual([null, "cur-page-1"]);
      expect(engine.getSnapshot()).toMatchObject({
        phase: "ready",
        bootstrapped: true,
        itemCount: 2,
        cursor: "cur-page-2",
        serverRevision: "10",
      });
      expect(engine.search("matcha").groups).toHaveLength(2);

      // Pull incremental delta: shortcode rename on uuid-a + delete tombstone on uuid-b.
      await engine.triggerSync();
      expect(seenCursors).toEqual([null, "cur-page-1", "cur-page-2"]);
      expect(engine.getSnapshot()).toMatchObject({
        itemCount: 1,
        cursor: "cur-page-3",
        serverRevision: "12",
      });
      expect(engine.search(prodA).groups).toHaveLength(0);
      expect(engine.search(prodARedirected).groups[0]?.primary.title).toBe(
        "Ceremonial Matcha Powder",
      );
      expect(engine.search("latte").groups).toHaveLength(0);
    } finally {
      await engine.dispose();
    }
  });

  it("persists rows and cursor atomically through persistedCollectionOptions and resumes on restart", async () => {
    const persisted = createInMemoryPersistedAdapter();
    const prod1 = testShortcode("product", "PRD-P101");
    const prod2 = testShortcode("product", "PRD-P102");

    const fetch1: CatalogDeltaFetcher = vi.fn(async () => ({
      resetRequired: false,
      schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
      serverRevision: "5",
      items: [
        makeUpsert({
          entityId: "uuid-p1",
          id: prod1,
          title: "Cast Iron Griddle",
          revision: "5",
        }),
      ],
      hasMore: false,
      hasPendingCommits: false,
      nextCursor: "cur-5",
    }));

    const engine1 = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "persisted_catalog",
      backend: "opfs-sqlite",
      sqlitePersistence: persisted.persistence,
      fetchDelta: fetch1,
      autoSync: false,
    });

    await engine1.triggerSync();
    expect(engine1.getSnapshot().cursor).toBe("cur-5");
    expect(engine1.search("griddle").groups).toHaveLength(1);
    await engine1.dispose();

    // Second engine opens the same persisted SQLite store: hydrates baseline
    // immediately and pulls incremental delta starting from persisted `cur-5`.
    const seenCursors: Array<string | null> = [];
    const fetch2: CatalogDeltaFetcher = vi.fn(async (input) => {
      seenCursors.push(input.cursor);
      return {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "6",
        items: [
          makeUpsert({
            entityId: "uuid-p2",
            id: prod2,
            title: "Cast Iron Press",
            revision: "6",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-6",
      };
    });

    const engine2 = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "persisted_catalog",
      backend: "opfs-sqlite",
      sqlitePersistence: persisted.persistence,
      fetchDelta: fetch2,
      autoSync: false,
    });

    try {
      await engine2.whenHydrated();
      // Hydrated rows are searchable immediately BEFORE any network delta runs!
      expect(engine2.getSnapshot()).toMatchObject({
        phase: "ready",
        bootstrapped: true,
        cursor: "cur-5",
        itemCount: 1,
      });
      expect(engine2.search("griddle").groups).toHaveLength(1);

      // Inject SQLite commit failure: durable cursor & rows MUST NOT advance to cur-6.
      persisted.setFailNextCommit(true);
      await engine2.triggerSync();
      expect(seenCursors).toEqual(["cur-5"]);
      expect(engine2.getSnapshot().cursor).toBe("cur-5");
      expect(engine2.getSnapshot().lastError).toBeTruthy();
      expect(persisted.rowsByCollection.get("persisted_catalog")?.size).toBe(1);
      expect(
        persisted.metaByCollection
          .get("persisted_catalog")
          ?.get("cubby:catalog:cursor"),
      ).toMatchObject({ cursor: "cur-5" });
    } finally {
      await engine2.dispose();
    }

    // Reopening after durability failure resumes cleanly from cur-5 and commits cur-6.
    const engine3 = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "persisted_catalog",
      backend: "opfs-sqlite",
      sqlitePersistence: persisted.persistence,
      fetchDelta: fetch2,
      autoSync: false,
    });
    try {
      await engine3.whenHydrated();
      expect(engine3.getSnapshot()).toMatchObject({
        cursor: "cur-5",
        itemCount: 1,
      });
      await engine3.triggerSync();
      expect(seenCursors).toEqual(["cur-5", "cur-5"]);
      expect(engine3.getSnapshot()).toMatchObject({
        cursor: "cur-6",
        itemCount: 2,
        lastError: null,
      });
      expect(engine3.search("cast iron").groups).toHaveLength(2);
    } finally {
      await engine3.dispose();
    }
  });

  it("never advances cursor when IndexedDB fallback batch apply fails", async () => {
    const store = createMemoryBackingStore();
    const seenCursors: Array<string | null> = [];
    const fetchDelta: CatalogDeltaFetcher = vi.fn(async (input) => {
      seenCursors.push(input.cursor);
      return {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "2",
        items: [
          makeUpsert({
            entityId: "uuid-idb-1",
            id: testShortcode("product", "PRD-IDB1"),
            title: "Ceramic Teapot",
            revision: "2",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-idb-2",
      };
    });

    const engine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "idb_fallback_test",
      backend: "indexeddb",
      indexedDbStore: store,
      fetchDelta,
      autoSync: false,
    });

    try {
      store.failNextApply = true;
      await engine.triggerSync();
      expect(engine.getSnapshot().cursor).toBeNull();
      expect(engine.getSnapshot().itemCount).toBe(0);
      expect(store.items.size).toBe(0);

      await engine.triggerSync();
      expect(seenCursors).toEqual([null, null]);
      expect(engine.getSnapshot().cursor).toBe("cur-idb-2");
      expect(engine.getSnapshot().itemCount).toBe(1);
    } finally {
      await engine.dispose({ destroyStorage: true });
      expect(store.destroyed).toBe(true);
    }
  });

  it("wipes collection, search index, and cursor on resetRequired and re-bootstraps without looping infinitely", async () => {
    const staleCode = testShortcode("product", "PRD-STL1");
    const freshCode = testShortcode("product", "PRD-FRS1");
    const store = createMemoryBackingStore();
    const seenCursors: Array<string | null> = [];
    let callIndex = 0;

    const fetchDelta: CatalogDeltaFetcher = vi.fn(async (input) => {
      seenCursors.push(input.cursor);
      callIndex += 1;
      if (callIndex === 1) {
        return {
          resetRequired: false,
          schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
          serverRevision: "1",
          items: [
            makeUpsert({
              entityId: "uuid-stale",
              id: staleCode,
              title: "Stale Widget",
              revision: "1",
            }),
          ],
          hasMore: false,
          hasPendingCommits: false,
          nextCursor: "cur-stale",
        };
      }
      if (callIndex === 2) {
        return {
          resetRequired: true,
          schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
          serverRevision: "50",
          items: [],
          hasMore: false,
          hasPendingCommits: false,
          nextCursor: null,
        };
      }
      return {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "50",
        items: [
          makeUpsert({
            entityId: "uuid-fresh",
            id: freshCode,
            title: "Fresh Gadget",
            revision: "50",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-fresh",
      };
    });

    const engine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "reset_recovery_test",
      backend: "indexeddb",
      indexedDbStore: store,
      fetchDelta,
      autoSync: false,
    });

    try {
      await engine.triggerSync();
      expect(engine.search("stale").groups).toHaveLength(1);

      await engine.triggerSync();
      expect(seenCursors).toEqual([null, "cur-stale", null]);
      expect(engine.search("stale").groups).toHaveLength(0);
      expect(engine.search("fresh").groups).toHaveLength(1);
      expect(engine.getSnapshot()).toMatchObject({
        phase: "ready",
        cursor: "cur-fresh",
        itemCount: 1,
      });
    } finally {
      await engine.dispose();
    }

    // Broken server always returning resetRequired: must trip loop guard and stop.
    let resetCalls = 0;
    const loopEngine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "reset_loop_guard_test",
      backend: "memory",
      maxConsecutiveResets: 2,
      autoSync: false,
      fetchDelta: async () => {
        resetCalls += 1;
        return {
          resetRequired: true,
          schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
          serverRevision: "0",
          items: [],
          hasMore: false,
          hasPendingCommits: false,
          nextCursor: null,
        };
      },
    });

    try {
      await loopEngine.triggerSync();
      expect(resetCalls).toBe(3); // 2 resets allowed, 3rd triggers CatalogSyncResetLoopError
      expect(loopEngine.getSnapshot().lastError).toBeInstanceOf(
        CatalogSyncResetLoopError,
      );
      expect(loopEngine.getSnapshot().phase).toBe("error");
    } finally {
      await loopEngine.dispose();
    }
  });

  it("coalesces concurrent doorbell wake triggers into one trailing catch-up pass", async () => {
    let resolveFirstFetch!: (value: CatalogDeltaOutput) => void;
    let callCount = 0;

    const fetchDelta: CatalogDeltaFetcher = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return await new Promise<CatalogDeltaOutput>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      return {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "2",
        items: [
          makeUpsert({
            entityId: "uuid-wake-2",
            id: testShortcode("product", "PRD-WK02"),
            title: "Trailing Wake Item",
            revision: "2",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-2",
      };
    });

    const engine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "coalesce_wake_test",
      backend: "memory",
      fetchDelta,
      autoSync: false,
    });

    try {
      await engine.whenHydrated();
      const firstRun = engine.triggerSync();
      await vi.waitFor(() => {
        expect(resolveFirstFetch).toBeTypeOf("function");
      });
      // Five wakes arrive while the first fetch is still in flight.
      const wakeA = engine.triggerSync();
      const wakeB = engine.triggerSync();
      const wakeC = engine.triggerSync();
      const wakeD = engine.triggerSync();
      const wakeE = engine.triggerSync();

      resolveFirstFetch({
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "1",
        items: [
          makeUpsert({
            entityId: "uuid-wake-1",
            id: testShortcode("product", "PRD-WK01"),
            title: "First Pass Item",
            revision: "1",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-1",
      });

      await Promise.all([firstRun, wakeA, wakeB, wakeC, wakeD, wakeE]);
      expect(callCount).toBe(2);
      expect(engine.getSnapshot().itemCount).toBe(2);
      expect(engine.getSnapshot().cursor).toBe("cur-2");
    } finally {
      await engine.dispose();
    }
  });

  it("isolates persistence namespaces by origin, memberUserId, and schemaVersion", () => {
    const memberAProd = buildCatalogScopeDescriptor({
      origin: "https://cubby.example.com",
      memberUserId: "user-alice",
      schemaVersion: 1,
    });
    const memberBProd = buildCatalogScopeDescriptor({
      origin: "https://cubby.example.com",
      memberUserId: "user-bob",
      schemaVersion: 1,
    });
    const memberAStaging = buildCatalogScopeDescriptor({
      origin: "https://staging.cubby.example.com",
      memberUserId: "user-alice",
      schemaVersion: 1,
    });
    const memberAV2 = buildCatalogScopeDescriptor({
      origin: "https://cubby.example.com",
      memberUserId: "user-alice",
      schemaVersion: 2,
    });

    const dbNames = new Set([
      memberAProd.databaseName,
      memberBProd.databaseName,
      memberAStaging.databaseName,
      memberAV2.databaseName,
    ]);
    expect(dbNames.size).toBe(4);
    expect(memberAProd.databaseName).toMatch(
      /^cubby-catalog-v1-[a-f0-9]+\.sqlite$/u,
    );
    expect(memberAV2.databaseName).toMatch(
      /^cubby-catalog-v2-[a-f0-9]+\.sqlite$/u,
    );
  });

  it("retries with bounded backoff when hasPendingCommits is true and stops once false or exhausted", async () => {
    vi.useFakeTimers();
    const hiddenCode = testShortcode("product", "PRD-PEND1");
    let callCount = 0;

    const responses: CatalogDeltaOutput[] = [
      // Initial pull sees hidden concurrent transaction -> triggers retry #1 (10ms).
      {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "10",
        items: [],
        hasMore: false,
        hasPendingCommits: true,
        nextCursor: "cur-10",
      },
      // Retry #1 still sees hidden tx -> triggers retry #2 (20ms).
      {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "10",
        items: [],
        hasMore: false,
        hasPendingCommits: true,
        nextCursor: "cur-10",
      },
      // Retry #2 reveals the committed item and clears hasPendingCommits.
      {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "11",
        items: [
          makeUpsert({
            entityId: "uuid-pend-1",
            id: hiddenCode,
            title: "Delayed Commit Olive Oil",
            revision: "11",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-11",
      },
    ];

    const fetchDelta: CatalogDeltaFetcher = vi.fn(async () => {
      callCount += 1;
      const next = responses.shift();
      if (next) return next;
      // Subsequent calls stay stuck at hasPendingCommits=true with no new items
      // so we can prove retries are strictly bounded.
      return {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "11",
        items: [],
        hasMore: false,
        hasPendingCommits: true,
        nextCursor: "cur-11",
      };
    });

    const engine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "pending_commits_retry_test",
      backend: "memory",
      fetchDelta,
      pendingCommitRetryDelaysMs: [10, 20, 40],
      autoSync: false,
    });

    try {
      await engine.triggerSync();
      expect(callCount).toBe(1);
      expect(engine.search("delayed commit").groups).toHaveLength(0);

      // Before 10ms delay elapses, retry #1 has not fired yet.
      await vi.advanceTimersByTimeAsync(9);
      expect(callCount).toBe(1);

      // At 10ms, retry #1 fires and schedules retry #2 at +20ms.
      await vi.advanceTimersByTimeAsync(1);
      expect(callCount).toBe(2);

      // At +19ms, retry #2 has not fired yet.
      await vi.advanceTimersByTimeAsync(19);
      expect(callCount).toBe(2);

      // At +20ms, retry #2 fires, delivers item, and clears hasPendingCommits.
      await vi.advanceTimersByTimeAsync(1);
      expect(callCount).toBe(3);
      expect(engine.search("delayed commit").groups).toHaveLength(1);
      expect(engine.getSnapshot().cursor).toBe("cur-11");

      // No further retries fire once hasPendingCommits cleared.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(callCount).toBe(3);

      // Next sync encounters persistent hasPendingCommits=true with no progress:
      // retry counter was reset on false, so it runs exactly 3 bounded retries (10, 20, 40ms) then stops.
      await engine.triggerSync();
      expect(callCount).toBe(4);

      await vi.advanceTimersByTimeAsync(10);
      expect(callCount).toBe(5);

      await vi.advanceTimersByTimeAsync(20);
      expect(callCount).toBe(6);

      await vi.advanceTimersByTimeAsync(40);
      expect(callCount).toBe(7);

      // Retries are exhausted: advancing further triggers zero extra pulls.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(callCount).toBe(7);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("cancels pending hasPendingCommits retry timers immediately on dispose and resets attempt budget when new items arrive", async () => {
    vi.useFakeTimers();
    let callCount = 0;

    const fetchDelta: CatalogDeltaFetcher = vi.fn(async () => {
      callCount += 1;
      if (callCount === 2) {
        // Retry #1 delivers an item while another tx is still pending:
        // attempt budget resets to 0 (so the next retry uses delay[0] = 15ms again).
        return {
          resetRequired: false,
          schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
          serverRevision: "2",
          items: [
            makeUpsert({
              entityId: "uuid-progress-1",
              id: testShortcode("product", "PRD-PRG1"),
              title: "Progress Item",
              revision: "2",
            }),
          ],
          hasMore: false,
          hasPendingCommits: true,
          nextCursor: "cur-2",
        };
      }
      return {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: String(callCount),
        items: [],
        hasMore: false,
        hasPendingCommits: true,
        nextCursor: `cur-${callCount}`,
      };
    });

    const engine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "pending_commits_dispose_test",
      backend: "memory",
      fetchDelta,
      pendingCommitRetryDelaysMs: [15, 50],
      autoSync: false,
    });

    try {
      await engine.triggerSync();
      expect(callCount).toBe(1);

      // Retry #1 fires at 15ms and delivers a new item, resetting backoff to 15ms.
      await vi.advanceTimersByTimeAsync(15);
      expect(callCount).toBe(2);

      // Because attempt counter reset, next retry fires at 15ms (not 50ms).
      await vi.advanceTimersByTimeAsync(15);
      expect(callCount).toBe(3);

      // Another retry is now scheduled for 50ms. Disposing cancels it cleanly.
      await engine.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(callCount).toBe(3);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("resets pending-commit retry budget on external wakes so rapid wakes cannot exhaust retries before one fires", async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const itemCode = testShortcode("product", "PRD-WAKE6");

    const fetchDelta: CatalogDeltaFetcher = vi.fn(async () => {
      callCount += 1;
      if (callCount <= 6) {
        return {
          resetRequired: false,
          schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
          serverRevision: "1",
          items: [],
          hasMore: false,
          hasPendingCommits: true,
          nextCursor: "cur-1",
        };
      }
      return {
        resetRequired: false,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: "2",
        items: [
          makeUpsert({
            entityId: "uuid-wake-6",
            id: itemCode,
            title: "Recovered After Rapid Wakes",
            revision: "2",
          }),
        ],
        hasMore: false,
        hasPendingCommits: false,
        nextCursor: "cur-2",
      };
    });

    const engine = new CatalogSyncEngine({
      scopeKey: "https://cubby.test\0member-1\0v1",
      collectionId: "pending_commits_rapid_wakes_test",
      backend: "memory",
      fetchDelta,
      pendingCommitRetryDelaysMs: [20, 40, 80, 160, 320],
      autoSync: false,
    });

    try {
      // Six rapid external wakes while hasPendingCommits stays true must NOT
      // exhaust the 5-attempt retry budget before the first backoff timer fires.
      for (let i = 0; i < 6; i += 1) {
        await engine.triggerSync();
      }
      expect(callCount).toBe(6);

      // The backoff timer should still be armed at delay[0] (20ms) and fire.
      await vi.advanceTimersByTimeAsync(20);
      expect(callCount).toBe(7);
      expect(engine.search("recovered").groups).toHaveLength(1);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });
});
