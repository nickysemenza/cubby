import { and, sql } from "drizzle-orm";

import type { WorkRecordCountsByListEntity } from "~/domains/work/work-records.contract";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { countEntitiesBySql } from "~/server/entity-kernel/count-entities";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";

export async function countAllListEntities(
  db: Database,
): Promise<WorkRecordCountsByListEntity> {
  return countEntitiesBySql(db, listEntities, async (entity) => {
    const scaffold = await loadKernelScaffold(entity);
    if (!scaffold) throw new Error(`No list scaffold counts ${entity}`);
    if (scaffold.countsAllLiveRows({})) return { plain: true };
    return { plain: false, where: await scaffold.prepareWhere(db, {}) };
  });
}

/**
 * Fallback shortcode + title match for the 7 non-searchable entities that have
 * no native text filter in their manifest (`run`, `imageJob`, `wishlistItem`,
 * `place`, `outing`, `inventorySet`, `price`). Returns only matched shortcodes
 * so row projection still goes through `listOperations(entity).listFields`.
 */
export async function findFallbackShortcodesSlice(
  db: Database,
  entity: ListEntity,
  query: string,
  offset: number,
  take: number,
): Promise<{ shortcodes: string[]; totalCount: number }> {
  const scaffold = await loadKernelScaffold(entity);
  const table = SHORTCODE_TABLE[entity];
  if (!scaffold || !table) return { shortcodes: [], totalCount: 0 };
  const baseWhere = await scaffold.prepareWhere(db, {});
  const titleExpr = await labelSql(entity, "");
  const escaped = query.replaceAll(/[\\%_]/g, (match) => `\\${match}`);
  const pattern = `%${escaped}%`;
  const textMatch = sql`(${table.shortcode} ILIKE ${pattern} ESCAPE '\\' OR (${titleExpr})::text ILIKE ${pattern} ESCAPE '\\')`;
  const where = baseWhere ? and(baseWhere, textMatch) : textMatch;
  if (take <= 0) {
    const countRows = await getDb(db).execute<{ total: number }>(sql`
      SELECT count(*)::int AS total
      FROM ${table}
      WHERE ${where}
    `);
    return {
      shortcodes: [],
      totalCount: Number(countRows.rows[0]?.total ?? 0),
    };
  }
  const rows = await getDb(db).execute<{ shortcode: string; total: number }>(
    sql`
      SELECT ${table.shortcode} AS shortcode, count(*) OVER ()::int AS total
      FROM ${table}
      WHERE ${where}
      ORDER BY ${table.shortcode} ASC
      LIMIT ${take} OFFSET ${offset}
    `,
  );
  if (rows.rows.length > 0) {
    return {
      shortcodes: rows.rows.map((row) => row.shortcode),
      totalCount: Number(rows.rows[0]?.total ?? 0),
    };
  }
  if (offset === 0) return { shortcodes: [], totalCount: 0 };
  const countRows = await getDb(db).execute<{ total: number }>(sql`
    SELECT count(*)::int AS total
    FROM ${table}
    WHERE ${where}
  `);
  return {
    shortcodes: [],
    totalCount: Number(countRows.rows[0]?.total ?? 0),
  };
}
