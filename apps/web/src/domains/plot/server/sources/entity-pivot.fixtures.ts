import { drizzle } from "drizzle-orm/node-postgres";

import { createDatabase } from "~/server/db/database-runtime";

/** A database whose queries are recorded and answered by `rowsForQuery`. */
export function captureSql(rowsForQuery: (callIndex: number) => unknown[]) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const fakePool = {
    query: async (
      config: { text: string; values?: unknown[]; rowMode?: string },
      params?: unknown[],
    ) => {
      const idx = queries.length;
      queries.push({
        text: config.text,
        values: params ?? config.values ?? [],
      });
      const rows = rowsForQuery(idx);
      if (config.rowMode === "array") {
        return { rows, rowCount: rows.length };
      }
      return {
        rows: rows.map((row) =>
          Array.isArray(row) ? { payload: row[0] } : { payload: row },
        ),
        rowCount: rows.length,
      };
    },
  };
  const client = drizzle({ client: fakePool as never });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, queries };
}

/** One pivot group row as the summary query returns it. */
export const summary = (
  path: string[],
  label: string,
  count: number,
  parentCount = count,
) => ({
  key: JSON.stringify(path),
  path,
  label,
  count,
  parentCount,
  fraction: parentCount ? count / parentCount : null,
  overlapping: false,
  subtree: false,
  metrics: {},
});
