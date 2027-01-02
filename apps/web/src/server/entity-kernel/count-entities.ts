import { sql, type SQL } from "drizzle-orm";

import type { ListEntity } from "~/entity/model/list-contracts";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";

/**
 * Count live rows for a list of entities in a single SQL round trip.
 * Entities classified as plain use `EntityKindCount + EntityKindCountDelta`;
 * filtered entities execute their own scaffold `COUNT(*)` subquery.
 */
export async function countEntitiesBySql<TEntity extends ListEntity>(
  db: Database,
  entities: readonly TEntity[],
  classify: (
    entity: TEntity,
  ) => Promise<{ plain: true } | { plain: false; where: SQL | undefined }>,
): Promise<Record<TEntity, number>> {
  const plainEntities = new Set<TEntity>();
  const filteredWheres = new Map<TEntity, SQL | undefined>();

  await Promise.all(
    entities.map(async (entity) => {
      const result = await classify(entity);
      if (result.plain) {
        plainEntities.add(entity);
        return;
      }
      filteredWheres.set(entity, result.where);
    }),
  );

  const countCol = (entity: TEntity): SQL => {
    if (plainEntities.has(entity)) {
      return sql`GREATEST(0, (
        coalesce((SELECT "liveCount" FROM "EntityKindCount" WHERE kind = ${entity}), 0)
        + coalesce((SELECT sum(delta)::int FROM "EntityKindCountDelta" WHERE kind = ${entity}), 0)
      ))::int`;
    }
    const where = filteredWheres.get(entity);
    const from = sql`${SHORTCODE_TABLE[entity]}`;
    return where
      ? sql`(SELECT count(*)::int FROM ${from} WHERE ${where})`
      : sql`(SELECT count(*)::int FROM ${from})`;
  };

  const fragments = entities.map(
    (entity) => sql`${countCol(entity)} AS ${sql.identifier(entity)}`,
  );
  const res = await getDb(db).execute<Record<string, number>>(
    sql`SELECT ${sql.join(fragments, sql`, `)}`,
  );
  const row = res.rows[0] ?? {};
  return Object.fromEntries(
    entities.map((entity) => [entity, Number(row[entity] ?? 0)]),
  ) as Record<TEntity, number>;
}
