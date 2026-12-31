import {
  createBrowserWASQLitePersistence,
  openBrowserWASQLiteOPFSDatabase,
} from "@tanstack/browser-db-sqlite-persistence";

import { sync } from "~/integrations/tanstack-query/generated/domains/sync.gen";

import {
  deleteIndexedDbCatalogDatabase,
  openIndexedDbCatalogStore,
} from "./catalog-indexeddb-store";
import { CatalogSyncEngine } from "./catalog-sync-engine";
import {
  buildCatalogScopeDescriptor,
  type CatalogDeltaFetcher,
  type CatalogSyncSnapshot,
} from "./catalog-types";

const OPFS_OPEN_TIMEOUT_MS = 10_000;
const LAST_SCOPE_STORAGE_KEY = "cubby:catalog-sync:last-db";
const OPFS_DATABASE_FILE_SUFFIXES = ["", "-journal", "-wal", "-shm"] as const;

export interface CatalogStorageCleanupEnv {
  readonly storage?: Pick<StorageManager, "getDirectory"> | undefined;
  readonly indexedDB?: IDBFactory | undefined;
}

export async function removeOpfsDatabaseFiles(
  databaseName: string,
  storage:
    | Pick<StorageManager, "getDirectory">
    | undefined = typeof navigator !== "undefined"
    ? navigator.storage
    : undefined,
): Promise<void> {
  try {
    const root = await storage?.getDirectory?.();
    if (!root) return;
    for (const suffix of OPFS_DATABASE_FILE_SUFFIXES) {
      const file = `${databaseName}${suffix}`;
      try {
        await root.removeEntry(file, { recursive: true });
      } catch {
        // SILENT: journal/WAL sidecars or already-deleted files may not exist.
      }
    }
  } catch {
    // SILENT: OPFS may be unavailable in private browsing or restricted runtimes.
  }
}

/**
 * Best-effort wipe of BOTH local persistence backends (OPFS SQLite files and
 * IndexedDB database) for a deterministic scope `databaseName`, regardless of
 * which backend happened to be active in this tab.
 */
export async function wipeCatalogPersistenceBackends(
  databaseName: string,
  env?: CatalogStorageCleanupEnv,
): Promise<void> {
  if (!databaseName) return;
  await Promise.all([
    removeOpfsDatabaseFiles(databaseName, env?.storage),
    deleteIndexedDbCatalogDatabase(databaseName, env?.indexedDB),
  ]);
}

function readPreviousDatabaseName(): string | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage.getItem(LAST_SCOPE_STORAGE_KEY);
  } catch {
    // SILENT: restricted storage environments omit localStorage access.
    return null;
  }
}

function writePreviousDatabaseName(databaseName: string | null): void {
  try {
    if (typeof window === "undefined") return;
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
 * Wipe BOTH OPFS and IndexedDB artifacts for every supplied database name plus
 * any stale database recorded in `localStorage`, preserving `keepDatabaseName`
 * when specified.
 */
export async function purgeCatalogDatabases(
  databaseNames: readonly string[],
  options?: {
    keepDatabaseName?: string | null;
    env?: CatalogStorageCleanupEnv;
  },
): Promise<void> {
  const keepDatabaseName = options?.keepDatabaseName ?? null;
  const targets = new Set<string>();
  for (const name of databaseNames) {
    if (name && name !== keepDatabaseName) {
      targets.add(name);
    }
  }
  const previous = readPreviousDatabaseName();
  if (previous && previous !== keepDatabaseName) {
    targets.add(previous);
  }

  if (targets.size > 0) {
    await Promise.all(
      [...targets].map((databaseName) =>
        wipeCatalogPersistenceBackends(databaseName, options?.env),
      ),
    );
  }

  if (keepDatabaseName === null) {
    writePreviousDatabaseName(null);
  } else if (previous !== keepDatabaseName) {
    writePreviousDatabaseName(keepDatabaseName);
  }
}

/**
 * Clean up any previously stored catalog database left behind by another
 * member, origin, or schema version (e.g. if a previous tab closed mid-session).
 */
export async function purgeStaleCatalogDatabase(
  keepDatabaseName: string | null,
): Promise<void> {
  await purgeCatalogDatabases([], { keepDatabaseName });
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

  if (options.signal?.aborted) {
    throw new DOMException("Catalog sync aborted", "AbortError");
  }

  const fetchDelta = options.fetchDelta ?? defaultCatalogDeltaFetcher;

  const destroyAllScopeBackends = async () => {
    await wipeCatalogPersistenceBackends(scope.databaseName);
    if (readPreviousDatabaseName() === scope.databaseName) {
      writePreviousDatabaseName(null);
    }
  };

  if (canUseOpfsSqlite()) {
    try {
      const database = await openBrowserWASQLiteOPFSDatabase({
        databaseName: scope.databaseName,
        timeoutMs: OPFS_OPEN_TIMEOUT_MS,
        signal: options.signal,
      });
      if (options.signal?.aborted) {
        try {
          await database.close?.();
        } catch {
          // SILENT: closing aborted handle is best-effort.
        }
        throw new DOMException("Catalog sync aborted", "AbortError");
      }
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
          try {
            await database.close?.();
          } catch {
            // SILENT: close failure must not prevent wiping storage backends.
          }
          await destroyAllScopeBackends();
        },
        onChange: options.onChange,
      });
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        throw error;
      }
      // SILENT: OPFS WA-SQLite unavailable (private browsing, unsupported VFS, or timeout); fall back to IndexedDB.
    }
  }

  if (typeof indexedDB !== "undefined") {
    try {
      const indexedDbStore = await openIndexedDbCatalogStore(
        scope.databaseName,
      );
      if (options.signal?.aborted) {
        await indexedDbStore.close();
        throw new DOMException("Catalog sync aborted", "AbortError");
      }
      return new CatalogSyncEngine({
        scopeKey: scope.scopeKey,
        collectionId: scope.collectionId,
        backend: "indexeddb",
        fetchDelta,
        indexedDbStore,
        destroyPersistence: async () => {
          try {
            await indexedDbStore.close();
          } catch {
            // SILENT: close failure must not prevent wiping storage backends.
          }
          await destroyAllScopeBackends();
        },
        onChange: options.onChange,
      });
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        throw error;
      }
      // SILENT: IndexedDB unavailable or blocked; fall back to in-memory collection.
    }
  }

  return new CatalogSyncEngine({
    scopeKey: scope.scopeKey,
    collectionId: scope.collectionId,
    backend: "memory",
    fetchDelta,
    destroyPersistence: destroyAllScopeBackends,
    onChange: options.onChange,
  });
}
