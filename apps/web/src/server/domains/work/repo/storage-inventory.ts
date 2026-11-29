import { type Entity, entitySchema } from "@cubby/schemas/entity";
import type { PostgresStorage } from "@cubby/schemas/kernel/storage-inventory";
import { getTableName, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-utils";

const ENTITY_BY_TABLE = new Map<string, Entity>(
  Object.entries(SHORTCODE_TABLE).map(([entity, table]) => [
    getTableName(table),
    entitySchema.parse(entity),
  ]),
);

const USER_RELATION = sql`c.relkind IN ('r', 'p', 'm')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\_toast%'`;

const qualified = (schema: string, table: string) =>
  schema === "public" ? table : `${schema}.${table}`;

const iso = (value: Date | string | null) =>
  value === null ? null : new Date(value).toISOString();

/** The live catalog and cumulative statistics; nothing is stored. */
export async function readPostgresStorage(
  db: Database,
): Promise<PostgresStorage> {
  const q = repositoryQueries(db);
  const [summary, tables, unused] = await Promise.all([
    q.execute<{ databaseBytes: string; countersSince: Date | string | null }>(
      sql`SELECT pg_database_size(current_database())::text AS "databaseBytes",
        pg_postmaster_start_time() AS "countersSince"`,
    ),
    q.execute<{
      schema: string;
      table: string;
      estimatedRows: string;
      totalBytes: string;
      tableBytes: string;
      indexBytes: string;
      toastBytes: string;
      deadRows: string | null;
      seqScans: string | null;
      indexScans: string | null;
      lastVacuum: Date | string | null;
      lastAnalyze: Date | string | null;
    }>(sql`
      SELECT n.nspname AS schema, c.relname AS table,
        (CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint
          ELSE coalesce(s.n_live_tup, 0) END)::text AS "estimatedRows",
        pg_total_relation_size(c.oid)::text AS "totalBytes",
        (pg_table_size(c.oid) - coalesce(pg_total_relation_size(nullif(c.reltoastrelid, 0)), 0))::text AS "tableBytes",
        pg_indexes_size(c.oid)::text AS "indexBytes",
        coalesce(pg_total_relation_size(nullif(c.reltoastrelid, 0)), 0)::text AS "toastBytes",
        s.n_dead_tup::text AS "deadRows",
        s.seq_scan::text AS "seqScans",
        s.idx_scan::text AS "indexScans",
        greatest(s.last_vacuum, s.last_autovacuum) AS "lastVacuum",
        greatest(s.last_analyze, s.last_autoanalyze) AS "lastAnalyze"
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE ${USER_RELATION}
      ORDER BY pg_total_relation_size(c.oid) DESC`),
    // Unique and constraint-backing indexes enforce rules even when unscanned.
    q.execute<{ schema: string; table: string; index: string; bytes: string }>(
      sql`
      SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS index,
        pg_relation_size(s.indexrelid)::text AS bytes
      FROM pg_stat_user_indexes s
      JOIN pg_index i ON i.indexrelid = s.indexrelid
      WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
        AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = s.indexrelid)
      ORDER BY pg_relation_size(s.indexrelid) DESC`,
    ),
  ]);
  const slow = await readSlowQueries(db);
  const head = summary.rows[0];
  return {
    databaseBytes: Number(head?.databaseBytes ?? 0),
    countersSince: iso(head?.countersSince ?? null),
    tables: tables.rows.map((row) => ({
      table: qualified(row.schema, row.table),
      entity:
        row.schema === "public"
          ? (ENTITY_BY_TABLE.get(row.table) ?? null)
          : null,
      estimatedRows: Number(row.estimatedRows),
      totalBytes: Number(row.totalBytes),
      tableBytes: Number(row.tableBytes),
      indexBytes: Number(row.indexBytes),
      toastBytes: Number(row.toastBytes),
      deadRows: Number(row.deadRows ?? 0),
      seqScans: Number(row.seqScans ?? 0),
      indexScans: Number(row.indexScans ?? 0),
      lastVacuum: iso(row.lastVacuum),
      lastAnalyze: iso(row.lastAnalyze),
    })),
    unusedIndexes: unused.rows.map((row) => ({
      table: qualified(row.schema, row.table),
      index: row.index,
      bytes: Number(row.bytes),
    })),
    ...slow,
  };
}

async function readSlowQueries(
  db: Database,
): Promise<Pick<PostgresStorage, "slowQueries" | "slowQueriesError">> {
  try {
    const result = await repositoryQueries(db).execute<{
      query: string;
      calls: string;
      totalMs: number;
      meanMs: number;
      rows: string;
    }>(sql`
      SELECT query, calls::text AS calls, total_exec_time AS "totalMs",
        mean_exec_time AS "meanMs", rows::text AS rows
      FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY total_exec_time DESC
      LIMIT 20`);
    return {
      slowQueries: result.rows.map((row) => ({
        query: row.query,
        calls: Number(row.calls),
        totalMs: Number(row.totalMs),
        meanMs: Number(row.meanMs),
        rows: Number(row.rows),
      })),
      slowQueriesError: null,
    };
  } catch (error) {
    return {
      slowQueries: [],
      slowQueriesError: error instanceof Error ? error.message : String(error),
    };
  }
}

/** An exact count of a catalog-listed table, bounded so a large scan cannot hold a connection. */
export async function countPostgresTable(
  db: Database,
  table: string,
): Promise<number> {
  const [schema, name] = table.includes(".")
    ? table.split(".", 2)
    : ["public", table];
  return repositoryTransaction(db, async (tx) => {
    const found = await tx.execute<{ oid: string }>(sql`
      SELECT c.oid::text AS oid FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${USER_RELATION} AND n.nspname = ${schema} AND c.relname = ${name}`);
    if (!found.rows.length)
      throw createAppError(
        "STORAGE_TABLE_NOT_FOUND",
        `No table named ${table}`,
      );
    await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    const counted = await tx.execute<{ rows: string }>(
      sql`SELECT count(*)::text AS rows FROM ${sql.identifier(schema ?? "public")}.${sql.identifier(name ?? table)}`,
    );
    return Number(counted.rows[0]?.rows ?? 0);
  });
}

/**
 * Import Run coordinators: retired and unretired counts, plus the newest
 * `limit` unretired ones to open. Counting stays in SQL; the Run table holds
 * every Run the household ever started.
 */
export async function readCoordinatorRuns(db: Database, limit: number) {
  const q = repositoryQueries(db);
  const hasAgent = sql`${runTable.agentSessionId} IS NOT NULL`;
  const [counts, live] = await Promise.all([
    q.execute<{ retired: string; live: string }>(sql`
      SELECT count(*) FILTER (WHERE ${runTable.retiredAt} IS NOT NULL)::text AS retired,
        count(*) FILTER (WHERE ${runTable.retiredAt} IS NULL)::text AS live
      FROM ${runTable} WHERE ${hasAgent}`),
    q
      .select({
        shortcode: runTable.shortcode,
        agentId: runTable.agentSessionId,
        status: runTable.status,
      })
      .from(runTable)
      .where(sql`${hasAgent} AND ${runTable.retiredAt} IS NULL`)
      .orderBy(sql`${runTable.startedAt} DESC`)
      .limit(limit),
  ]);
  return {
    retired: Number(counts.rows[0]?.retired ?? 0),
    live: Number(counts.rows[0]?.live ?? 0),
    rows: live,
  };
}
