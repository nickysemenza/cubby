import { CATALOG_SYNC_SCHEMA_VERSION } from "@cubby/schemas/sync";
import {
  persistedCollectionOptions,
  type PersistedCollectionPersistence,
} from "@tanstack/browser-db-sqlite-persistence";
import {
  createCollection,
  type Collection,
  type SyncConfig,
} from "@tanstack/react-db";

import {
  CatalogSearchIndex,
  type CatalogLocalSearchOptions,
  type CatalogLocalSearchResult,
} from "./catalog-search-index";
import {
  catalogCursorStateSchema,
  catalogRecordFromUpsert,
  type CatalogBackingStore,
  type CatalogCursorState,
  type CatalogDeltaFetcher,
  type CatalogRecord,
  type CatalogStorageBackend,
  type CatalogSyncPhase,
  type CatalogSyncSnapshot,
} from "./catalog-types";

const CURSOR_META_KEY = "cubby:catalog:cursor";
const DEFAULT_PAGE_LIMIT = 500;
const DEFAULT_MAX_CONSECUTIVE_RESETS = 2;
const DEFAULT_MAX_PAGES_PER_PASS = 250;

export class CatalogSyncResetLoopError extends Error {
  readonly consecutiveResets: number;

  constructor(consecutiveResets: number) {
    super(
      `Catalog sync aborted after ${consecutiveResets} consecutive resetRequired responses`,
    );
    this.name = "CatalogSyncResetLoopError";
    this.consecutiveResets = consecutiveResets;
  }
}

export interface CatalogSyncEngineOptions {
  readonly scopeKey: string;
  readonly collectionId: string;
  readonly backend: CatalogStorageBackend;
  readonly fetchDelta: CatalogDeltaFetcher;
  /** TanStack DB SQLite persistence (OPFS WA-SQLite in browser, or SQLite shim in tests). */
  readonly sqlitePersistence?: PersistedCollectionPersistence;
  /** Atomic IndexedDB fallback store when OPFS WA-SQLite is unavailable. */
  readonly indexedDbStore?: CatalogBackingStore;
  readonly closePersistence?: () => Promise<void> | void;
  readonly destroyPersistence?: () => Promise<void> | void;
  readonly pageLimit?: number;
  readonly maxConsecutiveResets?: number;
  readonly maxPagesPerPass?: number;
  /** Automatically pull on startup (default true; tests may set false for manual stepping). */
  readonly autoSync?: boolean;
  readonly onChange?: (snapshot: CatalogSyncSnapshot) => void;
}

type SyncParams = Parameters<SyncConfig<CatalogRecord, string>["sync"]>[0];

function isAbortLike(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

/**
 * Coordinates a TanStack DB collection (backed by OPFS WA-SQLite via
 * `persistedCollectionOptions`, IndexedDB fallback, or in-memory fallback),
 * the `sync.catalogDelta` pull loop, atomic cursor persistence, reset recovery,
 * coalesced catch-up, and the incremental in-memory `CatalogSearchIndex`.
 */
export class CatalogSyncEngine {
  readonly scopeKey: string;
  readonly backend: CatalogStorageBackend;
  readonly collection: Collection<CatalogRecord, string>;
  readonly searchIndex = new CatalogSearchIndex();

  private readonly fetchDelta: CatalogDeltaFetcher;
  private readonly indexedDbStore?: CatalogBackingStore;
  private readonly closePersistence?: () => Promise<void> | void;
  private readonly destroyPersistence?: () => Promise<void> | void;
  private readonly pageLimit: number;
  private readonly maxConsecutiveResets: number;
  private readonly maxPagesPerPass: number;
  private readonly autoSync: boolean;
  private readonly onChange?: (snapshot: CatalogSyncSnapshot) => void;

  private readonly abortController = new AbortController();
  private syncParams: SyncParams | null = null;
  private changesUnsubscribe: (() => void) | null = null;

  private phase: CatalogSyncPhase = "idle";
  private cursor: string | null = null;
  private serverRevision: string | null = null;
  private bootstrapped = false;
  private readyMarked = false;
  private lastError: unknown = null;
  private version = 0;
  private cachedSnapshot: CatalogSyncSnapshot;

  private disposed = false;
  private inFlight: Promise<void> | null = null;
  private dirty = false;
  private initPromise: Promise<void>;
  private resolveInit!: () => void;

  constructor(options: CatalogSyncEngineOptions) {
    this.scopeKey = options.scopeKey;
    this.backend = options.backend;
    this.fetchDelta = options.fetchDelta;
    this.indexedDbStore = options.indexedDbStore;
    this.closePersistence = options.closePersistence;
    this.destroyPersistence = options.destroyPersistence;
    this.pageLimit = options.pageLimit ?? DEFAULT_PAGE_LIMIT;
    this.maxConsecutiveResets =
      options.maxConsecutiveResets ?? DEFAULT_MAX_CONSECUTIVE_RESETS;
    this.maxPagesPerPass =
      options.maxPagesPerPass ?? DEFAULT_MAX_PAGES_PER_PASS;
    this.autoSync = options.autoSync ?? true;
    this.onChange = options.onChange;
    this.cachedSnapshot = this.buildSnapshot();

    this.initPromise = new Promise<void>((resolve) => {
      this.resolveInit = resolve;
    });

    const syncConfig: SyncConfig<CatalogRecord, string> = {
      rowUpdateMode: "full",
      sync: (params) => this.handleSyncStart(params),
    };

    if (options.sqlitePersistence) {
      this.collection = createCollection(
        persistedCollectionOptions<CatalogRecord, string>({
          id: options.collectionId,
          getKey: (row) => row.entityId,
          schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
          persistence: options.sqlitePersistence,
          startSync: true,
          sync: syncConfig,
        }),
      );
    } else {
      this.collection = createCollection<CatalogRecord, string>({
        id: options.collectionId,
        getKey: (row) => row.entityId,
        startSync: true,
        sync: syncConfig,
      });
    }
  }

  getSnapshot(): CatalogSyncSnapshot {
    return this.cachedSnapshot;
  }

  private buildSnapshot(): CatalogSyncSnapshot {
    return {
      phase: this.phase,
      backend: this.backend,
      scopeKey: this.scopeKey,
      itemCount: this.searchIndex.size,
      bootstrapped: this.bootstrapped,
      cursor: this.cursor,
      serverRevision: this.serverRevision,
      lastError: this.lastError,
      version: this.version,
    };
  }

  /** Wait until local persisted baseline hydration has finished. */
  whenHydrated(): Promise<void> {
    return this.initPromise;
  }

  search(
    query: string,
    options?: CatalogLocalSearchOptions,
  ): CatalogLocalSearchResult {
    return this.searchIndex.search(query, options);
  }

  /**
   * Request a catch-up sync pass. Concurrent wake triggers coalesce via
   * `inFlight` + `dirty` so a doorbell wake arriving mid-sync triggers exactly
   * one trailing catch-up pass.
   */
  triggerSync(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlight) {
      this.dirty = true;
      return this.inFlight;
    }
    const run = this.runSyncLoop().finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    });
    this.inFlight = run;
    return run;
  }

  async dispose(options?: { destroyStorage?: boolean }): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.dirty = false;
    this.abortController.abort(
      new DOMException("Catalog sync disposed", "AbortError"),
    );
    this.resolveInit();

    this.changesUnsubscribe?.();
    this.changesUnsubscribe = null;
    this.searchIndex.clear();
    this.cursor = null;
    this.serverRevision = null;
    this.bootstrapped = false;
    this.phase = "idle";
    this.emitChange();

    const activeSync = this.inFlight;
    if (activeSync) {
      try {
        await activeSync;
      } catch {
        // SILENT: in-flight sync abort during dispose is expected.
      }
    }

    try {
      await this.collection.cleanup({ dependents: true });
    } catch {
      // SILENT: collection may already be cleaned up during teardown.
    }

    if (options?.destroyStorage) {
      try {
        if (this.destroyPersistence) {
          await this.destroyPersistence();
        } else if (this.indexedDbStore) {
          await this.indexedDbStore.destroy();
        }
      } catch {
        // SILENT: best-effort storage wipe on sign-out/member switch.
      }
      return;
    }

    try {
      if (this.closePersistence) {
        await this.closePersistence();
      } else if (this.indexedDbStore) {
        await this.indexedDbStore.close();
      }
    } catch {
      // SILENT: closing an already closed persistence handle is safe to ignore.
    }
  }

  private emitChange(): void {
    this.version += 1;
    this.cachedSnapshot = this.buildSnapshot();
    this.onChange?.(this.cachedSnapshot);
  }

  private handleSyncStart(params: SyncParams): () => void {
    this.syncParams = params;
    const subscription = params.collection.subscribeChanges(
      (changes) => {
        if (this.disposed || changes.length === 0) return;
        for (let i = 0; i < changes.length; i += 1) {
          const change = changes[i]!;
          if (change.type === "delete") {
            this.searchIndex.delete(String(change.key));
          } else {
            this.searchIndex.upsert(change.value);
          }
        }
        this.emitChange();
      },
      { includeInitialState: true },
    );
    this.changesUnsubscribe = () => subscription.unsubscribe();

    void this.hydratePersistedBaseline(params)
      .then(() => {
        this.resolveInit();
        if (this.autoSync && !this.disposed) {
          void this.triggerSync();
        }
      })
      .catch((error: unknown) => {
        if (!this.disposed && !isAbortLike(error)) {
          this.lastError = error;
          this.phase = "error";
          this.emitChange();
        }
        this.resolveInit();
      });

    return () => {
      this.changesUnsubscribe?.();
      this.changesUnsubscribe = null;
      this.syncParams = null;
    };
  }

  private async hydratePersistedBaseline(params: SyncParams): Promise<void> {
    if (this.disposed) return;

    if (params.metadata?.persistence) {
      await params.metadata.persistence.hydrateBaseline();
      if (this.disposed) return;

      const rawCursor = params.metadata.collection.get(CURSOR_META_KEY);
      const parsed = catalogCursorStateSchema.safeParse(rawCursor);
      if (
        parsed.success &&
        parsed.data.schemaVersion === CATALOG_SYNC_SCHEMA_VERSION
      ) {
        this.cursor = parsed.data.cursor;
        this.serverRevision = parsed.data.serverRevision;
        this.bootstrapped = parsed.data.bootstrapped;
      }

      // Ensure every hydrated row is present in the incremental search index.
      for (const record of params.collection.state.values()) {
        if (!this.searchIndex.has(record.entityId)) {
          this.searchIndex.upsert(record);
        }
      }

      if (this.bootstrapped || this.searchIndex.size > 0) {
        this.phase = this.bootstrapped ? "ready" : "hydrating";
        if (!this.readyMarked) {
          this.readyMarked = true;
          params.markReady();
        }
        this.emitChange();
      }
      return;
    }

    if (this.indexedDbStore) {
      const snapshot = await this.indexedDbStore.loadSnapshot();
      if (this.disposed) return;

      if (
        snapshot.cursorState &&
        snapshot.cursorState.schemaVersion === CATALOG_SYNC_SCHEMA_VERSION
      ) {
        if (snapshot.items.length > 0) {
          params.begin();
          for (const item of snapshot.items) {
            if (params.collection.has(item.entityId)) {
              params.write({ type: "update", value: item });
            } else {
              params.write({ type: "insert", value: item });
            }
          }
          const receipt = params.commit(this.abortController.signal);
          if (receipt instanceof Promise) {
            await receipt;
          }
        }
        if (this.disposed) return;
        this.cursor = snapshot.cursorState.cursor;
        this.serverRevision = snapshot.cursorState.serverRevision;
        this.bootstrapped = snapshot.cursorState.bootstrapped;

        if (this.bootstrapped || this.searchIndex.size > 0) {
          this.phase = this.bootstrapped ? "ready" : "hydrating";
          if (!this.readyMarked) {
            this.readyMarked = true;
            params.markReady();
          }
          this.emitChange();
        }
      }
    }
  }

  private async runSyncLoop(): Promise<void> {
    await this.initPromise;
    if (this.disposed || !this.syncParams) return;

    do {
      this.dirty = false;
      if (this.disposed) break;
      const ok = await this.drainPages();
      if (!ok) {
        // Stop draining on error; next wake / visibility / online retries cleanly.
        this.dirty = false;
        break;
      }
    } while (this.dirty && !this.disposed);
  }

  private async drainPages(): Promise<boolean> {
    const params = this.syncParams;
    if (!params || this.disposed) return false;

    if (this.phase === "idle") {
      this.phase = "hydrating";
      this.emitChange();
    }

    let consecutiveResets = 0;
    let pagesRead = 0;

    try {
      while (!this.disposed && !this.abortController.signal.aborted) {
        if (pagesRead >= this.maxPagesPerPass) {
          throw new Error(
            `Catalog sync exceeded max pages per pass (${this.maxPagesPerPass})`,
          );
        }

        const requestCursor = this.cursor;
        const response = await this.fetchDelta(
          {
            cursor: requestCursor,
            schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
            limit: this.pageLimit,
          },
          this.abortController.signal,
        );

        if (this.disposed || this.abortController.signal.aborted) {
          return false;
        }

        if (response.resetRequired) {
          consecutiveResets += 1;
          if (consecutiveResets > this.maxConsecutiveResets) {
            throw new CatalogSyncResetLoopError(consecutiveResets);
          }
          await this.applyReset(params, response.serverRevision);
          continue;
        }

        consecutiveResets = 0;
        pagesRead += 1;

        if (
          response.hasMore &&
          (response.nextCursor === null ||
            response.nextCursor === requestCursor)
        ) {
          throw new Error(
            "sync.catalogDelta returned hasMore=true without advancing nextCursor",
          );
        }

        const upsertsById = new Map<string, CatalogRecord>();
        const deletesById = new Set<string>();

        for (const item of response.items) {
          if (item.op === "upsert") {
            deletesById.delete(item.entityId);
            upsertsById.set(item.entityId, catalogRecordFromUpsert(item));
          } else {
            upsertsById.delete(item.entityId);
            deletesById.add(item.entityId);
          }
        }

        const upserts = [...upsertsById.values()];
        const deleteIds = [...deletesById];
        const nextCursorState: CatalogCursorState = {
          cursor: response.nextCursor,
          schemaVersion: response.schemaVersion,
          serverRevision: response.serverRevision,
          bootstrapped: response.hasMore ? this.bootstrapped : true,
        };

        // Persist backing store BEFORE advancing cursor; any failure aborts
        // without moving `this.cursor` so the next sync retries cleanly.
        if (this.indexedDbStore) {
          await this.indexedDbStore.applyBatch({
            upserts,
            deleteIds,
            cursorState: nextCursorState,
          });
          if (this.disposed || this.abortController.signal.aborted) {
            return false;
          }
        }

        params.begin();
        for (const record of upserts) {
          if (params.collection.has(record.entityId)) {
            params.write({ type: "update", value: record });
          } else {
            params.write({ type: "insert", value: record });
          }
        }
        for (const entityId of deleteIds) {
          if (params.collection.has(entityId)) {
            params.write({ type: "delete", key: entityId });
          }
        }
        params.metadata?.collection.set(CURSOR_META_KEY, nextCursorState);
        const receipt = params.commit(this.abortController.signal);
        if (receipt instanceof Promise) {
          await receipt;
        }

        if (this.disposed || this.abortController.signal.aborted) {
          return false;
        }

        this.cursor = nextCursorState.cursor;
        this.serverRevision = nextCursorState.serverRevision;
        this.bootstrapped = nextCursorState.bootstrapped;
        this.lastError = null;
        this.phase = response.hasMore ? "hydrating" : "ready";

        if (!this.readyMarked) {
          this.readyMarked = true;
          params.markReady();
        } else {
          params.reportHealthy();
        }
        this.emitChange();

        if (!response.hasMore) {
          break;
        }
      }
      return true;
    } catch (error) {
      if (this.disposed || isAbortLike(error)) {
        return false;
      }
      this.lastError = error;
      if (this.readyMarked) {
        try {
          params.reportError(error);
        } catch {
          // SILENT: collection may have transitioned to cleanup concurrently.
        }
        if (!this.bootstrapped) {
          this.phase = "error";
        }
      } else {
        this.phase = "error";
      }
      this.emitChange();
      return false;
    }
  }

  private async applyReset(
    params: SyncParams,
    serverRevision: string,
  ): Promise<void> {
    if (this.indexedDbStore) {
      await this.indexedDbStore.reset();
    }
    params.begin();
    params.truncate({ markReady: false });
    params.metadata?.collection.delete(CURSOR_META_KEY);
    const receipt = params.commit(this.abortController.signal);
    if (receipt instanceof Promise) {
      await receipt;
    }
    this.searchIndex.clear();
    this.cursor = null;
    this.serverRevision = serverRevision;
    this.bootstrapped = false;
    this.phase = "hydrating";
    this.emitChange();
  }
}
