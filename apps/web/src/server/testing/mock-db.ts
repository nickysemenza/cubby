import { fromPartial } from "@total-typescript/shoehorn";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import type pg from "pg";

import { Database } from "~/server/db/database";
/**
 * Test-only `Database` handle for where-builder guard tests.
 *
 * Query construction in Drizzle is lazy: `db.select().from(x).where(y)` never
 * touches the network, it just builds a query-builder object. Shortcode filter
 * pre-resolution (`prepareReferenceFilters`) runs a single `SELECT target, code, id`
 * lookup during `prepareWhere`/`context`, so the mock client answers that exact
 * lookup with deterministic synthetic UUIDs and refuses any other query.
 *
 * Only for repo-level where-builder guard tests (`*.unit.test.ts` next to a
 * `build<Entity>Where`/`build<Entity>WhereClause`). Not a general Database
 * test double.
 */
import { createDatabase } from "~/server/db/database-runtime";

const dialect = new PgDialect();

const syntheticUuid = (index: number) =>
  `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;

const parsePgTextArray = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [trimmed];
  const inner = trimmed.slice(1, -1);
  if (!inner) return [];
  return inner.split(",").map((item) => item.replace(/^"|"$/gu, ""));
};

/** A fresh mock-backed `Database` handle for one test. */
export const mockWhereDatabase = (): Database =>
  createDatabase(() => {
    const pgClient = fromPartial<pg.Client>({
      query: async (config: string | pg.QueryConfig, values?: unknown[]) => {
        const text = typeof config === "string" ? config : config.text;
        const params =
          typeof config === "string"
            ? (values ?? [])
            : (config.values ?? values ?? []);
        if (
          text.includes("AS target") &&
          text.includes("AS code") &&
          text.includes("AS id")
        ) {
          const rows: { target: string; code: string; id: string }[] = [];
          for (let i = 0; i + 1 < params.length; i += 2) {
            const target = String(params[i]);
            for (const code of parsePgTextArray(params[i + 1]))
              rows.push({ target, code, id: syntheticUuid(rows.length) });
          }
          return {
            rows,
            rowCount: rows.length,
            command: "SELECT",
            oid: 0,
            fields: [],
          };
        }
        throw new Error(`mockWhereDatabase cannot execute query: ${text}`);
      },
    });
    const client = drizzle({ client: pgClient });
    return { client, withConnection: (fn) => fn(client) };
  });

/** Render a where-builder's result to the SQL text it would send. */
export const renderWhereSql = (where: SQL | undefined): string | undefined =>
  where ? dialect.sqlToQuery(where).sql : undefined;
