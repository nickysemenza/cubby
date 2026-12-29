import { DatabaseSync } from "node:sqlite";

import type { SqlStorage } from "@cloudflare/workers-types";

/** A Durable Object's SQL storage over an in-memory SQLite database. */
export function createTestSqlStorage(): SqlStorage {
  const db = new DatabaseSync(":memory:");
  return {
    exec<T extends Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ) {
      const stmt = db.prepare(query);
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith("SELECT")) {
        const rows = stmt.all(...(bindings as never[])) as T[];
        return rows[Symbol.iterator]();
      }
      stmt.run(...(bindings as never[]));
      return [][Symbol.iterator]();
    },
  } as unknown as SqlStorage;
}
