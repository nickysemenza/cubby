import { dataQuality, type DataQuality } from "@cubby/schemas/data-quality";
import { entityRoster, searchableEntities } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  WORK_RECORD_ORDER,
  type WorkRecordBrowseInput,
  type WorkRecordBrowseItem,
  type WorkRecordBrowseOut,
  type WorkRecordCountsByListEntity,
  type WorkRecordCountsOut,
  type WorkRecordEntity,
} from "~/domains/work/work-records.contract";
import {
  recordFact,
  recordQualifier,
} from "~/entity/components/record-pill-identity";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import {
  countLexicalSearchCandidates,
  findLexicalSearchCandidates,
} from "~/server/generic/search/service/search.service";
import { createLogger } from "~/server/observability/log";

const log = createLogger("workRecords");

const SEARCHABLE_SET: ReadonlySet<string> = new Set(searchableEntities);

/** Non-searchable entities whose owning generic list accepts a native text filter. */
const NATIVE_TEXT_FILTER_KEY: Partial<Record<ListEntity, string>> = {
  ledgerParty: "search",
  ledgerTransfer: "search",
  vendorAccount: "search",
  productCategory: "search",
  device: "search",
  deviceInstall: "installationId",
  spendingCategory: "search",
  email: "search",
  shopOrder: "search",
  artist: "search",
};

export type WorkRecordsContext = EntityKernelContext & {
  usdaService: NonNullable<EntityKernelContext["usdaService"]>;
};

export function projectionFieldsForListEntity(entity: ListEntity): string[] {
  const roster = entityRoster[entity];
  const fields = ["id", roster.titleField, "dataQuality"];
  if (roster.recordQualifierField) fields.push(roster.recordQualifierField);
  if (roster.recordFact?.field) fields.push(roster.recordFact.field);
  return [...new Set(fields)];
}

function readProjectedText(
  row: Record<string, unknown>,
  field: string,
): string | null {
  const direct = row[field];
  if (typeof direct === "string") {
    const trimmed = direct.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const fields = row.fields;
  if (fields && typeof fields === "object" && field in fields) {
    const unwrapped: unknown = fieldValueOf(
      (fields as Record<string, unknown>)[field] as never,
    );
    if (typeof unwrapped === "string") {
      const trimmed = unwrapped.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

function readProjectedQuality(
  row: Record<string, unknown>,
): DataQuality | null {
  const fields = row.fields;
  const raw =
    fields && typeof fields === "object" && "dataQuality" in fields
      ? fieldValueOf((fields as Record<string, unknown>).dataQuality as never)
      : row.dataQuality;
  const parsed = dataQuality.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function toBrowseItem(
  entity: ListEntity,
  row: Record<string, unknown>,
): WorkRecordBrowseItem {
  const roster = entityRoster[entity];
  const id = typeof row.id === "string" ? row.id : "";
  const name = readProjectedText(row, roster.titleField) ?? roster.singular;
  const qualifier = recordQualifier(entity, row);
  const fact = recordFact(entity, row);
  return {
    entity,
    id,
    name,
    qualifier,
    keyFact: fact?.text ?? null,
    ...(fact?.negative ? { keyFactNegative: true } : {}),
    dataQuality: readProjectedQuality(row),
  };
}

function toUsdaBrowseItem(food: UsdaFoodListRow): WorkRecordBrowseItem {
  const linkedProducts = food.linkedProducts.map((product) => ({
    id: product.id,
    name: product.name,
  }));
  const count = linkedProducts.length;
  const keyFact = [
    dataTypeLabel(food.foodInfo.data_type),
    `FDC ${food.fdc_id}`,
    count > 0 ? countLabel(count, "linked product") : "Not linked",
  ].join(" · ");
  return {
    entity: "usda-food",
    id: String(food.fdc_id),
    name: food.foodInfo.description,
    qualifier: dataTypeLabel(food.foodInfo.data_type),
    keyFact,
    dataQuality: null,
    usdaMeta: {
      fdcId: food.fdc_id,
      dataType: food.foodInfo.data_type,
      linkedProductCount: count,
      linkedProducts,
    },
  };
}

/**
 * Count every live visible row for all 38 list entities in one SQL round trip
 * using each entity's owning generic list scaffold with empty filters (no
 * `initialFilter` truncation, no eager row hydration).
 */
async function countAllListEntities(
  db: Database,
): Promise<WorkRecordCountsByListEntity> {
  const plainEntities = new Set<ListEntity>();
  const filteredWheres = new Map<ListEntity, SQL | undefined>();

  await Promise.all(
    listEntities.map(async (entity) => {
      const scaffold = await loadKernelScaffold(entity);
      if (!scaffold) throw new Error(`No list scaffold counts ${entity}`);
      if (scaffold.countsAllLiveRows({})) {
        plainEntities.add(entity);
        return;
      }
      filteredWheres.set(entity, await scaffold.prepareWhere(db, {}));
    }),
  );

  const countCol = (entity: ListEntity): SQL => {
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

  const fragments = listEntities.map(
    (entity) => sql`${countCol(entity)} AS ${sql.identifier(entity)}`,
  );
  const res = await getDb(db).execute<Record<string, number>>(
    sql`SELECT ${sql.join(fragments, sql`, `)}`,
  );
  const row = res.rows[0] ?? {};
  return Object.fromEntries(
    listEntities.map((entity) => [entity, Number(row[entity] ?? 0)]),
  ) as WorkRecordCountsByListEntity;
}

async function countLinkedUsdaFoods(
  usdaService: WorkRecordsContext["usdaService"],
  nameFilter?: string,
): Promise<WorkRecordCountsOut["usdaLinked"]> {
  try {
    const count = usdaService.countLinkedFoods
      ? await usdaService.countLinkedFoods(nameFilter, true)
      : (
          await usdaService.listFoods(
            nameFilter,
            undefined,
            nameFilter
              ? { orderBy: "relevance", direction: "asc" }
              : { orderBy: "fdc_id", direction: "asc" },
            { pageIndex: 0, pageSize: 0 },
            true,
            undefined,
            true,
          )
        ).count;
    return {
      available: true,
      count,
      error: null,
    };
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : "Linked USDA foods are unavailable right now.";
    log.warn("Linked USDA food count unavailable", { error });
    return {
      available: false,
      count: null,
      error: message,
    };
  }
}

export async function readWorkRecordCounts(
  context: Pick<WorkRecordsContext, "db" | "usdaService">,
  now: Date = new Date(),
): Promise<WorkRecordCountsOut> {
  const [counts, usdaLinked] = await Promise.all([
    countAllListEntities(context.db),
    countLinkedUsdaFoods(context.usdaService),
  ]);
  const localTotal = listEntities.reduce(
    (sum, entity) => sum + (counts[entity] ?? 0),
    0,
  );
  return {
    observedAt: now.toISOString(),
    counts,
    usdaLinked,
    totalKnown: localTotal + (usdaLinked.count ?? 0),
  };
}

/**
 * Fetch an arbitrary `[offset, offset + take)` slice from one entity's owning
 * generic list projection without hydrating rows outside the slice.
 */
async function readEntitySlice(
  context: WorkRecordsContext,
  entity: ListEntity,
  offset: number,
  take: number,
  filters: Record<string, unknown> = {},
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  if (take <= 0) return { items: [], totalCount: 0 };
  const operations = await listOperations(entity);
  const fields = projectionFieldsForListEntity(entity);
  const chunkSize = Math.min(100, Math.max(take, 50));
  const firstPage = Math.floor(offset / chunkSize);
  const lastPage = Math.floor((offset + take - 1) / chunkSize);
  const collected: WorkRecordBrowseItem[] = [];
  let totalCount = 0;

  for (let pageIndex = firstPage; pageIndex <= lastPage; pageIndex++) {
    const page = await operations.listFields(
      context,
      {
        filters,
        pagination: { pageIndex, pageSize: chunkSize },
        includeCount: pageIndex === firstPage,
        includeTotals: false,
        includeSummaries: false,
        includeActions: false,
      },
      fields,
    );
    if (pageIndex === firstPage) totalCount = page.meta.totalCount ?? 0;
    for (const row of page.items) {
      collected.push(toBrowseItem(entity, row));
    }
    if (!page.meta.hasNextPage) break;
  }

  const start = offset - firstPage * chunkSize;
  return {
    items: collected.slice(start, start + take),
    totalCount,
  };
}

async function readLinkedUsdaSlice(
  context: WorkRecordsContext,
  offset: number,
  take: number,
  nameFilter?: string,
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  if (take <= 0) return { items: [], totalCount: 0 };
  const chunkSize = Math.min(100, Math.max(take, 50));
  const firstPage = Math.floor(offset / chunkSize);
  const lastPage = Math.floor((offset + take - 1) / chunkSize);
  const collected: WorkRecordBrowseItem[] = [];
  let totalCount = 0;

  for (let pageIndex = firstPage; pageIndex <= lastPage; pageIndex++) {
    const page = await context.usdaService.listFoods(
      nameFilter,
      undefined,
      nameFilter
        ? { orderBy: "relevance", direction: "asc" }
        : { orderBy: "fdc_id", direction: "asc" },
      { pageIndex, pageSize: chunkSize },
      true,
      undefined,
      true,
    );
    if (pageIndex === firstPage) totalCount = page.count;
    for (const food of page.data) {
      collected.push(toUsdaBrowseItem(food));
    }
    if ((pageIndex + 1) * chunkSize >= page.count) break;
  }

  const start = offset - firstPage * chunkSize;
  return {
    items: collected.slice(start, start + take),
    totalCount,
  };
}

/**
 * Fallback shortcode + title match for the 7 non-searchable entities that have
 * no native text filter in their manifest (`run`, `imageJob`, `wishlistItem`,
 * `place`, `outing`, `inventorySet`, `price`). Returns only matched shortcodes
 * so row projection still goes through `listOperations(entity).listFields`.
 */
async function findFallbackShortcodesSlice(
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

async function hydrateByShortcodes(
  context: WorkRecordsContext,
  refs: readonly { entity: ListEntity; id: string }[],
): Promise<WorkRecordBrowseItem[]> {
  if (refs.length === 0) return [];
  const byEntity = new Map<ListEntity, string[]>();
  for (const ref of refs) {
    const ids = byEntity.get(ref.entity) ?? [];
    if (!ids.includes(ref.id)) ids.push(ref.id);
    byEntity.set(ref.entity, ids);
  }
  const resolved = new Map<string, WorkRecordBrowseItem>();
  await mapConcurrently([...byEntity.entries()], 3, async ([entity, ids]) => {
    const operations = await listOperations(entity);
    const fields = projectionFieldsForListEntity(entity);
    const page = await operations.listFields(
      context,
      {
        filters: { ids },
        pagination: { pageIndex: 0, pageSize: Math.min(100, ids.length) },
        includeCount: false,
        includeTotals: false,
        includeSummaries: false,
        includeActions: false,
      },
      fields,
    );
    for (const row of page.items) {
      const item = toBrowseItem(entity, row);
      resolved.set(`${entity}:${item.id}`, item);
    }
  });
  return refs
    .map((ref) => resolved.get(`${ref.entity}:${ref.id}`))
    .filter((item): item is WorkRecordBrowseItem => item !== undefined);
}

async function searchSingleListEntity(
  context: WorkRecordsContext,
  entity: ListEntity,
  query: string,
  pageIndex: number,
  pageSize: number,
): Promise<{ items: WorkRecordBrowseItem[]; totalCount: number }> {
  const parsedCode = parseShortcode(query);
  if (parsedCode && parsedCode.type === entity) {
    return readEntitySlice(context, entity, pageIndex * pageSize, pageSize, {
      ids: [parsedCode.shortcode],
    });
  }
  if (SEARCHABLE_SET.has(entity)) {
    return readEntitySlice(context, entity, pageIndex * pageSize, pageSize, {
      searchQuery: query,
    });
  }
  const nativeKey = NATIVE_TEXT_FILTER_KEY[entity];
  if (nativeKey) {
    return readEntitySlice(context, entity, pageIndex * pageSize, pageSize, {
      [nativeKey]: query,
    });
  }
  const offset = pageIndex * pageSize;
  const { shortcodes, totalCount } = await findFallbackShortcodesSlice(
    context.db,
    entity,
    query,
    offset,
    pageSize,
  );
  const items = await hydrateByShortcodes(
    context,
    shortcodes.map((id) => ({ entity, id })),
  );
  return { items, totalCount };
}

const browseInputSchema = z.object({
  type: z.enum([...listEntities, "usda-food"]).optional(),
  query: z.string().trim().max(200).optional(),
  pageIndex: z.number().int().min(0).default(0),
  pageSize: z.number().int().min(1).max(100).default(50),
});

export async function browseWorkRecords(
  context: WorkRecordsContext,
  rawInput: WorkRecordBrowseInput,
  now: Date = new Date(),
): Promise<WorkRecordBrowseOut> {
  const input = browseInputSchema.parse(rawInput);
  const { type, pageIndex, pageSize } = input;
  const query = input.query && input.query.length > 0 ? input.query : undefined;
  const partialWarnings: string[] = [];

  // Single-type path: delegate straight to the owning list API.
  if (type) {
    if (type === "usda-food") {
      try {
        const result = await readLinkedUsdaSlice(
          context,
          pageIndex * pageSize,
          pageSize,
          query,
        );
        return {
          observedAt: now.toISOString(),
          items: result.items,
          totalCount: result.totalCount,
          pageIndex,
          pageSize,
          hasNextPage: (pageIndex + 1) * pageSize < result.totalCount,
          partialWarnings,
        };
      } catch (error) {
        log.warn("Linked USDA food browse unavailable", { error });
        throw error;
      }
    }
    const result = query
      ? await searchSingleListEntity(context, type, query, pageIndex, pageSize)
      : await readEntitySlice(context, type, pageIndex * pageSize, pageSize);
    return {
      observedAt: now.toISOString(),
      items: result.items,
      totalCount: result.totalCount,
      pageIndex,
      pageSize,
      hasNextPage: (pageIndex + 1) * pageSize < result.totalCount,
      partialWarnings,
    };
  }

  // Cross-type unfiltered browse: slice canonically across per-type counts so
  // only the 1–3 entity types intersecting the requested page are read.
  if (!query) {
    const summary = await readWorkRecordCounts(context, now);
    if (!summary.usdaLinked.available) {
      partialWarnings.push(
        "Linked USDA foods could not be loaded right now; local records are shown below.",
      );
    }
    const pageStart = pageIndex * pageSize;
    const pageEnd = pageStart + pageSize;
    let cursor = 0;
    const slices: Array<{
      entity: WorkRecordEntity;
      offset: number;
      take: number;
    }> = [];

    for (const entity of WORK_RECORD_ORDER) {
      const count =
        entity === "usda-food"
          ? (summary.usdaLinked.count ?? 0)
          : (summary.counts[entity] ?? 0);
      if (count <= 0) continue;
      const entityStart = cursor;
      const entityEnd = cursor + count;
      cursor = entityEnd;
      if (entityEnd <= pageStart) continue;
      if (entityStart >= pageEnd) break;
      const sliceStart = Math.max(0, pageStart - entityStart);
      const sliceEnd = Math.min(count, pageEnd - entityStart);
      slices.push({
        entity,
        offset: sliceStart,
        take: sliceEnd - sliceStart,
      });
    }

    const pages = await mapConcurrently(slices, 3, async (slice) => {
      if (slice.entity === "usda-food") {
        try {
          return (await readLinkedUsdaSlice(context, slice.offset, slice.take))
            .items;
        } catch (error) {
          log.warn("Linked USDA slice unavailable during All records browse", {
            error,
          });
          partialWarnings.push("Linked USDA foods could not be loaded.");
          return [];
        }
      }
      return (
        await readEntitySlice(context, slice.entity, slice.offset, slice.take)
      ).items;
    });

    const items = pages.flat();
    return {
      observedAt: summary.observedAt,
      items,
      totalCount: summary.totalKnown,
      pageIndex,
      pageSize,
      hasNextPage: pageEnd < summary.totalKnown,
      partialWarnings,
    };
  }

  // Cross-type search:
  // 1) Exact shortcode match hits only the owning entity list.
  const parsedCode = parseShortcode(query);
  if (parsedCode) {
    const exact = await readEntitySlice(
      context,
      parsedCode.type,
      pageIndex * pageSize,
      pageSize,
      { ids: [parsedCode.shortcode] },
    );
    return {
      observedAt: now.toISOString(),
      items: exact.items,
      totalCount: exact.totalCount,
      pageIndex,
      pageSize,
      hasNextPage: (pageIndex + 1) * pageSize < exact.totalCount,
      partialWarnings,
    };
  }

  // 2) General text search across searchable entities (indexed lexical count +
  // offset), non-searchable entities with live rows, and linked USDA foods.
  // Compute exact counts per bucket first so totals stay stable across pages
  // and only buckets overlapping `[pageStart, pageEnd)` are hydrated.
  const summary = await readWorkRecordCounts(context, now);
  const nonSearchableEntities = listEntities.filter(
    (entity) =>
      !SEARCHABLE_SET.has(entity) && (summary.counts[entity] ?? 0) > 0,
  );
  const listEntitySet = new Set<string>(listEntities);
  const searchableListKinds = searchableEntities.filter((entity) =>
    listEntitySet.has(entity),
  );

  const [lexicalTotal, nonSearchableCounts, usdaTotal] = await Promise.all([
    countLexicalSearchCandidates(context.db, {
      query,
      entityKinds: searchableListKinds,
    }),
    mapConcurrently(nonSearchableEntities, 3, async (entity) => {
      const nativeKey = NATIVE_TEXT_FILTER_KEY[entity];
      if (nativeKey) {
        const operations = await listOperations(entity);
        const page = await operations.listFields(
          context,
          {
            filters: { [nativeKey]: query },
            pagination: { pageIndex: 0, pageSize: 1 },
            includeCount: true,
            includeTotals: false,
            includeSummaries: false,
            includeActions: false,
          },
          ["id"],
        );
        return { entity, count: page.meta.totalCount ?? 0 };
      }
      const { totalCount } = await findFallbackShortcodesSlice(
        context.db,
        entity,
        query,
        0,
        0,
      );
      return { entity, count: totalCount };
    }),
    summary.usdaLinked.available
      ? summary.usdaLinked.count && summary.usdaLinked.count > 0
        ? countLinkedUsdaFoods(context.usdaService, query).then((result) => {
            if (!result.available) {
              partialWarnings.push(
                "Linked USDA foods could not be searched right now.",
              );
              return 0;
            }
            return result.count ?? 0;
          })
        : Promise.resolve(0)
      : Promise.resolve(
          (() => {
            partialWarnings.push(
              "Linked USDA foods are unavailable right now; local records are shown below.",
            );
            return 0;
          })(),
        ),
  ]);

  type SearchBucket =
    | { kind: "lexical"; count: number }
    | { kind: "nonSearchable"; entity: ListEntity; count: number }
    | { kind: "usda"; count: number };

  const buckets: SearchBucket[] = [
    ...(lexicalTotal > 0
      ? [{ kind: "lexical" as const, count: lexicalTotal }]
      : []),
    ...nonSearchableCounts
      .filter(({ count }) => count > 0)
      .map(({ entity, count }) => ({
        kind: "nonSearchable" as const,
        entity,
        count,
      })),
    ...(usdaTotal > 0 ? [{ kind: "usda" as const, count: usdaTotal }] : []),
  ];

  const totalCount = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  const pageStart = pageIndex * pageSize;
  const pageEnd = pageStart + pageSize;
  let cursor = 0;
  const slices: Array<{
    bucket: SearchBucket;
    offset: number;
    take: number;
  }> = [];

  for (const bucket of buckets) {
    const bucketStart = cursor;
    const bucketEnd = cursor + bucket.count;
    cursor = bucketEnd;
    if (bucketEnd <= pageStart) continue;
    if (bucketStart >= pageEnd) break;
    const sliceStart = Math.max(0, pageStart - bucketStart);
    const sliceEnd = Math.min(bucket.count, pageEnd - bucketStart);
    slices.push({
      bucket,
      offset: sliceStart,
      take: sliceEnd - sliceStart,
    });
  }

  const hydratedSlices = await mapConcurrently(slices, 3, async (slice) => {
    if (slice.bucket.kind === "lexical") {
      const hits = await findLexicalSearchCandidates(
        context.db,
        {
          query,
          entityKinds: searchableListKinds,
          offset: slice.offset,
          limit: slice.take,
        },
        slice.take,
      );
      const refs = hits.flatMap((hit) => {
        const entity = listEntities.find(
          (candidate) => candidate === hit.entityKind,
        );
        return entity ? [{ entity, id: hit.id }] : [];
      });
      return hydrateByShortcodes(context, refs);
    }
    if (slice.bucket.kind === "usda") {
      try {
        return (
          await readLinkedUsdaSlice(context, slice.offset, slice.take, query)
        ).items;
      } catch (error) {
        log.warn("Linked USDA search slice failed", { error });
        partialWarnings.push(
          "Linked USDA foods could not be searched right now.",
        );
        return [];
      }
    }
    const { entity } = slice.bucket;
    const nativeKey = NATIVE_TEXT_FILTER_KEY[entity];
    if (nativeKey) {
      return (
        await readEntitySlice(context, entity, slice.offset, slice.take, {
          [nativeKey]: query,
        })
      ).items;
    }
    const { shortcodes } = await findFallbackShortcodesSlice(
      context.db,
      entity,
      query,
      slice.offset,
      slice.take,
    );
    return hydrateByShortcodes(
      context,
      shortcodes.map((id) => ({ entity, id })),
    );
  });

  const items = hydratedSlices.flat();
  return {
    observedAt: summary.observedAt,
    items,
    totalCount,
    pageIndex,
    pageSize,
    hasNextPage: pageEnd < totalCount,
    partialWarnings,
  };
}
