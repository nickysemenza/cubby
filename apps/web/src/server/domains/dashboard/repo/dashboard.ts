import {
  dashboardLocalCounts,
  type DashboardLocalCounts,
} from "@cubby/schemas/dashboard";
import { entitySummary } from "@cubby/schemas/entity-summary";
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
 * The WHERE behind each entity's homepage/footer/`/system/schema` total: the
 * entity's own list scaffold over its declared opening filter
 * (`presentation.list.initialFilter`), so a total counts exactly what the
 * list opens on. Opening filters use column IDs; the shared compiler maps
 * those to request filter keys before validation.
 */
const countWhere = async (
  db: Database,
  entity: LocalCountEntity,
): Promise<SQL | undefined> => {
  const listEntity = listEntities.find((candidate) => candidate === entity);
  const scaffold = kernelScaffold(entity);
  if (!listEntity || !scaffold)
    throw new Error(`No list scaffold counts ${entity}`);
  const { filters } = parseEntityListInput(listEntity, {
    entity: listEntity,
    filters: buildFiltersFromManifest(
      generatedEntityFilterCodecs[listEntity],
      filterGetterFromColumnFilters<unknown>(
        entitySummary[listEntity].list.initialFilter,
      ),
    ),
  });
  return scaffold.prepareWhere(db, filters);
};

type EntityCounts = Record<LocalCountEntity, number>;

const localCountEntities = dashboardLocalCounts.keyof().options;
const entityCountsSchema = dashboardLocalCounts;

/**
 * Live row counts prepare each declared opening filter, then share one query
 * of scalar `COUNT(*)` subqueries, without list fetches or USDA enrichment. Driven by the
 * shared dashboard local-count schema;
 * one query (not N) because N parallel counts overran the per-request pool
 * (max 5). The homepage still reads only `countableEntities` from this result.
 * Filtered counts stay on the `*.list` procedures.
 */
export const getEntityCounts = async (db: Database): Promise<EntityCounts> => {
  const whereByEntity = new Map(
    await Promise.all(
      localCountEntities.map(
        async (entity) => [entity, await countWhere(db, entity)] as const,
      ),
    ),
  );

  const countCol = (entity: LocalCountEntity): SQL => {
    const where = whereByEntity.get(entity);
    const from = sql`${SHORTCODE_TABLE[entity]}`;
    return where
      ? sql`(SELECT count(*)::int FROM ${from} WHERE ${where})`
      : sql`(SELECT count(*)::int FROM ${from})`;
  };

  const fragments = localCountEntities.map(
    (entity) => sql`${countCol(entity)} AS ${sql.identifier(entity)}`,
  );

  const res = await getDb(db).execute<Record<string, number>>(
    sql`SELECT ${sql.join(fragments, sql`, `)}`,
  );
  const row = res.rows[0];

  return entityCountsSchema.parse(
    Object.fromEntries(
      localCountEntities.map((entity) => [entity, row?.[entity] ?? 0]),
    ),
  );
};
