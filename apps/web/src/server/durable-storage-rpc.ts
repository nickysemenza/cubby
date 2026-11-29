/** One SQLite-backed Durable Object instance's storage, as the storage page reads it. */
export type DurableStorageStats = {
  /** `sql.databaseSize`: the whole SQLite file, including key-value storage. */
  databaseBytes: number;
  /** `bytes` includes the table's indexes; null where `dbstat` is unavailable. */
  tables: { name: string; rows: number; bytes: number | null }[];
  /** Key-value API entries; null when the object does not use that API. */
  kvKeys: number | null;
};

/** Every SQLite Durable Object answers the storage page's census. */
export interface DurableStorageStatsRpc {
  storageStats(): DurableStorageStats | Promise<DurableStorageStats>;
}
