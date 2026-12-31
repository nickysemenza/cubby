import {
  catalogCursorStateSchema,
  catalogRecordSchema,
  type CatalogBackingStore,
  type CatalogCursorState,
  type CatalogRecord,
} from "./catalog-types";

const IDB_VERSION = 1;
const ITEMS_STORE = "items";
const META_STORE = "meta";
const CURSOR_KEY = "cursor";

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result), {
      once: true,
    });
    request.addEventListener(
      "error",
      () => reject(request.error ?? new Error("IndexedDB request failed")),
      { once: true },
    );
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.addEventListener("complete", () => resolve(), { once: true });
    tx.addEventListener(
      "error",
      () => reject(tx.error ?? new Error("IndexedDB transaction failed")),
      { once: true },
    );
    tx.addEventListener(
      "abort",
      () => reject(tx.error ?? new Error("IndexedDB transaction aborted")),
      { once: true },
    );
  });
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, IDB_VERSION);
    request.addEventListener("upgradeneeded", () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(ITEMS_STORE)) {
        db.createObjectStore(ITEMS_STORE, { keyPath: "entityId" });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "key" });
      }
    });
    request.addEventListener("success", () => resolve(request.result), {
      once: true,
    });
    request.addEventListener(
      "error",
      () =>
        reject(request.error ?? new Error("Failed to open IndexedDB catalog")),
      { once: true },
    );
    request.addEventListener(
      "blocked",
      () =>
        reject(
          new Error("IndexedDB catalog open blocked by another connection"),
        ),
      { once: true },
    );
  });
}

/**
 * Best-effort deletion of the IndexedDB catalog database for a given scope.
 */
export function deleteIndexedDbCatalogDatabase(
  databaseName: string,
  factory: IDBFactory | undefined = typeof indexedDB !== "undefined"
    ? indexedDB
    : undefined,
): Promise<void> {
  if (!factory || typeof factory.deleteDatabase !== "function") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    try {
      const request = factory.deleteDatabase(databaseName);
      const done = () => resolve();
      request.addEventListener("success", done, { once: true });
      request.addEventListener("error", done, { once: true });
      request.addEventListener("blocked", done, { once: true });
    } catch {
      // SILENT: best-effort IndexedDB cleanup when storage is restricted.
      resolve();
    }
  });
}

/**
 * Atomic IndexedDB fallback store used when OPFS WA-SQLite is unavailable
 * (e.g. private browsing or browsers without OPFS sync access handles).
 * Every batch upsert/delete + cursor advance runs in one readwrite transaction
 * across `items` and `meta` so cursor and items never diverge.
 */
export async function openIndexedDbCatalogStore(
  databaseName: string,
  factory: IDBFactory = globalThis.indexedDB,
): Promise<CatalogBackingStore> {
  if (!factory || typeof factory.open !== "function") {
    throw new Error("IndexedDB is unavailable in this environment");
  }
  const db = await openDatabase(factory, databaseName);
  let closed = false;

  db.addEventListener("versionchange", () => {
    closed = true;
    db.close();
  });

  return {
    async loadSnapshot() {
      if (closed) {
        return { items: [], cursorState: null };
      }
      const tx = db.transaction([ITEMS_STORE, META_STORE], "readonly");
      const itemsStore = tx.objectStore(ITEMS_STORE);
      const metaStore = tx.objectStore(META_STORE);
      const [rawItems, rawMeta] = await Promise.all([
        requestToPromise<unknown[]>(itemsStore.getAll()),
        requestToPromise<unknown>(metaStore.get(CURSOR_KEY)),
      ]);
      await transactionDone(tx);

      const items: CatalogRecord[] = [];
      for (const raw of rawItems) {
        const parsed = catalogRecordSchema.safeParse(raw);
        if (parsed.success) items.push(parsed.data);
      }

      let cursorState: CatalogCursorState | null = null;
      if (
        rawMeta &&
        typeof rawMeta === "object" &&
        "value" in rawMeta &&
        rawMeta.value !== undefined
      ) {
        const parsed = catalogCursorStateSchema.safeParse(rawMeta.value);
        if (parsed.success) cursorState = parsed.data;
      }

      return { items, cursorState };
    },

    async applyBatch({ upserts, deleteIds, cursorState }) {
      if (closed) {
        throw new Error("IndexedDB catalog store is closed");
      }
      const tx = db.transaction([ITEMS_STORE, META_STORE], "readwrite");
      const itemsStore = tx.objectStore(ITEMS_STORE);
      const metaStore = tx.objectStore(META_STORE);
      for (const record of upserts) {
        itemsStore.put(record);
      }
      for (const entityId of deleteIds) {
        itemsStore.delete(entityId);
      }
      metaStore.put({ key: CURSOR_KEY, value: cursorState });
      await transactionDone(tx);
    },

    async reset() {
      if (closed) return;
      const tx = db.transaction([ITEMS_STORE, META_STORE], "readwrite");
      tx.objectStore(ITEMS_STORE).clear();
      tx.objectStore(META_STORE).clear();
      await transactionDone(tx);
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },

    async destroy() {
      if (!closed) {
        closed = true;
        db.close();
      }
      await deleteIndexedDbCatalogDatabase(databaseName, factory);
    },
  };
}
