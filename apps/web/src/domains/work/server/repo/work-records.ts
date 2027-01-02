import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { and, sql } from "drizzle-orm";

import type { WorkRecordCountsByListEntity } from "~/domains/work/work-records.contract";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { countEntitiesBySql } from "~/server/entity-kernel/count-entities";
import {
  isMemberPrivateEntity,
  memberVisibleTableSql,
} from "~/server/entity-kernel/repo/member-visible-entity";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";

export async function countAllListEntities(
  db: Database,
  memberPartyId: LedgerPartyId | null = null,
): Promise<WorkRecordCountsByListEntity> {
  return countEntitiesBySql(db, listEntities, async (entity) => {
    const scaffold = await loadKernelScaffold(entity);
    if (!scaffold) throw new Error(`No list scaffold counts ${entity}`);
    const table = SHORTCODE_TABLE[entity];
    const memberWhere = table
      ? memberVisibleTableSql(entity, table, memberPartyId)
      : undefined;
    if (!memberWhere && scaffold.countsAllLiveRows({})) return { plain: true };
    const baseWhere = await scaffold.prepareWhere(db, {});
    return {
      plain: false,
      where: and(baseWhere, memberWhere),
    };
  });
}

async function queryShortcodeSlice(
  db: Database,
  entity: ListEntity,
  where: ReturnType<typeof and>,
  offset: number,
  take: number,
): Promise<{ shortcodes: string[]; totalCount: number }> {
  const table = SHORTCODE_TABLE[entity];
  if (!table) return { shortcodes: [], totalCount: 0 };
  const predicate = where ? sql`WHERE ${where}` : sql``;
  if (take <= 0) {
    const countRows = await getDb(db).execute<{ total: number }>(sql`
      SELECT count(*)::int AS total
      FROM ${table}
      ${predicate}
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
      ${predicate}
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
    ${predicate}
  `);
  return {
    shortcodes: [],
    totalCount: Number(countRows.rows[0]?.total ?? 0),
  };
}

/**
 * Member-scoped shortcode slice for private entities (`email`, `vendorAccount`,
 * `shopOrder`, `run`) so All records never exposes another member's private
 * records, counts, or scores.
 */
export async function findMemberVisibleSlice(
  db: Database,
  entity: ListEntity,
  memberPartyId: LedgerPartyId | null,
  options: {
    query?: string;
    exactShortcode?: string;
    offset: number;
    take: number;
  },
): Promise<{ shortcodes: string[]; totalCount: number }> {
  const scaffold = await loadKernelScaffold(entity);
  const table = SHORTCODE_TABLE[entity];
  if (!scaffold || !table) return { shortcodes: [], totalCount: 0 };
  const baseWhere = await scaffold.prepareWhere(db, {});
  const memberWhere = memberVisibleTableSql(entity, table, memberPartyId);
  let filterWhere: ReturnType<typeof and>;
  if (options.exactShortcode) {
    filterWhere = sql`${table.shortcode} = ${options.exactShortcode}`;
  } else if (options.query) {
    const titleExpr = await labelSql(entity, "");
    const escaped = options.query.replaceAll(
      /[\\%_]/g,
      (match) => `\\${match}`,
    );
    const pattern = `%${escaped}%`;
    filterWhere = sql`(${table.shortcode} ILIKE ${pattern} ESCAPE '\\' OR (${titleExpr})::text ILIKE ${pattern} ESCAPE '\\')`;
  }
  return queryShortcodeSlice(
    db,
    entity,
    and(baseWhere, memberWhere, filterWhere),
    options.offset,
    options.take,
  );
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
  memberPartyId: LedgerPartyId | null = null,
): Promise<{ shortcodes: string[]; totalCount: number }> {
  if (isMemberPrivateEntity(entity)) {
    return findMemberVisibleSlice(db, entity, memberPartyId, {
      query,
      offset,
      take,
    });
  }
  const scaffold = await loadKernelScaffold(entity);
  const table = SHORTCODE_TABLE[entity];
  if (!scaffold || !table) return { shortcodes: [], totalCount: 0 };
  const baseWhere = await scaffold.prepareWhere(db, {});
  const titleExpr = await labelSql(entity, "");
  const escaped = query.replaceAll(/[\\%_]/g, (match) => `\\${match}`);
  const pattern = `%${escaped}%`;
  const textMatch = sql`(${table.shortcode} ILIKE ${pattern} ESCAPE '\\' OR (${titleExpr})::text ILIKE ${pattern} ESCAPE '\\')`;
  return queryShortcodeSlice(
    db,
    entity,
    and(baseWhere, textMatch),
    offset,
    take,
  );
}
