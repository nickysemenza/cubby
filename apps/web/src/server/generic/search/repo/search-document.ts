export { requestedRows as searchRequestedRows } from "~/server/db/helpers/requested";
import { entityRefKey, entitySchema } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityMembership } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import {
  embeddableEntities,
  isEmbeddableEntity,
  searchDestinationSchema,
  type SearchableEntity,
  type SearchableEntityRef,
  type SearchPlacementSummary,
  searchableEntities,
  searchableEntitySchema,
  searchMatchKindSchema,
  searchMatchFieldSchema,
  type SearchMatchKind,
  type SearchMatchField,
} from "@cubby/schemas/search";
import {
  DEFAULT_EMBEDDING_MODEL,
  getEmbeddingModelConfig,
} from "@cubby/shared/ai/models";
import { sha256Hex } from "@cubby/shared/sha256";
import { isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { listEntities } from "~/entity/model/list-contracts";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { normalizeSearchText } from "~/lib/search-normalization";
import {
  extractKeyFromUrl,
  getR2PublicUrl,
} from "~/server/clients/r2-public-url";
import { Database, type DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  unwrapDb,
  isTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam, columnArrayParam } from "~/server/db/helpers/query";
import {
  requested as requestedRecords,
  requestedRows as searchRequestedRowsLocal,
} from "~/server/db/helpers/requested";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadSelectedDescriptions } from "~/server/domains/image/repo/image-description-selection";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  documentEmbeddingHash,
  joinEmbeddingBody,
} from "~/server/generic/embedding/repo/semantic/hash";
import { dualSearchVector } from "~/server/generic/search/repo/search-lexical";
import type {
  SearchFactLoader,
  SearchHitRef,
  SearchableEntityText,
} from "~/server/generic/search/repo/search-read-port";
import { liveAliasSql } from "~/server/lib/live-row";

export type { SearchableEntityText } from "~/server/generic/search/repo/search-read-port";

/**
 * One loader call per entity type for a whole set of ids.
 */
export async function getEmbeddingTextsForRefs(
  db: Database | DrizzleTransaction,
  idsByType: ReadonlyMap<SearchableEntity, string[]>,
): Promise<SearchableEntityText[]> {
  // Lazy: domain repositories reach this module, and the scaffold registry
  // imports every repository.
  const { kernelScaffold } = await import("~/server/entity-kernel/scaffolds");
  const chunks = await Promise.all(
    [...idsByType].map(([entityKind, ids]) =>
      ids.length === 0
        ? Promise.resolve<SearchableEntityText[]>([])
        : (() => {
            const port = kernelScaffold(entityKind)?.search;
            if (!port) throw new Error(`${entityKind} has no search read port`);
            return port.embedding(db, { ids });
          })(),
    ),
  );
  return chunks.flat();
}

/** Schema constants for search SQL; services reach them here, not in db/. */
export const searchEntitySql = (kind: SearchableEntity) =>
  sqlEnumConstant(searchableEntitySchema, kind);
export const searchMatchKindSql = (kind: SearchMatchKind) =>
  sqlEnumConstant(searchMatchKindSchema, kind);
export const searchMatchFieldSql = (field: SearchMatchField) =>
  sqlEnumConstant(searchMatchFieldSchema, field);
const imageEntity = sqlEnumConstant(entitySchema, entitySchema.enum.image);

interface SearchDocumentSource {
  entityKind: SearchableEntity;
  entityId: string;
  shortcode: string;
  title: string;
  subtitle: string | null;
  typeHint: string | null;
  aliases: string[];
  keywords: string[];
}

export interface SearchDocumentProjection {
  groupProductId: string | null;
  groupRole: "anchor" | "activity" | null;
  emoji: string | null;
  coverImageKey: string | null;
  facts: string[];
  fieldFacts: Record<string, unknown>;
  placementSummary: SearchPlacementSummary | null;
}

const EMPTY_PROJECTION: SearchDocumentProjection = {
  groupProductId: null,
  groupRole: null,
  emoji: null,
  coverImageKey: null,
  facts: [],
  fieldFacts: {},
  placementSummary: null,
};

/** Resolve a stored cover key or absolute URL into a public image URL. */
export function resolveSearchCoverUrl(
  coverImageKey: string | null | undefined,
): string | null {
  if (!coverImageKey) return null;
  if (/^https?:\/\//iu.test(coverImageKey)) return coverImageKey;
  return getR2PublicUrl(coverImageKey);
}

const asDatabase = (db: Database | DrizzleTransaction): Database =>
  db instanceof Database ? db : databaseForTransaction(db);

const groupRelationRowSchema = z.object({
  entityKind: searchableEntitySchema,
  entityId: z.uuid(),
  productId: z.uuid().nullable(),
});

const placementSummaryRowSchema = z.object({
  productId: z.uuid(),
  placementCount: z.number().int().nonnegative(),
  componentPlacementCount: z.number().int().nonnegative(),
  locationPaths: z.array(z.string()),
});

async function loadProductPlacementSummaries(
  db: Database | DrizzleTransaction,
  productIds: readonly string[],
): Promise<Map<string, SearchPlacementSummary>> {
  if (productIds.length === 0) return new Map();
  const requested = searchRequestedRowsLocal(
    productIds.map((productId) => ({ productId })),
    { productId: "uuid" },
    "requested_products",
  );
  const rows = await executeSearchDocumentSql(
    db,
    placementSummaryRowSchema,
    sql`
      WITH RECURSIVE requested AS (SELECT * FROM ${requested.from}),
      direct_placements AS (
        SELECT ie.id, ie."productId", ie."locationId"
        FROM "InventoryEntry" ie
        JOIN requested r ON r."productId" = ie."productId"
        JOIN "Location" l ON l.id = ie."locationId" AND ${liveAliasSql("l")}
        WHERE ${liveAliasSql("ie")}
      ),
      component_placements AS (
        SELECT ie.id, pc."fromEntityId" AS "productId", ie."locationId"
        FROM "EntityLink" pc
        JOIN requested r ON r."productId" = pc."fromEntityId"
        JOIN "Product" component ON component.id = pc."toEntityId" AND ${liveAliasSql("component")}
        JOIN "InventoryEntry" ie ON ie."productId" = component.id AND ${liveAliasSql("ie")}
        JOIN "Location" l ON l.id = ie."locationId" AND ${liveAliasSql("l")}
        WHERE ${liveAliasSql("pc")} AND pc."kind" = 'productComponent'
      ),
      all_locations AS (
        SELECT DISTINCT "locationId" FROM direct_placements
        UNION
        SELECT DISTINCT "locationId" FROM component_placements
      ),
      location_tree AS (
        SELECT l.id AS "leafId", l.id, l."parentId", l.name, 0 AS depth
        FROM all_locations al
        JOIN "Location" l ON l.id = al."locationId" AND ${liveAliasSql("l")}
        UNION ALL
        SELECT child."leafId", parent.id, parent."parentId", parent.name, child.depth + 1
        FROM "Location" parent
        JOIN location_tree child ON child."parentId" = parent.id
        WHERE ${liveAliasSql("parent")}
      ),
      location_paths AS (
        SELECT "leafId" AS "locationId",
          string_agg(name, ' › ' ORDER BY depth DESC) AS path
        FROM location_tree
        GROUP BY "leafId"
      ),
      direct_counts AS (
        SELECT "productId", count(*)::int AS cnt FROM direct_placements GROUP BY "productId"
      ),
      component_counts AS (
        SELECT "productId", count(*)::int AS cnt FROM component_placements GROUP BY "productId"
      ),
      ranked_paths AS (
        SELECT combined."productId", lp.path,
          row_number() OVER (PARTITION BY combined."productId" ORDER BY min(combined.priority), lp.path) AS rn
        FROM (
          SELECT "productId", "locationId", 0 AS priority FROM direct_placements
          UNION ALL
          SELECT "productId", "locationId", 1 AS priority FROM component_placements
        ) combined
        JOIN location_paths lp ON lp."locationId" = combined."locationId"
        GROUP BY combined."productId", lp.path
      )
      SELECT r."productId"::text AS "productId",
        COALESCE(dc.cnt, 0)::int AS "placementCount",
        COALESCE(cc.cnt, 0)::int AS "componentPlacementCount",
        COALESCE(
          (SELECT array_agg(rp.path ORDER BY rp.rn) FROM ranked_paths rp WHERE rp."productId" = r."productId" AND rp.rn <= 2),
          ARRAY[]::text[]
        ) AS "locationPaths"
      FROM requested r
      LEFT JOIN direct_counts dc ON dc."productId" = r."productId"
      LEFT JOIN component_counts cc ON cc."productId" = r."productId"
    `,
  );
  return new Map(
    rows.map((row) => [
      row.productId,
      {
        placementCount: row.placementCount,
        componentPlacementCount: row.componentPlacementCount,
        locationPaths: row.locationPaths,
      },
    ]),
  );
}

async function loadSearchDocumentProjections(
  db: Database | DrizzleTransaction,
  sources: readonly SearchDocumentSource[],
): Promise<Map<string, SearchDocumentProjection>> {
  if (sources.length === 0) return new Map();
  const database = asDatabase(db);
  const [
    { kernelScaffold },
    { loadEntityReadBinding },
    { resolveEntityDisplayImages },
    { loadRecordEmojiReferences },
    { publicFieldEnvelopeRows, selectedFieldEnvelopeSchema },
    { validateListReadRows },
  ] = await Promise.all([
    import("~/server/entity-kernel/scaffolds"),
    import("~/server/entity-kernel/read-binding"),
    import("~/server/entity-kernel/repo/entity-display-image"),
    import("~/server/entity-kernel/repo/entity-emoji"),
    import("~/server/generic/derived/repo/public-read"),
    import("~/server/generic/list/repo/list-read-schema"),
  ]);

  const refs = sources.map((source) => ({
    entityKind: source.entityKind,
    entityId: source.entityId,
  }));

  // 1. Product-family grouping links (non-product entities that declare productGrouping)
  const groupedSources = sources.filter((source) => {
    const rule = kernelScaffold(source.entityKind)?.search?.productGrouping;
    return rule !== undefined && source.entityKind !== "product";
  });
  const loadRelations = async () => {
    if (groupedSources.length === 0) return new Map<string, string | null>();
    const requested = searchRequestedRowsLocal(
      groupedSources.map((source) => ({
        entityKind: source.entityKind,
        entityId: source.entityId,
      })),
      { entityKind: "text", entityId: "uuid" },
      "refs",
    );
    const arms = [
      ...new Set(groupedSources.map((source) => source.entityKind)),
    ].flatMap((entity) => {
      const rule = kernelScaffold(entity)?.search?.productGrouping;
      return rule
        ? [
            sql`WHEN ${searchEntitySql(entity)} THEN ${rule.productId(sql`refs."entityId"`)}`,
          ]
        : [];
    });
    if (!arms.length) return new Map<string, string | null>();
    const rows = await executeSearchDocumentSql(
      db,
      groupRelationRowSchema,
      sql`
        WITH refs AS (SELECT * FROM ${requested.from})
        SELECT refs."entityKind", refs."entityId"::text AS "entityId",
          (CASE refs."entityKind" ${sql.join(arms, sql` `)} ELSE NULL END)::text AS "productId"
        FROM refs
      `,
    );
    return new Map(
      rows.map((row) => [
        entityRefKey(row.entityKind, row.entityId),
        row.productId,
      ]),
    );
  };

  // 2. Short facts (product primary placement, location path, inventory path)
  const loadFacts = async () => {
    const batches = new Map<SearchFactLoader, SearchHitRef[]>();
    for (const ref of refs) {
      const load = kernelScaffold(ref.entityKind)?.search?.facts;
      if (!load) continue;
      const batch = batches.get(load) ?? [];
      batch.push(ref);
      batches.set(load, batch);
    }
    const results = await mapConcurrently(
      Array.from(batches),
      2,
      ([load, batch]) => load(database, batch),
    );
    return new Map(results.flatMap((result) => [...result]));
  };

  // 3. Entity summary searchFacts via canonical list scaffold
  const loadFieldFacts = async () => {
    const byKind = new Map<string, SearchDocumentSource[]>();
    for (const source of sources) {
      const group = byKind.get(source.entityKind) ?? [];
      group.push(source);
      byKind.set(source.entityKind, group);
    }
    const batches = listEntities.flatMap((entity) => {
      const group = byKind.get(entity);
      return group && entitySummary[entity].searchFacts.length > 0
        ? [{ entity, sources: group }]
        : [];
    });
    const out = new Map<string, Record<string, unknown>>();
    await mapConcurrently(batches, 2, async ({ entity, sources: group }) => {
      const fields = entityFieldModels[entity].fields;
      const binding = await loadEntityReadBinding(entity);
      const allowed = new Set(
        Object.keys(binding.repository.scaffold.readSchema.schema.shape),
      );
      const keys = [
        ...new Set(
          entitySummary[entity].searchFacts.flatMap((key) => {
            const field = fields.find((item) => item.key === key);
            return field
              ? [
                  ...(field.readKey ? [field.readKey] : []),
                  ...(field.display.readPath
                    ? [field.display.readPath.split(/[.[]/u)[0]]
                    : []),
                ]
              : [];
          }),
        ),
      ].filter((key): key is string => key !== undefined && allowed.has(key));
      if (!keys.length) return;
      const shortcodes = group.map((source) => source.shortcode);
      const read = await binding.repository.scaffold.get(db, shortcodes, keys);
      if (read.data.length === 0) return;
      const selected = validateListReadRows(
        binding.repository.scaffold.readSchema,
        read.data,
        keys,
      );
      const selectedSchema = selectedFieldEnvelopeSchema(
        binding.schemas.list,
        keys,
      );
      const enveloped = await publicFieldEnvelopeRows({
        db: database,
        entity,
        schema: selectedSchema,
        rows: selected,
        contexts: read.fieldReads,
      });
      const rowsByShortcode = new Map(
        enveloped.map((row) => [String(row.id), row]),
      );
      for (const source of group) {
        const row = rowsByShortcode.get(source.shortcode);
        if (!row) continue;
        const parsed = searchDestinationSchema.shape.fieldFacts.parse(
          JSON.parse(JSON.stringify(row)),
        );
        if (parsed) {
          out.set(entityRefKey(source.entityKind, source.entityId), parsed);
        }
      }
    });
    return out;
  };

  // 4. Product placement counts and top location paths
  const productIds = sources
    .filter((source) => source.entityKind === "product")
    .map((source) => source.entityId);

  const [relations, emojis, images, facts, fieldFacts, placementSummaries] =
    await Promise.all([
      loadRelations(),
      loadRecordEmojiReferences(database, refs),
      resolveEntityDisplayImages(database, refs),
      loadFacts(),
      loadFieldFacts(),
      loadProductPlacementSummaries(db, productIds),
    ]);

  const result = new Map<string, SearchDocumentProjection>();
  for (const source of sources) {
    const key = entityRefKey(source.entityKind, source.entityId);
    const rule = kernelScaffold(source.entityKind)?.search?.productGrouping;
    const groupProductId =
      source.entityKind === "product"
        ? source.entityId
        : (relations.get(key) ?? null);
    const imageUrl = images.get(key)?.url ?? null;
    const coverImageKey = imageUrl
      ? (extractKeyFromUrl(imageUrl) ?? imageUrl)
      : null;
    result.set(key, {
      groupProductId,
      groupRole: rule?.role ?? null,
      emoji: emojis.get(key) ?? null,
      coverImageKey,
      facts: [...(facts.get(source.entityId) ?? [])].slice(0, 3),
      fieldFacts: fieldFacts.get(key) ?? {},
      placementSummary:
        source.entityKind === "product"
          ? (placementSummaries.get(source.entityId) ?? {
              placementCount: 0,
              componentPlacementCount: 0,
              locationPaths: [],
            })
          : null,
    });
  }
  return result;
}

export interface SearchDocumentRefreshResult {
  status: "upserted" | "unchanged" | "softDeleted" | "missing";
  entityKind: SearchableEntity;
  entityId: string;
}

/**
 * Direct image attachment evidence is indexed with its owner only. The branch
 * list is generated from the canonical gallery bindings, so borrowed display
 * images and unrelated relationship traversal never leak into search text.
 */
async function loadDirectImageSearchText(
  db: Database | DrizzleTransaction,
  refs: ReadonlyArray<{ entityKind: SearchableEntity; entityId: string }>,
): Promise<Map<string, string>> {
  if (!refs.length) return new Map();
  const refValues = sql.join(
    refs.map((ref) => sql`(${ref.entityKind}::text, ${ref.entityId}::uuid)`),
    sql`, `,
  );
  const searchable = entityMembership(searchableEntities);
  // Every direct attachment — gallery photo, cookbook cover, vendor logo — is
  // one EntityAttachment row; `refs` already limits it to searchable owners.
  const branches = [
    ...(searchable.has("image")
      ? [
          sql`SELECT ${imageEntity}::text AS "entityKind", i.id::text AS "entityId", i.id AS "imageId"
          FROM "Image" i JOIN refs ON refs."entityKind" = ${imageEntity} AND refs."entityId" = i.id
          WHERE ${notDeleted("i")}`,
        ]
      : []),
    sql`SELECT e."kind" AS "entityKind", attachment."entityId"::text AS "entityId", attachment."imageId" AS "imageId"
        FROM "EntityAttachment" attachment
        JOIN "Entity" e ON e."id" = attachment."entityId"
        JOIN refs ON refs."entityKind" = e."kind" AND refs."entityId" = attachment."entityId"
        WHERE ${notDeleted("attachment")}`,
  ];
  const result = await unwrapDb(db).execute<{
    entityKind: SearchableEntity;
    entityId: string;
    shortcode: string;
  }>(sql`
    WITH refs("entityKind", "entityId") AS (VALUES ${refValues}),
    attached AS (${sql.join(branches, sql` UNION ALL `)})
    SELECT attached."entityKind", attached."entityId", image.shortcode
    FROM attached
    JOIN "Image" image ON image.id = attached."imageId" AND ${notDeleted("image")}
  `);
  const selected = await loadSelectedDescriptions(db, [
    ...new Set(result.rows.map((row) => row.shortcode)),
  ]);
  const values = new Map<string, string>();
  for (const row of result.rows) {
    const text = selected.get(row.shortcode)?.trim();
    if (!text) continue;
    const key = entityRefKey(row.entityKind, row.entityId);
    values.set(key, [values.get(key), text].filter(Boolean).join("\n"));
  }
  return values;
}

const searchCoverageRowSchema = z.object({
  entityKind: searchableEntitySchema,
  documents: z.number().int().nonnegative(),
  embeddings: z.number().int().nonnegative(),
});

/** Live search documents and current vector coverage per searchable entity. */
export async function countSearchCoverage(db: Database) {
  const rows = await executeSearchDocumentSql(
    db,
    searchCoverageRowSchema,
    sql`
      SELECT
        sd."entityKind" AS "entityKind",
        count(DISTINCT sd."entityId")::int AS documents,
        count(DISTINCT sd."entityId") FILTER (
          WHERE sd."embeddedTextHash" IS NOT NULL
            AND (sd."embeddingTextHash" IS NULL OR sd."embeddedTextHash" = sd."embeddingTextHash")
        )::int AS embeddings
      FROM "SearchDocument" sd
      WHERE ${liveAliasSql("sd")}
      GROUP BY sd."entityKind"
    `,
  );
  return Object.fromEntries(
    rows.map((row) => [
      row.entityKind,
      { documents: row.documents, embeddings: row.embeddings },
    ]),
  );
}

/** `kinds` as one array parameter against an aliased SearchDocument's entity kind. */
export const searchDocumentKindsSql = (
  alias: string,
  kinds: readonly string[],
): SQL =>
  sql`${sql.identifier(alias)}."entityKind" = ANY(${columnArrayParam(kinds)})`;

/** Internal query boundary for the search service's indexed retrieval SQL. */
export async function executeSearchDocumentSql<Schema extends z.ZodType>(
  db: Database | DrizzleTransaction,
  rowSchema: Schema,
  query: SQL,
): Promise<Array<z.output<Schema>>> {
  const result = await unwrapDb(db).execute(query, "objects");
  return z.array(rowSchema).parse(result);
}

/**
 * The identity of a written row: every projected column plus the semantic body.
 *
 * The writer and the staleness check deliberately share this one function.
 * Spelling the comparison out field by field would leave a rule that quietly
 * stops covering whatever column is added to `SearchDocumentSource` next, and
 * comparing the semantic body alone covers a projected column only where that
 * column happens to also appear in the embedding text — `project.emoji` never
 * does, and a `typeHint` outliving its enum is exactly the drift that hides
 * there (#750 narrowed the location enum and nothing re-projected the 100
 * documents still carrying a retired value).
 */
async function searchDocumentSourceHash(
  source: SearchDocumentSource,
  body: string,
  imageText: string,
): Promise<string> {
  return sha256Hex(JSON.stringify({ ...source, body, imageText }));
}

const textList = (values: Array<string | null | undefined>): string[] =>
  values.flatMap((value) => {
    const trimmed = value?.trim();
    return trimmed ? [trimmed] : [];
  });

/**
 * The document metadata projection. Semantic text is deliberately loaded by
 * the existing canonical embedding-text builders below; this keeps the two
 * indexes searchable by exactly the same relationship-derived language.
 */
type SearchSourcePage = {
  cursor?: SearchDocumentCursor;
  pageSize?: number;
  /** A refresh pass's frozen cutoff: only sources created by then. */
  createdBefore?: string;
};

async function searchDocumentSourceSql(
  entityKinds: SearchableEntity[],
  entityIds?: readonly string[],
  page?: SearchSourcePage,
) {
  const selectedKinds = [...new Set(entityKinds)];
  if (selectedKinds.length === 0) return null;

  const types = sql.join(
    entityKinds.map((entityKind) => sql`${entityKind}`),
    sql`, `,
  );
  // An absent set means no gate; an empty set matches nothing. The
  // per-entity ANY probe keeps the single-row index lookup shape.
  const requested =
    entityIds === undefined
      ? undefined
      : requestedRecords(
          selectedKinds.flatMap((entity) =>
            entityIds.map((id) => ({ entity, id })),
          ),
        );
  const createdBefore = page?.createdBefore;
  /** The same cutoff gates the paged rows and the pass's frozen COUNT. */
  const bounded = (column: SQL) =>
    createdBefore ? sql`${column} <= ${createdBefore}::timestamp` : sql`TRUE`;

  const context = { types, requested, bounded, entityIds, page };
  // Lazy: domain repositories import this module, and the scaffold registry
  // imports every repository.
  const { kernelScaffold } = await import("~/server/entity-kernel/scaffolds");
  const ports = new Map(
    selectedKinds.map((kind) => {
      const port = kernelScaffold(kind)?.search;
      if (!port) throw new Error(`${kind} has no search read port`);
      return [kind, port] as const;
    }),
  );

  // An empty typed arm owns the shared columns independently of the first
  // requested kind. Only requested source builders are constructed/planned.
  const header = sql`SELECT NULL::text AS "entityKind", NULL::text AS "entityId",
    NULL::text AS shortcode, NULL::text AS title, NULL::text AS subtitle,
    NULL::text AS "typeHint", ARRAY[]::text[] AS aliases,
    ARRAY[]::text[] AS keywords WHERE false`;
  const union = sql.join(
    [header, ...Array.from(ports.values(), (port) => port.document(context))],
    sql` UNION ALL `,
  );

  const cursor = page?.cursor
    ? sql`WHERE (source."entityKind", source."entityId"::uuid) > (${page.cursor.entityKind}, ${page.cursor.entityId}::uuid)`
    : sql``;
  const limit = page?.pageSize ? sql`LIMIT ${page.pageSize}` : sql``;
  const sourcePrefix = sql.join(
    [...ports.values()].flatMap((port) =>
      port.prefix ? [port.prefix(context)] : [],
    ),
    sql` `,
  );
  return { sourcePrefix, union, cursor, limit, ports };
}

/** One COUNT over the sources a repair pass pages, under the same cutoff. */
export async function countSearchDocumentSources(
  db: Database | DrizzleTransaction,
  entityKinds: SearchableEntity[],
  createdBefore: string,
): Promise<number> {
  const query = await searchDocumentSourceSql(entityKinds, undefined, {
    createdBefore,
  });
  if (!query) return 0;
  const result = await unwrapDb(db).execute<{ count: number }>(sql`
    ${query.sourcePrefix}
    SELECT count(*)::int AS count FROM (${query.union}) source
  `);
  return result.rows[0]?.count ?? 0;
}

async function getSearchDocumentSources(
  db: Database | DrizzleTransaction,
  entityKinds: SearchableEntity[],
  entityIds?: readonly string[],
  page?: SearchSourcePage,
): Promise<SearchDocumentSource[]> {
  const query = await searchDocumentSourceSql(entityKinds, entityIds, page);
  if (!query) return [];
  const { sourcePrefix, union, cursor, limit } = query;
  const result = await unwrapDb(db).execute<{
    entityKind: SearchableEntity;
    entityId: string;
    shortcode: string;
    title: string;
    subtitle: string | null;
    typeHint: string | null;
    aliases: string[] | null;
    keywords: string[] | null;
  }>(sql`
    ${sourcePrefix}
    SELECT * FROM (${union}) source
    ${cursor}
    ORDER BY source."entityKind", source."entityId"::uuid
    ${limit}
  `);
  return result.rows.map((row) => {
    const keywords = textList(row.keywords ?? []);
    return {
      ...row,
      aliases: textList(row.aliases ?? []),
      keywords:
        query.ports.get(row.entityKind)?.normalizeKeywords?.(keywords) ??
        keywords,
    };
  });
}

/** Live membership from the same canonical sources that publish documents. */
async function getSearchDocumentSourceRefs(
  db: Database | DrizzleTransaction,
  entityKinds: SearchableEntity[],
  entityIds: readonly string[],
): Promise<SearchableEntityRef[]> {
  const query = await searchDocumentSourceSql(entityKinds, entityIds);
  if (!query) return [];
  const result = await unwrapDb(db).execute<SearchableEntityRef>(sql`
    ${query.sourcePrefix}
    SELECT source."entityKind", source."entityId" FROM (${query.union}) source
  `);
  return result.rows;
}

async function getSearchDocumentPage(
  db: Database | DrizzleTransaction,
  options: SearchSourcePage = {},
): Promise<{
  refs: Array<{ entityKind: SearchableEntity; entityId: string }>;
  nextCursor: SearchDocumentCursor | null;
}> {
  const pageSize = Math.min(Math.max(options.pageSize ?? 250, 1), 250);
  const cursor = options.cursor
    ? sql`AND ("entityKind", "entityId") > (${options.cursor.entityKind}, ${options.cursor.entityId}::uuid)`
    : sql``;
  const result = await unwrapDb(db).execute<{
    entityKind: SearchableEntity;
    entityId: string;
  }>(sql`
    SELECT "entityKind", "entityId"::text AS "entityId"
    FROM "SearchDocument"
    WHERE ${notDeleted("SearchDocument")} ${cursor}
      ${options.createdBefore ? sql`AND "createdAt" <= ${options.createdBefore}::timestamp` : sql``}
    ORDER BY "entityKind", "entityId"
    LIMIT ${pageSize}
  `);
  const last = result.rows.at(-1);
  return {
    refs: result.rows,
    nextCursor: last && result.rows.length === pageSize ? last : null,
  };
}

export async function getSearchDocumentSourceRepairPage(
  db: Database | DrizzleTransaction,
  entityKinds: SearchableEntity[],
  options: SearchSourcePage = {},
): Promise<{
  refs: Array<{ entityKind: SearchableEntity; entityId: string }>;
  nextCursor: SearchDocumentCursor | null;
  scannedCount: number;
  missingCount: number;
  staleCount: number;
}> {
  const pageSize = Math.min(Math.max(options.pageSize ?? 250, 1), 250);
  const sources = await getSearchDocumentSources(db, entityKinds, undefined, {
    cursor: options.cursor,
    pageSize,
    createdBefore: options.createdBefore,
  });
  const idsByType = new Map<SearchableEntity, string[]>();
  for (const source of sources) {
    idsByType.set(source.entityKind, [
      ...(idsByType.get(source.entityKind) ?? []),
      source.entityId,
    ]);
  }
  const [texts, documents] = await Promise.all([
    getEmbeddingTextsForRefs(db, idsByType),
    unwrapDb(db).execute<{
      entityKind: SearchableEntity;
      entityId: string;
      sourceHash: string;
      hasFieldFacts: boolean;
    }>(
      sql`
      SELECT "entityKind", "entityId"::text AS "entityId", "sourceHash",
        "fieldFacts" IS NOT NULL AS "hasFieldFacts"
      FROM "SearchDocument"
      WHERE ${notDeleted("SearchDocument")}
        AND "entityId" = ANY(${uuidArrayParam(sources.map((source) => source.entityId))})
    `,
      "objects",
    ),
  ]);
  const imageTexts = await loadDirectImageSearchText(
    db,
    sources.map((source) => ({
      entityKind: source.entityKind,
      entityId: source.entityId,
    })),
  );
  const textByRef = new Map(
    texts.map((text) => [entityRefKey(text.entityKind, text.entityId), text]),
  );
  const documentByRef = new Map(
    documents.map((document) => [
      entityRefKey(document.entityKind, document.entityId),
      document,
    ]),
  );
  const refs: Array<{ entityKind: SearchableEntity; entityId: string }> = [];
  for (const source of sources) {
    const key = entityRefKey(source.entityKind, source.entityId);
    const text = textByRef.get(key);
    if (!text) continue;
    const document = documentByRef.get(key);
    if (
      !document ||
      !document.hasFieldFacts ||
      document.sourceHash !==
        (await searchDocumentSourceHash(
          source,
          text.embeddingText,
          imageTexts.get(key) ?? "",
        ))
    ) {
      refs.push({ entityKind: source.entityKind, entityId: source.entityId });
    }
  }
  const last = sources.at(-1);
  return {
    refs,
    nextCursor:
      last && sources.length === pageSize
        ? { entityKind: last.entityKind, entityId: last.entityId }
        : null,
    scannedCount: sources.length,
    missingCount: refs.filter(
      (ref) => !documentByRef.has(entityRefKey(ref.entityKind, ref.entityId)),
    ).length,
    staleCount: refs.filter((ref) =>
      documentByRef.has(entityRefKey(ref.entityKind, ref.entityId)),
    ).length,
  };
}

export async function getSearchDocumentOrphanPage(
  db: Database | DrizzleTransaction,
  options: SearchSourcePage = {},
): Promise<{
  refs: Array<{ entityKind: SearchableEntity; entityId: string }>;
  nextCursor: SearchDocumentCursor | null;
  scannedCount: number;
  orphanedCount: number;
}> {
  const page = await getSearchDocumentPage(db, options);
  if (page.refs.length === 0)
    return { ...page, scannedCount: 0, orphanedCount: 0 };
  const refs = await getOrphanedSearchDocumentRefs(db, page.refs);
  return {
    ...page,
    refs,
    scannedCount: page.refs.length,
    orphanedCount: refs.length,
  };
}

/**
 * Recheck selected document refs against the authoritative source projection.
 *
 * Repair persists a page's candidates before applying them in a later
 * Workflow step. Keeping this recheck in the repository means the caller can
 * perform it inside the same transaction as the artifact retirement, rather
 * than treating an earlier keyset scan as a delete authorization.
 */
export async function getOrphanedSearchDocumentRefs(
  db: Database | DrizzleTransaction,
  refs: ReadonlyArray<{ entityKind: SearchableEntity; entityId: string }>,
): Promise<Array<{ entityKind: SearchableEntity; entityId: string }>> {
  if (refs.length === 0) return [];
  const idsByType = new Map<SearchableEntity, string[]>();
  for (const ref of refs)
    idsByType.set(ref.entityKind, [
      ...(idsByType.get(ref.entityKind) ?? []),
      ref.entityId,
    ]);
  const [sources, texts] = await Promise.all([
    getSearchDocumentSources(
      db,
      [...idsByType.keys()],
      refs.map((ref) => ref.entityId),
    ),
    getEmbeddingTextsForRefs(db, idsByType),
  ]);
  const sourceRefs = new Set(
    sources.map((source) => entityRefKey(source.entityKind, source.entityId)),
  );
  const textRefs = new Set(
    texts.map((text) => entityRefKey(text.entityKind, text.entityId)),
  );
  return refs.filter((ref) => {
    const key = entityRefKey(ref.entityKind, ref.entityId);
    return !sourceRefs.has(key) || !textRefs.has(key);
  });
}

export async function refreshSearchDocument(
  db: Database | DrizzleTransaction,
  entityKind: SearchableEntity,
  entityId: string,
): Promise<SearchDocumentRefreshResult> {
  const [result] = await refreshSearchDocuments(db, [{ entityKind, entityId }]);
  return result ?? (await markSearchDocumentMissing(db, entityKind, entityId));
}

async function markSearchDocumentMissing(
  db: Database | DrizzleTransaction,
  entityKind: SearchableEntity,
  entityId: string,
): Promise<SearchDocumentRefreshResult> {
  await markSearchDocumentsMissing(db, [{ entityKind, entityId }]);
  return { status: "missing", entityKind, entityId };
}

async function markSearchDocumentsMissing(
  db: Database | DrizzleTransaction,
  refs: readonly SearchableEntityRef[],
): Promise<void> {
  if (!refs.length) return;
  const changed = await unwrapDb(db).execute(
    sql`
    UPDATE "SearchDocument" d SET "deletedAt" = now(), "updatedAt" = now()
    FROM jsonb_to_recordset(${JSON.stringify(refs)}::jsonb)
      AS wanted("entityKind" text, "entityId" uuid)
    WHERE d."entityKind" = wanted."entityKind" AND d."entityId" = wanted."entityId"
      AND ${notDeleted("d")}
    RETURNING d."entityId"`,
    "objects",
  );
  if (changed.length)
    await recordChange(db, {
      kind: "projection",
      categories: ["search", "relatedData", "problems"],
    });
}

function weightedSearchVector(value: SQL, weight: "A" | "B" | "C" | "D"): SQL {
  return sql`setweight(${dualSearchVector(value)}, ${weight}::"char")`;
}

// The partial-index inference predicate stays unqualified to match PostgreSQL index syntax.
async function upsertSearchDocumentBatch(
  db: Database | DrizzleTransaction,
  entries: ReadonlyArray<{
    source: SearchDocumentSource;
    body: string;
    imageText: string;
    projection?: SearchDocumentProjection;
  }>,
  missing: readonly SearchableEntityRef[] = [],
): Promise<SearchDocumentRefreshResult[]> {
  if (entries.length === 0 && missing.length === 0) return [];
  const embeddingModel = DEFAULT_EMBEDDING_MODEL;
  const { dimensions } = getEmbeddingModelConfig(embeddingModel);
  const rows = await Promise.all(
    entries.map(
      async ({ source, body, imageText, projection = EMPTY_PROJECTION }) => {
        const normalizedText = normalizeSearchText(source.title);
        const sourceHash = await searchDocumentSourceHash(
          source,
          body,
          imageText,
        );
        const embeddingTextHash = isEmbeddableEntity(source.entityKind)
          ? await documentEmbeddingHash({
              title: source.title,
              text: joinEmbeddingBody(body, imageText),
              model: embeddingModel,
              dimensions,
            })
          : null;
        return {
          ...source,
          body,
          imageText,
          normalizedText,
          groupProductId: projection.groupProductId,
          groupRole: projection.groupRole,
          emoji: projection.emoji,
          coverImageKey: projection.coverImageKey,
          facts: projection.facts,
          fieldFacts: projection.fieldFacts,
          placementSummary: projection.placementSummary,
          sourceHash,
          embeddingTextHash,
        };
      },
    ),
  );
  // Lock unchanged rows before skipping them so a concurrent edit or
  // retirement can still send the input through the conflict path.
  const changed = await unwrapDb(db).execute(
    sql`
    WITH retired AS MATERIALIZED (
      SELECT d."entityKind", d."entityId", d.title, d.subtitle, d."typeHint",
        d.aliases, d.keywords, d.body, d."imageText", d."normalizedText",
        d."groupProductId", d."groupRole", d.emoji, d."coverImageKey",
        d.facts, d."fieldFacts", d."placementSummary",
        d."sourceHash", d."embeddingTextHash", d."searchVector"
      FROM "SearchDocument" d
      JOIN jsonb_to_recordset(${JSON.stringify(missing)}::jsonb)
        AS wanted("entityKind" text, "entityId" uuid)
        ON d."entityKind" = wanted."entityKind" AND d."entityId" = wanted."entityId"
      WHERE ${isNull(sql`d."deletedAt"`)}
    ), written AS (
    INSERT INTO "SearchDocument" (
      "entityKind", "entityId", title, subtitle, "typeHint",
      aliases, keywords, body, "imageText", "normalizedText",
      "groupProductId", "groupRole", emoji, "coverImageKey",
      facts, "fieldFacts", "placementSummary",
      "searchVector", "sourceHash", "embeddingTextHash"
    )
    SELECT input."entityKind", input."entityId", input.title,
      input.subtitle, input."typeHint", input.aliases, input.keywords,
      input.body, input."imageText", input."normalizedText",
      input."groupProductId", input."groupRole", input.emoji, input."coverImageKey",
      coalesce(input.facts, ARRAY[]::text[]), input."fieldFacts", input."placementSummary",
      coalesce(input."searchVector",
        ${weightedSearchVector(sql`input.title`, "A")} ||
        ${weightedSearchVector(sql`concat_ws(' ', input.subtitle, array_to_string(input.aliases, ' '), array_to_string(input.keywords, ' '))`, "B")} ||
        ${weightedSearchVector(sql`input.body`, "C")} ||
        ${weightedSearchVector(sql`input."imageText"`, "D")}), input."sourceHash",
      input."embeddingTextHash"
    -- Stream the live-row check and each conflict in the same lock order.
    FROM (
      SELECT i.*, NULL::tsvector AS "searchVector", false AS missing
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS i("entityKind" text, "entityId" uuid,
        title text, subtitle text, "typeHint" text, aliases text[], keywords text[], body text, "imageText" text,
        "normalizedText" text, "groupProductId" uuid, "groupRole" text, emoji text, "coverImageKey" text,
        facts text[], "fieldFacts" jsonb, "placementSummary" jsonb,
        "sourceHash" text, "embeddingTextHash" text)
      UNION ALL
      SELECT retired.*, true FROM retired
      ORDER BY "entityKind", "entityId" OFFSET 0
    ) input
    WHERE input.missing OR NOT EXISTS (
      SELECT 1 FROM "SearchDocument" current_document
      WHERE current_document."entityKind" = input."entityKind"
        AND current_document."entityId" = input."entityId"
        AND ${notDeleted("current_document")}
        AND current_document."sourceHash" = input."sourceHash"
        AND current_document.body = input.body
        AND current_document."imageText" = input."imageText"
        AND current_document.title = input.title
        AND current_document."groupProductId" IS NOT DISTINCT FROM input."groupProductId"
        AND current_document."groupRole" IS NOT DISTINCT FROM input."groupRole"
        AND current_document.emoji IS NOT DISTINCT FROM input.emoji
        AND current_document."coverImageKey" IS NOT DISTINCT FROM input."coverImageKey"
        AND current_document.facts IS NOT DISTINCT FROM coalesce(input.facts, ARRAY[]::text[])
        AND current_document."fieldFacts" IS NOT DISTINCT FROM input."fieldFacts"
        AND current_document."placementSummary" IS NOT DISTINCT FROM input."placementSummary"
        AND current_document."embeddingTextHash" IS NOT DISTINCT FROM input."embeddingTextHash"
      FOR NO KEY UPDATE
    )
    ON CONFLICT ("entityKind", "entityId") WHERE "deletedAt" IS NULL DO UPDATE SET
      title = EXCLUDED.title,
      subtitle = EXCLUDED.subtitle, "typeHint" = EXCLUDED."typeHint",
      aliases = EXCLUDED.aliases, keywords = EXCLUDED.keywords,
      body = EXCLUDED.body, "imageText" = EXCLUDED."imageText",
      "normalizedText" = EXCLUDED."normalizedText",
      "groupProductId" = EXCLUDED."groupProductId",
      "groupRole" = EXCLUDED."groupRole",
      emoji = EXCLUDED.emoji,
      "coverImageKey" = EXCLUDED."coverImageKey",
      facts = EXCLUDED.facts,
      "fieldFacts" = EXCLUDED."fieldFacts",
      "placementSummary" = EXCLUDED."placementSummary",
      "searchVector" = EXCLUDED."searchVector",
      "sourceHash" = EXCLUDED."sourceHash",
      "embeddingTextHash" = EXCLUDED."embeddingTextHash",
      "updatedAt" = now(),
      "deletedAt" = NULL
    WHERE NOT EXISTS (SELECT 1 FROM retired WHERE retired."entityKind" = EXCLUDED."entityKind" AND retired."entityId" = EXCLUDED."entityId")
      AND ("SearchDocument"."sourceHash" IS DISTINCT FROM EXCLUDED."sourceHash"
      OR "SearchDocument".body IS DISTINCT FROM EXCLUDED.body
      OR "SearchDocument"."imageText" IS DISTINCT FROM EXCLUDED."imageText"
      OR "SearchDocument".title IS DISTINCT FROM EXCLUDED.title
      OR "SearchDocument"."groupProductId" IS DISTINCT FROM EXCLUDED."groupProductId"
      OR "SearchDocument"."groupRole" IS DISTINCT FROM EXCLUDED."groupRole"
      OR "SearchDocument".emoji IS DISTINCT FROM EXCLUDED.emoji
      OR "SearchDocument"."coverImageKey" IS DISTINCT FROM EXCLUDED."coverImageKey"
      OR "SearchDocument".facts IS DISTINCT FROM EXCLUDED.facts
      OR "SearchDocument"."fieldFacts" IS DISTINCT FROM EXCLUDED."fieldFacts"
      OR "SearchDocument"."placementSummary" IS DISTINCT FROM EXCLUDED."placementSummary"
      OR "SearchDocument"."embeddingTextHash" IS DISTINCT FROM EXCLUDED."embeddingTextHash")
    RETURNING "entityKind", "entityId"
    ) SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('entityKind', "entityKind", 'entityId', "entityId")) FROM written), '[]'::jsonb) AS changed,
      coalesce((SELECT jsonb_agg(jsonb_build_object('entityKind', "entityKind", 'entityId', "entityId"))
        FROM retired), '[]'::jsonb) AS missing
  `,
    "objects",
  );
  const publication = z
    .object({
      changed: z.array(
        z.object({ entityKind: searchableEntitySchema, entityId: z.string() }),
      ),
      missing: z.array(
        z.object({ entityKind: searchableEntitySchema, entityId: z.string() }),
      ),
    })
    .parse(changed[0]);
  // The sorted upsert also locks existing missing rows without changing their
  // text. Retire only those observed rows after every publication lock is held;
  // missing records that had no document never acquire placeholder documents.
  await markSearchDocumentsMissing(db, publication.missing);
  if (publication.changed.length)
    await recordChange(db, {
      kind: "projection",
      categories: ["search", "relatedData", "problems"],
    });
  const changedRefs = new Set(
    publication.changed.map((ref) =>
      entityRefKey(ref.entityKind, ref.entityId),
    ),
  );
  return entries.map(({ source }) => ({
    status: changedRefs.has(entityRefKey(source.entityKind, source.entityId))
      ? "upserted"
      : "unchanged",
    entityKind: source.entityKind,
    entityId: source.entityId,
  }));
}

export async function prepareSearchDocuments(
  db: Database | DrizzleTransaction,
  refs: readonly SearchableEntityRef[],
): Promise<{
  entries: Array<{
    source: SearchDocumentSource;
    body: string;
    imageText: string;
    projection: SearchDocumentProjection;
  }>;
  missing: SearchableEntityRef[];
}> {
  const prepared = await prepareSearchDocumentContent(
    db,
    refs,
    getSearchDocumentSources,
  );
  const projections = await loadSearchDocumentProjections(
    db,
    prepared.entries.map((entry) => entry.source),
  );
  return {
    entries: prepared.entries.map((entry) => ({
      ...entry,
      projection:
        projections.get(
          entityRefKey(entry.source.entityKind, entry.source.entityId),
        ) ?? EMPTY_PROJECTION,
    })),
    missing: prepared.missing,
  };
}

export async function prepareSearchDocumentBodies(
  db: Database | DrizzleTransaction,
  refs: readonly SearchableEntityRef[],
): Promise<
  Array<{ source: SearchableEntityRef; body: string; imageText: string }>
> {
  const prepared = await prepareSearchDocumentContent(
    db,
    refs,
    getSearchDocumentSourceRefs,
  );
  return prepared.entries;
}

async function prepareSearchDocumentContent<Source extends SearchableEntityRef>(
  db: Database | DrizzleTransaction,
  refs: readonly SearchableEntityRef[],
  getSources: (
    db: Database | DrizzleTransaction,
    entityKinds: SearchableEntity[],
    entityIds: readonly string[],
  ) => Promise<Source[]>,
) {
  const uniqueRefs = new Map<string, SearchableEntityRef>();
  const idsByType = new Map<SearchableEntity, string[]>();
  for (const ref of refs) {
    const key = entityRefKey(ref.entityKind, ref.entityId);
    if (uniqueRefs.has(key)) continue;
    uniqueRefs.set(key, ref);
    const ids = idsByType.get(ref.entityKind);
    if (ids) ids.push(ref.entityId);
    else idsByType.set(ref.entityKind, [ref.entityId]);
  }

  // Batch the wave. Each UNION arm gates the shared ID set to its entity kind.
  const wanted = [...uniqueRefs.values()];
  const [sources, texts, imageTexts] = await Promise.all([
    getSources(
      db,
      [...idsByType.keys()],
      wanted.map((ref) => ref.entityId),
    ),
    getEmbeddingTextsForRefs(db, idsByType),
    loadDirectImageSearchText(db, wanted),
  ]);

  const sourceByRef = new Map(
    sources.map((source) => [
      entityRefKey(source.entityKind, source.entityId),
      source,
    ]),
  );
  const textByRef = new Map(
    texts.map((text) => [entityRefKey(text.entityKind, text.entityId), text]),
  );

  const missing: SearchableEntityRef[] = [];
  const entries: Array<{ source: Source; body: string; imageText: string }> =
    [];
  for (const [key, ref] of uniqueRefs) {
    const source = sourceByRef.get(key);
    const text = textByRef.get(key);
    if (source && text) {
      entries.push({
        source,
        body: text.embeddingText,
        imageText: imageTexts.get(key) ?? "",
      });
      continue;
    }
    missing.push(ref);
  }

  return { entries, missing };
}

export async function publishPreparedSearchDocuments(
  db: Database | DrizzleTransaction,
  prepared: Awaited<ReturnType<typeof prepareSearchDocuments>>,
): Promise<SearchDocumentRefreshResult[]> {
  const entries = [...prepared.entries].sort((a, b) =>
    entityRefKey(a.source.entityKind, a.source.entityId).localeCompare(
      entityRefKey(b.source.entityKind, b.source.entityId),
    ),
  );
  if (!prepared.missing.length) return upsertSearchDocumentBatch(db, entries);
  const current = unwrapDb(db);
  return withTransactionOn(
    isTransaction(current) ? current : db,
    async (tx) => {
      const results: SearchDocumentRefreshResult[] = [
        ...(await upsertSearchDocumentBatch(tx, entries, prepared.missing)),
        ...prepared.missing.map((ref) => ({
          status: "missing" as const,
          ...ref,
        })),
      ];
      return results.sort((a, b) =>
        entityRefKey(a.entityKind, a.entityId).localeCompare(
          entityRefKey(b.entityKind, b.entityId),
        ),
      );
    },
  );
}

export async function refreshSearchDocuments(
  db: Database | DrizzleTransaction,
  refs: ReadonlyArray<{ entityKind: SearchableEntity; entityId: string }>,
): Promise<SearchDocumentRefreshResult[]> {
  if (refs.length === 0) return [];
  return withTransactionOn(db, async (tx) => {
    const prepared = await prepareSearchDocuments(tx, refs);
    return publishPreparedSearchDocuments(tx, prepared);
  });
}

export async function getSearchDocumentEmbeddingText(
  db: Database | DrizzleTransaction,
  entityKind: SearchableEntity,
  entityId: string,
): Promise<SearchableEntityText | null> {
  const result = await unwrapDb(db).execute<{
    entityKind: SearchableEntity;
    entityId: string;
    embeddingText: string;
  }>(sql`
    SELECT "entityKind", "entityId"::text AS "entityId",
      concat_ws(E'\\n', nullif(body, ''), nullif("imageText", '')) AS "embeddingText"
    FROM "SearchDocument"
    WHERE "entityKind" = ${entityKind}
      AND "entityId" = ${entityId}::uuid
      AND ${notDeleted("SearchDocument")}
    LIMIT 1
  `);
  return result.rows[0] ?? null;
}

/**
 * The embedding bodies for a whole wave of refs in one round trip.
 *
 * Shaped like `hydrateSearchHitRefs`: a VALUES-joined ref table rather than an
 * `IN` list, so the pair `(entityKind, entityId)` is matched as a pair and the
 * result comes back in the caller's own order. Refs with no live document are
 * simply absent — the batch embedding path treats that as nothing to embed,
 * exactly as the single-ref loader's `null` does.
 */
export async function getSearchDocumentEmbeddingTexts(
  db: Database | DrizzleTransaction,
  refs: ReadonlyArray<{ entityKind: SearchableEntity; entityId: string }>,
): Promise<SearchableEntityText[]> {
  if (refs.length === 0) return [];
  const values = sql.join(
    refs.map(
      (ref, index) =>
        sql`(${ref.entityKind}::text, ${ref.entityId}::uuid, ${index}::integer)`,
    ),
    sql`, `,
  );
  const result = await unwrapDb(db).execute<{
    entityKind: SearchableEntity;
    entityId: string;
    embeddingText: string;
  }>(sql`
    WITH refs("entityKind", "entityId", ordinal) AS (VALUES ${values})
    SELECT sd."entityKind", sd."entityId"::text AS "entityId",
      concat_ws(E'\\n', nullif(sd.body, ''), nullif(sd."imageText", '')) AS "embeddingText"
    FROM refs
    JOIN "SearchDocument" sd
      ON sd."entityKind" = refs."entityKind"
      AND sd."entityId" = refs."entityId"
      AND ${notDeleted("sd")}
    ORDER BY refs.ordinal
  `);
  return result.rows;
}

const SEARCH_DOCUMENT_WORKFLOW_PAGE_SIZE = 250;

// Bound as individual parameters, joined by a literal comma — never a JS
// array interpolated directly into `IN (...)`, which drizzle would render as
// a row constructor rather than a list (the `no-unsafe-sql-array-interpolation`
// Oxlint rule guards this).
const embeddableEntityKindsSql = sql.join(
  embeddableEntities.map((entityKind) => sql`${entityKind}`),
  sql`, `,
);

/**
 * Live, embeddable documents whose vector has not yet been upserted for the
 * current embedding prompt hash. Restricted to `embeddableEntities`.
 */
const unembeddedDocumentsSql = (updatedBefore?: string): SQL => sql`
  FROM "SearchDocument" sd
  WHERE ${notDeleted("sd")}
    AND sd."entityKind" IN (${embeddableEntityKindsSql})
    AND (sd."embeddedTextHash" IS NULL
      OR (sd."embeddingTextHash" IS NOT NULL
        AND sd."embeddedTextHash" <> sd."embeddingTextHash"))
    ${updatedBefore ? sql`AND sd."updatedAt" <= ${updatedBefore}::timestamp` : sql``}
`;

export async function countUnembeddedSearchDocuments(
  db: Database | DrizzleTransaction,
  updatedBefore?: string,
): Promise<number> {
  const result = await unwrapDb(db).execute<{ count: number }>(sql`
    SELECT count(*)::int AS count ${unembeddedDocumentsSql(updatedBefore)}
  `);
  return result.rows[0]?.count ?? 0;
}

/** One keyset page of unembedded refs. */
export async function selectUnembeddedSearchDocumentRefs(
  db: Database | DrizzleTransaction,
  options: {
    cursor?: SearchDocumentCursor;
    pageSize?: number;
    updatedBefore?: string;
  } = {},
): Promise<{
  refs: Array<{ entityKind: SearchableEntity; entityId: string }>;
  nextCursor: SearchDocumentCursor | null;
}> {
  const pageSize = Math.min(
    Math.max(options.pageSize ?? SEARCH_DOCUMENT_WORKFLOW_PAGE_SIZE, 1),
    SEARCH_DOCUMENT_WORKFLOW_PAGE_SIZE,
  );
  const cursor = options.cursor
    ? sql`AND (sd."entityKind", sd."entityId") > (${options.cursor.entityKind}, ${options.cursor.entityId}::uuid)`
    : sql``;
  const result = await unwrapDb(db).execute<{
    entityKind: SearchableEntity;
    entityId: string;
  }>(sql`
    SELECT sd."entityKind", sd."entityId"::text AS "entityId"
    ${unembeddedDocumentsSql(options.updatedBefore)}
    ${cursor}
    ORDER BY sd."entityKind", sd."entityId"
    LIMIT ${pageSize}
  `);
  const last = result.rows.at(-1);
  return {
    refs: result.rows,
    nextCursor:
      last && result.rows.length === pageSize
        ? { entityKind: last.entityKind, entityId: last.entityId }
        : null,
  };
}

export interface PendingEmbeddingRow {
  id: string;
  entityKind: SearchableEntity;
  entityId: string;
  title: string;
  body: string;
  imageText: string;
}

/**
 * Most recently updated live embeddable documents whose vector is missing or
 * stale. Ordering newest-first lets "Index now" and fresh edits settle on the
 * very first page of `embedding.sync`.
 */
export async function selectPendingEmbeddingBatch(
  db: Database | DrizzleTransaction,
  limit = 64,
): Promise<PendingEmbeddingRow[]> {
  const result = await unwrapDb(db).execute<PendingEmbeddingRow>(sql`
    SELECT sd.id::text AS id, sd."entityKind", sd."entityId"::text AS "entityId",
      sd.title, sd.body, sd."imageText"
    ${unembeddedDocumentsSql()}
    ORDER BY sd."updatedAt" DESC, sd.id ASC
    LIMIT ${limit}
  `);
  return result.rows;
}

/**
 * Optimistic compare-and-set after upserting vectors to Vectorize: only marks
 * rows whose title, body and imageText still match what was embedded, so a
 * concurrent edit stays stale and re-embeds on the next `embedding.sync` page.
 */
export async function markSearchDocumentsEmbedded(
  db: Database | DrizzleTransaction,
  entries: ReadonlyArray<{
    id: string;
    title: string;
    body: string;
    imageText: string;
    embeddingTextHash: string;
  }>,
): Promise<number> {
  if (!entries.length) return 0;
  const rows = await unwrapDb(db).execute<{ id: string }>(sql`
    UPDATE "SearchDocument" sd
    SET "embeddingTextHash" = input."embeddingTextHash",
        "embeddedTextHash" = input."embeddingTextHash",
        "embeddedAt" = now()
    FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
      AS input(id uuid, title text, body text, "imageText" text, "embeddingTextHash" text)
    WHERE sd.id = input.id
      AND sd.title = input.title
      AND sd.body = input.body AND sd."imageText" = input."imageText"
      AND ${notDeleted("sd")}
    RETURNING sd.id::text AS id
  `);
  return rows.rows.length;
}

export interface RetiredVectorTombstone {
  id: string;
  entityKind: SearchableEntity;
  entityId: string;
  /** True when a newer live SearchDocument exists for the same (entityKind, entityId). */
  hasLiveTwin: boolean;
}

/**
 * Soft-deleted SearchDocument rows that still hold a Vectorize vector marker.
 * `hasLiveTwin` prevents deleting a vector owned by a re-indexed live twin.
 */
export async function selectRetiredVectorTombstones(
  db: Database | DrizzleTransaction,
  limit = 100,
): Promise<RetiredVectorTombstone[]> {
  const result = await unwrapDb(db).execute<RetiredVectorTombstone>(sql`
    SELECT d.id::text AS id, d."entityKind", d."entityId"::text AS "entityId",
      EXISTS (
        SELECT 1 FROM "SearchDocument" live
        WHERE live."entityKind" = d."entityKind"
          AND live."entityId" = d."entityId"
          AND ${notDeleted("live")}
      ) AS "hasLiveTwin"
    FROM "SearchDocument" d
    WHERE d."deletedAt" IS NOT NULL
      AND d."embeddedAt" IS NOT NULL
    ORDER BY d.id ASC
    LIMIT ${limit}
  `);
  return result.rows;
}

export async function clearRetiredVectorTombstones(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await unwrapDb(db).execute(sql`
    UPDATE "SearchDocument"
    SET "embeddedAt" = NULL, "embeddedTextHash" = NULL
    WHERE id = ANY(${uuidArrayParam(ids)})
      AND "deletedAt" IS NOT NULL
  `);
}

/** Test fixture helper: marks a live SearchDocument as embedded for deterministic vector search. */
export async function seedSearchDocumentEmbedding(
  db: Database | DrizzleTransaction,
  ref: SearchableEntityRef,
): Promise<string> {
  const model = DEFAULT_EMBEDDING_MODEL;
  const { dimensions } = getEmbeddingModelConfig(model);
  const rows = await unwrapDb(db).execute<{
    id: string;
    title: string;
    body: string;
    imageText: string;
  }>(sql`
    SELECT id::text AS id, title, body, "imageText"
    FROM "SearchDocument"
    WHERE "entityKind" = ${ref.entityKind}
      AND "entityId" = ${ref.entityId}::uuid
      AND ${notDeleted("SearchDocument")}
    LIMIT 1
  `);
  const doc = rows.rows[0];
  if (!doc)
    throw new Error(
      `Synthetic embedding needs a live SearchDocument for ${ref.entityKind}:${ref.entityId}`,
    );
  const hash = await documentEmbeddingHash({
    title: doc.title,
    text: joinEmbeddingBody(doc.body, doc.imageText),
    model,
    dimensions,
  });
  await markSearchDocumentsEmbedded(db, [
    {
      id: doc.id,
      title: doc.title,
      body: doc.body,
      imageText: doc.imageText,
      embeddingTextHash: hash,
    },
  ]);
  return `${ref.entityKind}:${ref.entityId}`;
}

export type SearchDocumentCursor = {
  entityKind: SearchableEntity;
  entityId: string;
};
