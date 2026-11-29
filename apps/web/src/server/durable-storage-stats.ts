import type { DurableObjectStorage } from "@cloudflare/workers-types";

import type { DurableStorageStats } from "~/server/durable-storage-rpc";

/** Page bytes per table, indexes folded into their table, when SQLite exposes `dbstat`. */
function tableBytes(storage: DurableObjectStorage): Map<string, number> | null {
  try {
    const rows = storage.sql
      .exec<{ name: string; bytes: number }>(
        `SELECT coalesce(m.tbl_name, d.name) AS name, sum(d.pgsize) AS bytes
          FROM dbstat d LEFT JOIN sqlite_master m ON m.name = d.name
          GROUP BY 1`,
      )
      .toArray();
    return new Map(rows.map((row) => [row.name, Number(row.bytes)]));
  } catch {
    return null;
  }
}

/**
 * A read-only census of this object's own SQLite tables. Platform tables
 * (`_cf_*`) and SQLite internals are not readable, so key-value storage is
 * counted through its own API when `kv` is set.
 */
export async function readDurableStorageStats(
  storage: DurableObjectStorage,
  { kv = false }: { kv?: boolean } = {},
): Promise<DurableStorageStats> {
  const sql = storage.sql;
  const names = sql
    .exec<{ name: string }>(
      String.raw`SELECT name FROM sqlite_master WHERE type = 'table'
        AND name NOT LIKE 'sqlite\_%' ESCAPE '\'
        AND name NOT LIKE '\_cf\_%' ESCAPE '\'
        AND name NOT LIKE '\_\_miniflare%' ESCAPE '\'
        ORDER BY name`,
    )
    .toArray();
  const bytes = tableBytes(storage);
  const tables = names.map(({ name }) => ({
    name,
    bytes: bytes ? (bytes.get(name) ?? 0) : null,
    rows: Number(
      sql
        .exec<{
          rows: number;
        }>(`SELECT count(*) AS rows FROM "${name.replaceAll('"', '""')}"`)
        .one().rows,
    ),
  }));
  return {
    databaseBytes: sql.databaseSize,
    tables,
    kvKeys: kv ? (await storage.list()).size : null,
  };
}
