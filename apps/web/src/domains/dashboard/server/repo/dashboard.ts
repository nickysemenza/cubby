import {
  dashboardLocalCounts,
  type DashboardLocalCounts,
} from "@cubby/schemas/dashboard";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { type SQL, sql } from "drizzle-orm";

import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
} from "~/entity/filters";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import {
  listEntities,
  parseEntityListInput,
} from "~/entity/model/list-contracts";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-utils";

type LocalCountEntity = keyof DashboardLocalCounts;

/**
 * Resolve an entity's list scaffold and declared opening filter
 * (`presentation.list.initialFilter`), so a total counts exactly what the
 * list opens on. Opening filters use column IDs; the shared compiler maps
 * those to request filter keys before validation.
 *
 * Mine is dropped: counts are cached once for the whole household, so they
 * cover everyone, and a link from one opens its list with Mine cleared.
 */
const openingFilterFor = (entity: LocalCountEntity) => {
  const listEntity = listEntities.find((candidate) => candidate === entity);
  const scaffold = kernelScaffold(entity);
  if (!listEntity || !scaffold)
    throw new Error(`No list scaffold counts ${entity}`);
  const { filters } = parseEntityListInput(listEntity, {
    entity: listEntity,
    filters: buildFiltersFromManifest(
      generatedEntityFilterCodecs[listEntity],
      filterGetterFromColumnFilters<unknown>(
        entitySummary[listEntity].list.initialFilter.filter(
          ({ value }) => ![value].flat().includes(CURRENT_MEMBER_FILTER),
        ),
      ),
    ),
  });
  return { scaffold, filters };
};

type EntityCounts = Record<LocalCountEntity, number>;

const localCountEntities = dashboardLocalCounts.keyof().options;
const entityCountsSchema = dashboardLocalCounts;

/**
 * Live row counts share one SQL round trip without list fetches or USDA
 * enrichment. Entities whose opening list shows all live rows (`deletedAt IS
 * NULL` with no extra opening filter, scope, or population predicate) are
 * counted together in one `GROUP BY kind` scan of `"Entity"` instead of
 * scanning each payload table's heap; filtered entities keep their own
 * scaffold `COUNT(*)` subquery. Driven by the shared dashboard local-count
 * schema; one query (not N) because N parallel counts overran the per-request
 * pool (max 5). The homepage still reads only `countableEntities` from this
 * result. Filtered counts stay on the `*.list` procedures.
 */
export const getEntityCounts = async (db: Database): Promise<EntityCounts> => {
  const plainEntities = new Set<LocalCountEntity>();
  const filteredWheres = new Map<LocalCountEntity, SQL | undefined>();

  await Promise.all(
    localCountEntities.map(async (entity) => {
      const { scaffold, filters } = openingFilterFor(entity);
      if (scaffold.countsAllLiveRows(filters)) {
        plainEntities.add(entity);
        return;
      }
      filteredWheres.set(entity, await scaffold.prepareWhere(db, filters));
    }),
  );

  const countCol = (entity: LocalCountEntity): SQL => {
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

  const fragments = localCountEntities.map(
    (entity) => sql`${countCol(entity)} AS ${sql.identifier(entity)}`,
  );

  const query = sql`SELECT ${sql.join(fragments, sql`, `)}`;

  const res = await getDb(db).execute<Record<string, number>>(query);
  const row = res.rows[0];

  return entityCountsSchema.parse(
    Object.fromEntries(
      localCountEntities.map((entity) => [entity, row?.[entity] ?? 0]),
    ),
  );
};

/**
 * Atomically fold append-only `"EntityKindCountDelta"` rows into `"EntityKindCount"`.
 * Concurrent inserts append new delta rows without blocking; MVCC readers always
 * see exact `base + uncompacted deltas`.
 */
export async function compactEntityKindCounts(db: Database): Promise<number> {
  const res = await getDb(db).execute<{ compacted: number }>(sql`
    WITH drained AS (
      DELETE FROM "EntityKindCountDelta"
      RETURNING kind, delta
    ),
    rolled AS (
      SELECT kind, sum(delta)::int AS delta
      FROM drained
      GROUP BY kind
      HAVING sum(delta) <> 0
      ORDER BY kind
    ),
    applied AS (
      INSERT INTO "EntityKindCount" (kind, "liveCount")
      SELECT kind, delta
      FROM rolled
      ON CONFLICT (kind) DO UPDATE SET
        "liveCount" = GREATEST(0, "EntityKindCount"."liveCount" + EXCLUDED."liveCount")
      RETURNING kind
    )
    SELECT (SELECT count(*)::int FROM drained) AS compacted
  `);
  return res.rows[0]?.compacted ?? 0;
}
