import { scoredEntities } from "@cubby/schemas/data-quality";
import { entityRefKey, type Entity } from "@cubby/schemas/entity";
import {
  shortcodeEntities,
  entityManifest,
} from "@cubby/schemas/entity-manifest";
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  entityRecordSchema,
  type EntityRecordsInput,
} from "~/contracts/entity-records.schema";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import {
  householdDayRangeConditions,
  textArrayParam,
} from "~/server/db/helpers/query";
import {
  entityDisplayImagePresenceSql,
  resolveEntityDisplayImageLists,
} from "~/server/entity-kernel/repo/entity-display-image";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { gapCountSql, statusSql } from "~/server/generic/data-quality/repo/sql";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";

const scored = (kind: Entity): kind is (typeof scoredEntities)[number] =>
  scoredEntities.some((candidate) => candidate === kind);

const privateRowSchema = entityRecordSchema
  .omit({ displayImages: true })
  .extend({
    dbId: z.string(),
    missing: z.coerce.number().int().min(0).nullable(),
  });

/** Compute costly display fields before paging only when query semantics need them. */
async function buildEntityRecordsQuery(
  input: EntityRecordsInput,
): Promise<SQL> {
  // Named records visit only the payload tables their prefixes name.
  const parsedIds = input.ids?.map(parseShortcode).filter((id) => id !== null);
  const idKinds = parsedIds && new Set(parsedIds.map((id) => id.type));
  const shortcodes = parsedIds?.map((id) => id.shortcode);
  const kinds = includeExcludeValues(
    shortcodeEntities,
    input.kinds,
    input.kindsExclude,
  ).filter((kind) => !idKinds || idKinds.has(kind));
  if (kinds.length === 0)
    return sql`SELECT 0 AS "totalCount", '[]'::json AS items`;
  const earlyName = Boolean(input.q) || input.orderBy === "name";
  const earlyQuality =
    input.orderBy === "missing" ||
    input.missingMin !== undefined ||
    input.missingMax !== undefined;
  const earlyImage = input.orderBy === "hasImage" || Boolean(input.image);
  const missingFor = (kind: Entity) =>
    scored(kind)
      ? gapCountSql(kind, storedEntryFor(kind).table)
      : sql`NULL::bigint`;
  const pageBranches: SQL[] = [];
  const branches = await Promise.all(
    kinds.map(async (kind) => {
      const table = entityManifest[kind].dbTable;
      if (!table)
        throw new Error(`Shortcode entity ${kind} has no payload table`);
      const payload = sql.identifier(table);
      const columns = getTableColumns(SHORTCODE_TABLE[kind]);
      const updatedAt = columns.updatedAt;
      const id = sql`${payload}."id"`;
      const fields = {
        name: sql`${await labelSql(kind, `"${table}"`)} AS name`,
        missing: sql`${missingFor(kind)} AS missing`,
        image: sql`${await entityDisplayImagePresenceSql(kind, id)} AS "hasImage"`,
      };
      const early: SQL[] = [];
      // Status is display-only: evaluate it for the requested page, never the roster.
      const late: SQL[] = [
        sql`, ${scored(kind) ? statusSql(kind, storedEntryFor(kind).table) : sql`NULL::text`} AS "qualityStatus"`,
      ];
      for (const [field, needed] of [
        [fields.name, earlyName],
        [fields.missing, earlyQuality],
        [fields.image, earlyImage],
      ] as const) {
        (needed ? early : late).push(sql`, ${field}`);
      }
      pageBranches.push(sql`
        SELECT page.* ${sql.join(late, sql``)}
        FROM page JOIN ${payload} ON ${id} = page."dbId"::uuid
        WHERE page.kind = ${kind}
      `);
      return sql`
      SELECT identity.id::text AS "dbId", identity.shortcode AS id,
        identity.kind, identity."createdAt", ${updatedAt} AS "updatedAt"
        ${sql.join(early, sql``)}
      FROM "Entity" identity JOIN ${payload} ON ${id} = identity.id
      WHERE identity.kind = ${kind} AND ${notDeleted("identity")}
        AND identity."mergedIntoId" IS NULL AND ${notDeleted(SHORTCODE_TABLE[kind])}
        ${shortcodes ? sql`AND identity.shortcode = ANY(${textArrayParam(shortcodes)})` : sql``}
    `;
    }),
  );
  const predicates: SQL[] = [];
  if (input.q) {
    const pattern = ilikeContains(input.q);
    predicates.push(sql`(name ILIKE ${pattern} OR id ILIKE ${pattern})`);
  }
  if (input.image) predicates.push(sql`"hasImage" = ${input.image === "has"}`);
  if (input.missingMin !== undefined)
    predicates.push(sql`missing >= ${input.missingMin}`);
  if (input.missingMax !== undefined)
    predicates.push(sql`missing <= ${input.missingMax}`);
  for (const [column, from, to] of [
    ["createdAt", input.createdFrom, input.createdTo],
    ["updatedAt", input.updatedFrom, input.updatedTo],
  ] as const) {
    for (const bound of householdDayRangeConditions(
      sql`${sql.identifier(column)}`,
      from,
      to,
    ))
      if (bound) predicates.push(bound);
  }
  const where = predicates.length
    ? sql`WHERE ${sql.join(predicates, sql` AND `)}`
    : sql``;
  const order = sql.identifier(input.orderBy);
  const direction = input.direction === "asc" ? sql`ASC` : sql`DESC`;
  // One snapshot supplies both rows and count, including empty/out-of-range pages.
  return sql`
    WITH roster AS (${sql.join(branches, sql` UNION ALL `)}),
    filtered AS (SELECT * FROM roster ${where}),
    page AS MATERIALIZED (
      SELECT * FROM filtered ORDER BY ${order} ${direction} NULLS LAST, id ASC
      LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}
    ),
    enriched AS (${sql.join(pageBranches, sql` UNION ALL `)})
    SELECT (SELECT count(*)::int FROM filtered) AS "totalCount",
      COALESCE((SELECT json_agg(enriched ORDER BY ${order} ${direction} NULLS LAST, id ASC) FROM enriched), '[]'::json) AS items
  `;
}

export async function listEntityRecords(
  db: Database,
  input: EntityRecordsInput,
) {
  const result = await unwrapDb(db).execute(
    await buildEntityRecordsQuery(input),
    "objects",
  );
  const parsed = z
    .object({
      totalCount: z.coerce.number().int().nonnegative(),
      items: z.array(privateRowSchema),
    })
    .parse(result[0]);
  const images = await resolveEntityDisplayImageLists(
    db,
    parsed.items.map((row) => ({
      entityKind: row.kind,
      entityId: row.dbId,
    })),
  );
  return {
    totalCount: parsed.totalCount,
    items: parsed.items.map(({ dbId, ...row }) =>
      entityRecordSchema.parse({
        ...row,
        displayImages: images.get(entityRefKey(row.kind, dbId)) ?? [],
      }),
    ),
  };
}
