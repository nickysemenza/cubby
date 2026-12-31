import {
  createBrowserWASQLitePersistence,
  openBrowserWASQLiteOPFSDatabase,
} from "@tanstack/browser-db-sqlite-persistence";

import { sync } from "~/integrations/tanstack-query/generated/domains/sync.gen";

import { openIndexedDbCatalogStore } from "./catalog-indexeddb-store";
import { CatalogSyncEngine } from "./catalog-sync-engine";
import {
  buildCatalogScopeDescriptor,
  type CatalogDeltaFetcher,
  type CatalogSyncSnapshot,
} from "./catalog-types";

const OPFS_OPEN_TIMEOUT_MS = 10_000;
const LAST_SCOPE_STORAGE_KEY = "cubby:catalog-sync:last-db";

async function removeOpfsDatabaseFiles(databaseName: string): Promise<void> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return;
    const candidates = [
      databaseName,
      `${databaseName}-journal`,
      `${databaseName}-wal`,
      `${databaseName}-shm`,
    ];
    for (const file of candidates) {
      try {
        await root.removeEntry(file);
      } catch {
        // SILENT: journal/WAL sidecars or already-deleted files may not exist.
      }
    }
  } catch {
    // SILENT: OPFS may be unavailable in private browsing or restricted runtimes.
  }
}

async function removeIndexedDbDatabase(databaseName: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await new Promise<void>((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(databaseName);
      const done = () => resolve();
      request.addEventListener("success", done, { once: true });
      request.addEventListener("error", done, { once: true });
      request.addEventListener("blocked", done, { once: true });
    } catch {
      // SILENT: restricted IndexedDB environments ignore delete requests.
      resolve();
    }
  });
}

function readPreviousDatabaseName(): string | null {
  try {
    return window.localStorage.getItem(LAST_SCOPE_STORAGE_KEY);
  } catch {
    // SILENT: restricted storage environments omit localStorage access.
    return null;
  }
}

function writePreviousDatabaseName(databaseName: string | null): void {
  try {
    if (databaseName === null) {
      window.localStorage.removeItem(LAST_SCOPE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(LAST_SCOPE_STORAGE_KEY, databaseName);
    }
  } catch {
    // SILENT: restricted storage environments omit localStorage access.
  }
}

/**
 * Clean up any previously stored catalog database left behind by another
 * member, origin, or schema version (e.g. if a previous tab closed mid-session).
 */
export async function purgeStaleCatalogDatabase(
  keepDatabaseName: string | null,
): Promise<void> {
  const previous = readPreviousDatabaseName();
  if (!previous || previous === keepDatabaseName) {
    if (keepDatabaseName === null) writePreviousDatabaseName(null);
    return;
  }
  await Promise.all([
    removeOpfsDatabaseFiles(previous),
    removeIndexedDbDatabase(previous),
  ]);
  writePreviousDatabaseName(keepDatabaseName);
}

function canUseOpfsSqlite(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Worker === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.storage?.getDirectory === "function"
  );
}

const defaultCatalogDeltaFetcher: CatalogDeltaFetcher = (input, signal) =>
  sync.catalogDelta.call(
    {
      cursor: input.cursor,
      schemaVersion: input.schemaVersion,
      limit: input.limit,
    },
    signal ? { signal } : undefined,
  );

/**
 * Create a browser catalog sync engine for one authenticated member + origin.
 * Uses OPFS WA-SQLite (`@tanstack/browser-db-sqlite-persistence`) when
 * available, automatically falling back to atomic IndexedDB and then in-memory
 * storage when OPFS or IndexedDB is unavailable (private browsing, jsdom, etc.).
 */
export async function createBrowserCatalogSyncEngine(options: {
  origin: string;
  memberUserId: string;
  signal?: AbortSignal;
  fetchDelta?: CatalogDeltaFetcher;
  onChange: (snapshot: CatalogSyncSnapshot) => void;
}): Promise<CatalogSyncEngine> {
  const scope = buildCatalogScopeDescriptor({
    origin: options.origin,
    memberUserId: options.memberUserId,
  });

  await purgeStaleCatalogDatabase(scope.databaseName);
  writePreviousDatabaseName(scope.databaseName);

  const fetchDelta = options.fetchDelta ?? defaultCatalogDeltaFetcher;

  if (canUseOpfsSqlite()) {
    try {
      const database = await openBrowserWASQLiteOPFSDatabase({
        databaseName: scope.databaseName,
        timeoutMs: OPFS_OPEN_TIMEOUT_MS,
        signal: options.signal,
      });
      const sqlitePersistence = createBrowserWASQLitePersistence({
        database,
        schemaMismatchPolicy: "sync-present-reset",
      });
      return new CatalogSyncEngine({
        scopeKey: scope.scopeKey,
        collectionId: scope.collectionId,
        backend: "opfs-sqlite",
        fetchDelta,
        sqlitePersistence,
        closePersistence: () => database.close?.(),
        destroyPersistence: async () => {
          await database.close?.();
          await removeOpfsDatabaseFiles(scope.databaseName);
          if (readPreviousDatabaseName() === scope.databaseName) {
            writePreviousDatabaseName(null);
          }
        },
        onChange: options.onChange,
      });
    } catch {
      // SILENT: OPFS WA-SQLite unavailable (private browsing, unsupported VFS, or timeout); fall back to IndexedDB.
    }
  }

  if (typeof indexedDB !== "undefined") {
    try {
      const indexedDbStore = await openIndexedDbCatalogStore(
        scope.databaseName,
      );
      return new CatalogSyncEngine({
        scopeKey: scope.scopeKey,
        collectionId: scope.collectionId,
        backend: "indexeddb",
        fetchDelta,
        indexedDbStore,
        destroyPersistence: async () => {
          await indexedDbStore.destroy();
          if (readPreviousDatabaseName() === scope.databaseName) {
            writePreviousDatabaseName(null);
          }
        },
        onChange: options.onChange,
      });
    } catch {
      // SILENT: IndexedDB unavailable or blocked; fall back to in-memory collection.
    }
  }

  return new CatalogSyncEngine({
    scopeKey: scope.scopeKey,
    collectionId: scope.collectionId,
    backend: "memory",
    fetchDelta,
    destroyPersistence: async () => {
      if (readPreviousDatabaseName() === scope.databaseName) {
        writePreviousDatabaseName(null);
      }
    },
    onChange: options.onChange,
  });
}
