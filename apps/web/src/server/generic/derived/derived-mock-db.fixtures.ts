import { fromPartial } from "@total-typescript/shoehorn";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";

import { createDatabase } from "~/server/db/database-runtime";

/** Shared fake pg driver for derived unit tests that records executed SQL and bound parameters. */
export function recordingMockDb(
  respond: (sqlText: string, params: unknown[]) => { value: string }[],
) {
  const queries: { text: string; params: unknown[] }[] = [];
  const db = createDatabase(() => {
    const pgClient = fromPartial<pg.Client>({
      query: async (config: string | pg.QueryConfig, values?: unknown[]) => {
        const text = typeof config === "string" ? config : config.text;
        const params =
          typeof config === "string"
            ? (values ?? [])
            : (config.values ?? values ?? []);
        queries.push({ text, params });
        const rows = respond(text, params);
        return {
          rows,
          rowCount: rows.length,
          command: "SELECT",
          oid: 0,
          fields: [],
        };
      },
    });
    const client = drizzle({ client: pgClient });
    return { client, withConnection: (fn) => fn(client) };
  });
  return { db, queries };
}
