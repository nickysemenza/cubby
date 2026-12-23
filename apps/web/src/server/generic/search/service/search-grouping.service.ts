import { entityRefKey } from "@cubby/schemas/entity";
import { rawSearchInventoryPlacement } from "@cubby/schemas/inventory-raw-read";
import {
  groupedSearchOutSchema,
  type SearchComponentPlacement,
  type SearchDestination,
  type SearchHit,
  type SearchInventoryPlacement,
  type SearchPlacementSummary,
  type SearchProductFamilyOut,
  type SearchQueryInput,
  type SearchResultGroup,
  searchableEntitySchema,
  searchHitSchema,
  searchInventoryPlacementSchema,
  searchPlacementSummarySchema,
} from "@cubby/schemas/search";
import { searchEntityScope, searchScopeNarrowed } from "@cubby/schemas/search";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { normalizeSearchText } from "~/lib/search-normalization";
import type { Database } from "~/server/db";
import { loadEntityScaffold } from "~/server/entity-kernel/plugins";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  executeSearchDocumentSql,
  loadProductGroupMembershipsByShortcode,
  resolveSearchCoverUrl,
  searchDocumentKindsSql,
  searchEntitySql,
  searchMatchFieldSql,
  searchMatchKindSql,
  searchRequestedRows,
  unindexedSearchDocumentsSql,
} from "~/server/generic/search/repo/search-document";
import {
  buildPrefixTsQuery,
  buildLexicalTsQuerySql,
  cleanSnippet,
  dualSearchVector,
  fuzzyEntityKindSql,
  matchSnippetSql,
  photoCaptionOnlySql,
  snippetTextSql,
  exactCodeMatch,
  indexedSearchArrayMatch,
  searchTerms,
  typoMatch,
} from "~/server/generic/search/repo/search-lexical";
import {
  findRelatedSearchCandidates,
  raceWithSignal,
  hydrateSearchHitRefs,
  type InternalSearchCandidate,
  type InternalSearchHit,
} from "~/server/generic/search/service/search.service";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { liveAliasSql } from "~/server/lib/live-row";
import { textArrayMatchSql } from "~/server/lib/name-alias-match";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import {
  foldSearchResultGroups,
  type ProductGroupMembership,
  searchGroupProductShortcode,
} from "./product-group-fold";
import { SearchTimings } from "./search-diagnostics";

const MAX_GROUP_CANDIDATES = 200;
const grouping = (entity: InternalSearchCandidate["entityKind"]) =>
  kernelScaffold(entity)?.search?.productGrouping;
const isPlace = (candidate: InternalSearchCandidate) =>
  kernelScaffold(candidate.entityKind)?.search?.placeIntent === true;

const candidateRelationSchema = z.object({
  entityKind: searchableEntitySchema,
  entityId: z.uuid(),
  ordinal: z.number().int(),
  productId: z.uuid().nullable(),
});

const placementRowSchema = rawSearchInventoryPlacement.extend({
  productId: z.uuid(),
});

const componentEdgeSchema = z.object({
  parentProductId: z.uuid(),
  componentProductId: z.uuid(),
  componentQuantity: z.number().int().positive(),
});

const candidateKey = (candidate: { entityKind: string; entityId: string }) =>
  `${candidate.entityKind}:${candidate.entityId}`;

const destinationFromHit = (hit: SearchHit): SearchDestination => ({
  id: hit.id,
  entityKind: hit.entityKind,
  title: hit.title,
  subtitle: hit.subtitle,
  emoji: hit.emoji,
  typeHint: hit.typeHint,
  imageUrl: hit.imageUrl,
  facts: hit.facts,
  ...(hit.fieldFacts !== undefined ? { fieldFacts: hit.fieldFacts } : {}),
});

const destinationFromInternalHit = (
  hit: InternalSearchHit,
): SearchDestination => destinationFromHit(hit);

const publicHitFromCandidate = (
  candidate: InternalSearchCandidate,
): SearchHit => ({
  id: candidate.id,
  entityKind: candidate.entityKind,
  title: candidate.title,
  subtitle: candidate.subtitle,
  emoji: candidate.emoji ?? null,
  typeHint: candidate.typeHint,
  imageUrl: candidate.imageUrl ?? null,
  facts: [...candidate.facts],
  ...(candidate.fieldFacts !== undefined
    ? { fieldFacts: candidate.fieldFacts }
    : {}),
  scores: candidate.scores,
  matchKind: candidate.matchKind,
  matchField: candidate.matchField,
  matchReason: candidate.matchReason,
  matchTerms: candidate.matchTerms,
  ...(candidate.matchSnippet !== undefined
    ? { matchSnippet: candidate.matchSnippet }
    : {}),
});

interface PreloadedProductProjection {
  destination: SearchDestination;
  placementSummary: SearchPlacementSummary | null;
}

const groupedLexicalRowSchema = searchHitSchema
  .omit({ imageUrl: true, fieldFacts: true })
  .extend({
    entityId: z.uuid(),
    groupProductId: z.uuid().nullable(),
    groupRole: z.enum(["anchor", "activity"]).nullable(),
    coverImageKey: z.string().nullable(),
    fieldFacts: z.record(z.string(), z.json()).nullable(),
    placementSummary: searchPlacementSummarySchema.nullable(),
    tier: z.number(),
    textRank: z.number(),
    trigramSimilarity: z.number(),
    prodShortcode: z.string().nullable(),
    prodTitle: z.string().nullable(),
    prodSubtitle: z.string().nullable(),
    prodTypeHint: z.string().nullable(),
    prodEmoji: z.string().nullable(),
    prodCoverImageKey: z.string().nullable(),
    prodFacts: z.array(z.string()).nullable(),
    prodFieldFacts: z.record(z.string(), z.json()).nullable(),
    prodPlacementSummary: searchPlacementSummarySchema.nullable(),
  });

const groupedLexicalBatchSchema = z.object({
  hits: z.array(groupedLexicalRowSchema),
  countsByKind: groupedSearchOutSchema.shape.countsByKind,
  directCount: z.number().int().nonnegative(),
  fuzzyCount: z.number().int().nonnegative(),
  unindexedCount: z.number().int().nonnegative(),
});

const textArray = (values: string[]) =>
  values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )}]::text[]`;

/**
 * Single-query grouped lexical retrieval: collapses duplicate product anchors
 * inside SQL, gates GiST trigram fuzzy matching behind direct hit counts, and
 * joins linked Product projections in the same round trip.
 */
async function findGroupedLexicalCandidates(
  db: Database,
  input: SearchQueryInput,
  tsQuery: string,
): Promise<{
  countsByKind: Record<string, number>;
  directCount: number;
  fuzzyCount: number;
  unindexedCount: number;
  candidates: InternalSearchCandidate[];
  preloadedProducts: Map<string, PreloadedProductProjection>;
}> {
  const normalized = normalizeSearchText(input.query);
  if (!normalized || !tsQuery)
    return {
      candidates: [],
      preloadedProducts: new Map(),
      countsByKind: {},
      directCount: 0,
      fuzzyCount: 0,
      unindexedCount: 0,
    };
  const entityKinds = searchEntityScope(input);
  const groupingEnabled = !searchScopeNarrowed(input);
  const candidateLimit = groupingEnabled
    ? Math.min(Math.max(input.limit * 4, 32), MAX_GROUP_CANDIDATES)
    : input.limit;
  const matchTerms = textArray(searchTerms(input.query));
  const anchorRole = "anchor";
  const activityRole = "activity";
  const productEntitySql = searchEntitySql("product");
  const financialTxEntitySql = searchEntitySql("financialTransaction");
  const sourceTxEntitySql = searchEntitySql("sourceTransactionRecord");
  const highVolumeKindCap = Math.max(
    3,
    Math.min(6, Math.floor(input.limit / 6)),
  );
  const ftsLimit = Math.min(Math.max(candidateLimit * 20, 800), 2000);
  const fuzzyLimit = Math.min(Math.max(input.limit * 2, 24), 60);
  const titlePrefixMatch = /[%_\\]/u.test(normalized)
    ? sql`(lower(sd.title) = ${normalized} OR lower(sd.title) LIKE ${`${normalized}%`})`
    : sql`lower(sd.title) LIKE ${`${normalized}%`}`;

  const batch = await withTrace(
    TraceNames.service("search", "groupedLexical"),
    async (span) => {
      const [result] = await executeSearchDocumentSql(
        db,
        groupedLexicalBatchSchema,
        sql`
    WITH q AS (SELECT ${buildLexicalTsQuerySql(input.query)} AS query, to_tsquery('simple', ${tsQuery}) AS prefix),
    -- Single-pass index-driven UNION arms: project ranking columns directly from
    -- each SearchDocument index scan and join Entity only for the final top-N rows.
    prefix_hits AS MATERIALIZED (
      SELECT sd.id, sd."entityId", sd."entityKind", sd."groupProductId", sd."groupRole", sd."updatedAt",
        0::double precision AS tier,
        ts_rank_cd(sd."searchVector", q.query)::double precision AS text_rank
      FROM "SearchDocument" sd CROSS JOIN q
      WHERE ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND ${exactCodeMatch(normalized)}
      UNION ALL
      SELECT sd.id, sd."entityId", sd."entityKind", sd."groupProductId", sd."groupRole", sd."updatedAt",
        CASE WHEN lower(sd.title) = ${normalized} THEN 1::double precision ELSE 3::double precision END AS tier,
        ts_rank_cd(sd."searchVector", q.query)::double precision AS text_rank
      FROM "SearchDocument" sd CROSS JOIN q
      WHERE ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND ${titlePrefixMatch}
      UNION ALL
      SELECT sd.id, sd."entityId", sd."entityKind", sd."groupProductId", sd."groupRole", sd."updatedAt",
        CASE
          WHEN ${textArrayMatchSql({ values: sql`sd.aliases || sd.keywords`, query: normalized, match: "exact" })} THEN 2::double precision
          ELSE 3::double precision
        END AS tier,
        ts_rank_cd(sd."searchVector", q.query)::double precision AS text_rank
      FROM "SearchDocument" sd CROSS JOIN q
      WHERE ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND ${indexedSearchArrayMatch(sql`sd.aliases || sd.keywords`, sql`sd."namePrefixVector"`, normalized)}
    ),
    fts_hits AS MATERIALIZED (
      SELECT sd.id, sd."entityId", sd."entityKind", sd."groupProductId", sd."groupRole", sd."updatedAt",
        (4::double precision
          + CASE WHEN ${photoCaptionOnlySql} THEN 0.2 ELSE 0 END
          + CASE WHEN sd."searchVector" @@ q.prefix THEN 0 ELSE 0.1 END) AS tier,
        ts_rank_cd(sd."searchVector", q.query)::double precision AS text_rank
      FROM "SearchDocument" sd CROSS JOIN q
      WHERE ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND sd."searchVector" @@ q.query
      ORDER BY tier ASC, text_rank DESC, sd."updatedAt" DESC
      LIMIT ${ftsLimit}
    ),
    direct AS MATERIALIZED (
      SELECT DISTINCT ON (id)
        id, "entityId", "entityKind", "groupProductId", "groupRole", "updatedAt", tier, text_rank
      FROM (
        SELECT * FROM prefix_hits
        UNION ALL
        SELECT * FROM fts_hits
      ) all_direct
      ORDER BY id, tier ASC
    ),
    direct_counts AS (
      SELECT "entityKind", count(*) AS count FROM direct GROUP BY "entityKind"
    ),
    facets AS (
      SELECT coalesce(jsonb_object_agg("entityKind", count), '{}'::jsonb) AS "countsByKind",
        coalesce(sum(count), 0)::integer AS "directCount"
      FROM direct_counts
    ),
    fuzzy AS (
      SELECT sd.id, sd."entityId", sd."entityKind", sd."groupProductId", sd."groupRole", sd."updatedAt",
        5::double precision AS tier,
        0::double precision AS text_rank,
        similarity(sd."normalizedText", ${normalized})::real AS sim_rank,
        sd."normalizedText" <-> ${normalized} AS distance
      FROM "SearchDocument" sd
      WHERE (SELECT "directCount" FROM facets) < ${Math.min(input.limit, 12)}
        AND ${liveAliasSql("sd")}
        AND ${searchDocumentKindsSql("sd", entityKinds)}
        AND ${fuzzyEntityKindSql(sql`sd."entityKind"`)}
        AND ${typoMatch(normalized)}
    ),
    fuzzy_candidates AS (
      SELECT id, "entityId", "entityKind", "groupProductId", "groupRole", "updatedAt", tier, text_rank, sim_rank
      FROM fuzzy
      ORDER BY distance
      LIMIT ${fuzzyLimit}
    ),
    scored AS (
      SELECT DISTINCT ON (c.id)
        c.id, c."entityId", c."entityKind",
        c."groupProductId", c."groupRole",
        c.tier,
        CASE
          WHEN ${groupingEnabled ? sql`c."entityKind" = ${sourceTxEntitySql}` : sql`FALSE`} THEN 2
          WHEN ${groupingEnabled ? sql`c."entityKind" = ${financialTxEntitySql}` : sql`FALSE`} THEN 1
          ELSE 0
        END AS kind_priority,
        c.text_rank,
        c.sim_rank,
        c."updatedAt"
      FROM (
        SELECT id, "entityId", "entityKind", "groupProductId", "groupRole", "updatedAt", tier, text_rank, 0::real AS sim_rank
        FROM direct
        UNION ALL
        SELECT id, "entityId", "entityKind", "groupProductId", "groupRole", "updatedAt", tier, text_rank, sim_rank
        FROM fuzzy_candidates
      ) c
      ORDER BY c.id, c.tier ASC
    ),
    deduped AS (
      SELECT s.*,
        ${
          groupingEnabled
            ? sql`row_number() OVER (
                PARTITION BY
                  CASE
                    WHEN s."groupRole" = ${anchorRole} AND s."groupProductId" IS NOT NULL
                      THEN 'anchor:' || s."groupProductId"::text
                    WHEN s."groupRole" = ${activityRole} AND s."groupProductId" IS NOT NULL
                      THEN 'activity:' || s."groupProductId"::text
                    ELSE s.id::text
                  END
                ORDER BY s.tier, s.kind_priority, s.text_rank DESC, s.sim_rank DESC, s."updatedAt" DESC, s.id ASC
              )`
            : sql`1`
        } AS family_rn,
        ${
          groupingEnabled
            ? sql`row_number() OVER (
                PARTITION BY s."entityKind"
                ORDER BY s.tier, s.text_rank DESC, s.sim_rank DESC, s."updatedAt" DESC, s.id ASC
              )`
            : sql`1`
        } AS kind_rn
      FROM scored s
    ),
    ranked AS (
      SELECT *
      FROM deduped
      WHERE (
        ${
          groupingEnabled
            ? sql`("groupRole" = ${anchorRole} AND family_rn = 1)
                OR ("groupRole" = ${activityRole} AND family_rn <= 3)
                OR ("groupRole" IS NULL)`
            : sql`TRUE`
        }
      )
      AND (
        ${
          groupingEnabled
            ? sql`tier = 0
                OR "entityKind" NOT IN (${financialTxEntitySql}, ${sourceTxEntitySql})
                OR kind_rn <= ${highVolumeKindCap}`
            : sql`TRUE`
        }
      )
      ORDER BY tier, kind_priority, text_rank DESC, sim_rank DESC, "updatedAt" DESC, id ASC
      LIMIT ${candidateLimit}
    ),
    classified AS (
      SELECT sd."entityId"::text AS "entityId", e."shortcode" AS id, sd."entityKind",
        sd.title, sd.subtitle, sd."typeHint",
        sd.emoji, sd."coverImageKey", sd.facts, sd."fieldFacts",
        sd."groupProductId"::text AS "groupProductId", sd."groupRole", sd."placementSummary",
        sd.body, sd."imageText",
        prod_e."shortcode" AS "prodShortcode",
        prod_sd.title AS "prodTitle",
        prod_sd.subtitle AS "prodSubtitle",
        prod_sd."typeHint" AS "prodTypeHint",
        prod_sd.emoji AS "prodEmoji",
        prod_sd."coverImageKey" AS "prodCoverImageKey",
        prod_sd.facts AS "prodFacts",
        prod_sd."fieldFacts" AS "prodFieldFacts",
        prod_sd."placementSummary" AS "prodPlacementSummary",
        CASE
          WHEN r.tier <= 2 THEN ${searchMatchKindSql("exact")}
          WHEN r.tier = 3 THEN ${searchMatchKindSql("prefix")}
          WHEN r.tier < 5 THEN ${searchMatchKindSql("text")}
          ELSE ${searchMatchKindSql("fuzzy")}
        END AS "matchKind",
        CASE
          WHEN r.tier = 0 THEN ${searchMatchFieldSql("shortcode")}
          WHEN lower(sd.title) = ${normalized} OR lower(sd.title) LIKE ${`${normalized}%`} THEN ${searchMatchFieldSql("title")}
          WHEN ${textArrayMatchSql({ values: sql`sd.aliases`, query: normalized, match: "exact-or-prefix" })} THEN ${searchMatchFieldSql("alias")}
          WHEN ${textArrayMatchSql({ values: sql`sd.keywords`, query: normalized, match: "exact-or-prefix" })} THEN ${searchMatchFieldSql("keyword")}
          WHEN ${dualSearchVector(sql`sd.title`)} @@ q.query THEN ${searchMatchFieldSql("title")}
          WHEN ${dualSearchVector(sql`array_to_string(sd.aliases, ' ')`)} @@ q.query THEN ${searchMatchFieldSql("alias")}
          WHEN ${dualSearchVector(sql`array_to_string(sd.keywords, ' ')`)} @@ q.query THEN ${searchMatchFieldSql("keyword")}
          WHEN ${photoCaptionOnlySql} THEN ${searchMatchFieldSql("imageCaption")}
          WHEN sd."searchVector" @@ q.query THEN ${searchMatchFieldSql("body")}
          ELSE ${searchMatchFieldSql("title")}
        END AS "matchField",
        CASE
          WHEN r.tier = 0 THEN 'Exact shortcode match'
          WHEN r.tier = 1 THEN 'Exact title match'
          WHEN ${textArrayMatchSql({ values: sql`sd.aliases`, query: normalized, match: "exact" })} THEN 'Exact alias match'
          WHEN ${textArrayMatchSql({ values: sql`sd.keywords`, query: normalized, match: "exact" })} THEN 'Exact identifier match'
          WHEN lower(sd.title) LIKE ${`${normalized}%`} THEN 'Title prefix match'
          WHEN ${textArrayMatchSql({ values: sql`sd.aliases`, query: normalized, match: "prefix" })} THEN 'Alias prefix match'
          WHEN ${textArrayMatchSql({ values: sql`sd.keywords`, query: normalized, match: "prefix" })} THEN 'Identifier prefix match'
          WHEN ${dualSearchVector(sql`sd.title`)} @@ q.query THEN 'Title text match'
          WHEN ${dualSearchVector(sql`array_to_string(sd.aliases, ' ')`)} @@ q.query THEN 'Alias text match'
          WHEN ${dualSearchVector(sql`array_to_string(sd.keywords, ' ')`)} @@ q.query THEN 'Identifier text match'
          WHEN ${photoCaptionOnlySql} THEN 'Photo caption match'
          WHEN sd."searchVector" @@ q.query THEN 'Body text match'
          ELSE 'Title typo match'
        END AS "matchReason",
        r.tier, r.kind_priority, r.text_rank, r.sim_rank, r."updatedAt", e."shortcode"
      FROM ranked r
      JOIN "SearchDocument" sd ON sd.id = r.id
      JOIN "Entity" e ON e."id" = sd."entityId"
      LEFT JOIN "SearchDocument" prod_sd
        ON prod_sd."entityKind" = ${productEntitySql}
        AND prod_sd."entityId" = sd."groupProductId"
        AND ${liveAliasSql("prod_sd")}
      LEFT JOIN "Entity" prod_e ON prod_e.id = prod_sd."entityId"
      CROSS JOIN q
    ),
    hits AS (
      SELECT c."entityId", c.id, c."entityKind", c.title, c.subtitle, c."typeHint",
        c.emoji, c."coverImageKey", c.facts, c."fieldFacts",
        c."groupProductId", c."groupRole", c."placementSummary",
        c."prodShortcode", c."prodTitle", c."prodSubtitle", c."prodTypeHint",
        c."prodEmoji", c."prodCoverImageKey", c."prodFacts", c."prodFieldFacts",
        c."prodPlacementSummary", c.tier, c.text_rank AS "textRank", c.sim_rank AS "trigramSimilarity",
        c."matchKind", c."matchField", c."matchReason",
        ${matchTerms} AS "matchTerms",
        ${matchSnippetSql} AS "matchSnippet"
      FROM classified c
      CROSS JOIN q
      ${snippetTextSql}
      ORDER BY c.tier, c.kind_priority, c.text_rank DESC, c.sim_rank DESC, c."updatedAt" DESC, c."shortcode" ASC
    )
    SELECT
      facets."countsByKind", facets."directCount",
      (SELECT count(*)::integer FROM fuzzy) AS "fuzzyCount",
      (SELECT coalesce(jsonb_agg(hits), '[]'::jsonb) FROM hits) AS hits,
      CASE
        WHEN ${entityKinds.length === 1 ? sql`TRUE` : sql`facets."directCount" < 12`}
          THEN ${unindexedSearchDocumentsSql(entityKinds)}
        ELSE 0
      END AS "unindexedCount"
    FROM facets
  `,
      );
      if (!result) throw new Error("Missing grouped search aggregate");
      span.setAttributes({
        "search.query_length": normalized.length,
        "search.scope_count": entityKinds.length,
        "search.limit": input.limit,
        "search.candidate_count": result.hits.length,
      });
      return result;
    },
  );

  const preloadedProducts = new Map<string, PreloadedProductProjection>();
  const candidates: InternalSearchCandidate[] = [];
  const { hits, countsByKind, directCount, fuzzyCount, unindexedCount } = batch;
  for (const row of hits) {
    const projected = row.fieldFacts !== null;
    candidates.push({
      entityId: row.entityId,
      id: row.id,
      entityKind: row.entityKind,
      title: row.title,
      subtitle: row.subtitle,
      emoji: row.emoji,
      typeHint: row.typeHint,
      imageUrl: resolveSearchCoverUrl(row.coverImageKey),
      facts: row.facts,
      ...(projected ? { fieldFacts: row.fieldFacts ?? undefined } : {}),
      groupProductId: row.groupProductId,
      groupRole: row.groupRole,
      placementSummary: row.placementSummary,
      scores: {
        tier: row.tier,
        textRank: row.textRank,
        trigramSimilarity: row.trigramSimilarity,
      },
      matchKind: row.matchKind,
      matchField: row.matchField,
      matchReason: row.matchReason,
      matchTerms: row.matchTerms,
      matchSnippet: cleanSnippet(row.matchSnippet),
      projected,
    });
    if (
      row.groupProductId &&
      row.prodShortcode &&
      row.prodTitle &&
      !preloadedProducts.has(row.groupProductId)
    ) {
      const prodProjected = row.prodFieldFacts !== null;
      preloadedProducts.set(row.groupProductId, {
        destination: {
          id: row.prodShortcode,
          entityKind: "product",
          title: row.prodTitle,
          subtitle: row.prodSubtitle,
          emoji: row.prodEmoji,
          typeHint: row.prodTypeHint,
          imageUrl: resolveSearchCoverUrl(row.prodCoverImageKey),
          facts: row.prodFacts ?? [],
          ...(prodProjected
            ? { fieldFacts: row.prodFieldFacts ?? undefined }
            : {}),
        },
        placementSummary: row.prodPlacementSummary,
      });
    }
  }
  return {
    candidates,
    preloadedProducts,
    countsByKind,
    directCount,
    fuzzyCount,
    unindexedCount,
  };
}

async function loadCandidateRelations(
  db: Database,
  candidates: InternalSearchCandidate[],
) {
  if (candidates.length === 0) return [];
  const refs = searchRequestedRows(
    candidates.map((candidate, ordinal) => ({ ...candidate, ordinal })),
    { entityKind: "text", entityId: "uuid", ordinal: "int" },
    "refs",
  );
  const arms = [
    ...new Set(candidates.map((candidate) => candidate.entityKind)),
  ].flatMap((entity) => {
    const rule = grouping(entity);
    return rule
      ? [
          sql`WHEN ${searchEntitySql(entity)} THEN ${rule.productId(sql`refs."entityId"`)}`,
        ]
      : [];
  });
  const productId = arms.length
    ? sql`CASE refs."entityKind" ${sql.join(arms, sql` `)} ELSE NULL END`
    : sql`NULL`;
  return executeSearchDocumentSql(
    db,
    candidateRelationSchema,
    sql`
      WITH refs AS (SELECT * FROM ${refs.from})
      SELECT refs."entityKind", refs."entityId"::text AS "entityId", refs.ordinal,
        (${productId})::text AS "productId"
      FROM refs
      ORDER BY refs.ordinal
    `,
  );
}

async function loadProductPlacements(db: Database, productIds: string[]) {
  if (productIds.length === 0)
    return new Map<string, SearchInventoryPlacement[]>();
  const requested = searchRequestedRows(
    productIds.map((productId) => ({ productId })),
    { productId: "uuid" },
    "requested_rows",
  );
  const rows = await executeSearchDocumentSql(
    db,
    placementRowSchema,
    sql`
      WITH RECURSIVE requested AS (SELECT * FROM ${requested.from}),
      live_placements AS (
        SELECT ie.id, ie.shortcode, ie."productId", ie."locationId",
          jsonb_build_object('value', ie."amountValue", 'unit', ie."amountUnit") AS amount,
          ie.placement
        FROM "InventoryEntry" ie
        JOIN requested r ON r."productId" = ie."productId"
        JOIN "Product" p ON p.id = ie."productId" AND ${liveAliasSql("p")}
        WHERE ${liveAliasSql("ie")}
      ),
      location_path AS (
        SELECT lp.id AS "inventoryId", l.id, l."parentId", l.name, 0 AS depth
        FROM live_placements lp
        JOIN "Location" l ON l.id = lp."locationId" AND ${liveAliasSql("l")}
        UNION ALL
        SELECT child."inventoryId", parent.id, parent."parentId", parent.name, child.depth + 1
        FROM "Location" parent
        JOIN location_path child ON child."parentId" = parent.id
        WHERE ${liveAliasSql("parent")}
      )
      SELECT lp."productId"::text AS "productId", lp.shortcode AS id,
        l.shortcode AS "locationId",
        COALESCE((
          SELECT string_agg(path.name, ' › ' ORDER BY path.depth DESC)
          FROM location_path path
          WHERE path."inventoryId" = lp.id
        ), l.name) AS "locationPath",
        lp.amount, lp.placement
      FROM live_placements lp
      JOIN "Location" l ON l.id = lp."locationId" AND ${liveAliasSql("l")}
      ORDER BY "locationPath", lp.placement, lp.shortcode
    `,
  );
  // Search can be the isolate's first operation. Load canonical field facts
  // explicitly rather than depending on another route's scaffold registration.
  const inventoryScaffold = await loadEntityScaffold("inventory");
  const { fieldReads } = await inventoryScaffold.get(
    db,
    rows.map((row) => row.id),
    [],
    undefined,
    { includeFieldReads: true },
  );
  const canonical = await publicFieldEnvelopeRows({
    db,
    entity: "inventory",
    schema: searchInventoryPlacementSchema,
    rows,
    contexts: fieldReads,
  });
  const byProduct = new Map<string, SearchInventoryPlacement[]>();
  for (const [index, row] of rows.entries()) {
    const productId = row.productId;
    const placement = canonical[index];
    if (!placement)
      throw new Error("Search placement batch lost a selected row");
    const placements = byProduct.get(productId) ?? [];
    placements.push(placement);
    byProduct.set(productId, placements);
  }
  return byProduct;
}

async function loadComponentPlacements(
  db: Database,
  parentProductIds: string[],
) {
  if (parentProductIds.length === 0)
    return new Map<string, SearchComponentPlacement[]>();
  const requested = searchRequestedRows(
    parentProductIds.map((productId) => ({ productId })),
    { productId: "uuid" },
    "requested_rows",
  );
  const edges = await executeSearchDocumentSql(
    db,
    componentEdgeSchema,
    sql`
      WITH requested AS (SELECT * FROM ${requested.from})
      SELECT pc."fromEntityId"::text AS "parentProductId",
        pc."toEntityId"::text AS "componentProductId",
        pc.quantity AS "componentQuantity"
      FROM "EntityLink" pc
      JOIN requested r ON r."productId" = pc."fromEntityId"
      JOIN "Product" parent
        ON parent.id = pc."fromEntityId" AND ${liveAliasSql("parent")}
      JOIN "Product" component
        ON component.id = pc."toEntityId" AND ${liveAliasSql("component")}
      WHERE ${liveAliasSql("pc")} AND pc."kind" = 'productComponent'
      ORDER BY pc."fromEntityId", component.name, pc."toEntityId"
    `,
  );
  const componentProductIds = [
    ...new Set(edges.map((edge) => edge.componentProductId)),
  ];
  const [componentHits, placementsByProduct] = await Promise.all([
    hydrateSearchHitRefs(
      db,
      componentProductIds.map((entityId) => ({
        entityKind: "product" as const,
        entityId,
      })),
    ),
    loadProductPlacements(db, componentProductIds),
  ]);
  const componentById = new Map(
    componentHits.map((hit) => [hit.entityId, destinationFromInternalHit(hit)]),
  );
  const byParent = new Map<string, SearchComponentPlacement[]>();
  for (const edge of edges) {
    const component = componentById.get(edge.componentProductId);
    if (!component) continue;
    const rows = byParent.get(edge.parentProductId) ?? [];
    for (const placement of placementsByProduct.get(edge.componentProductId) ??
      []) {
      rows.push({
        component,
        componentQuantity: edge.componentQuantity,
        placement,
      });
    }
    if (rows.length > 0) byParent.set(edge.parentProductId, rows);
  }
  return byParent;
}

async function addCandidateImages(
  db: Database,
  candidates: InternalSearchCandidate[],
) {
  const images = await resolveEntityDisplayImages(db, candidates);
  return new Map(
    candidates.map((candidate) => {
      const { entityId, ...hit } = candidate;
      return [
        candidateKey(candidate),
        {
          ...hit,
          imageUrl:
            images.get(entityRefKey(candidate.entityKind, entityId))?.url ??
            null,
        } satisfies SearchHit,
      ];
    }),
  );
}

const matchRank = (hit: Pick<SearchHit, "matchKind">) =>
  ({ exact: 0, prefix: 1, text: 2, fuzzy: 3, semantic: 4 })[hit.matchKind];

interface MutableProductGroup {
  kind: "product";
  key: string;
  productId: string;
  bestCandidate: InternalSearchCandidate;
  ordinal: number;
  activityCandidates: InternalSearchCandidate[];
}

interface MutableEntityGroup {
  kind: "entity";
  key: string;
  candidate: InternalSearchCandidate;
  ordinal: number;
  linkedProductId: string | null;
}

type MutableGroup = MutableProductGroup | MutableEntityGroup;

const isProductCandidate = (candidate: InternalSearchCandidate) =>
  grouping(candidate.entityKind)?.role === "anchor";

function mergeProductCandidate(
  group: MutableProductGroup,
  candidate: InternalSearchCandidate,
  ordinal: number,
) {
  if (matchRank(candidate) < matchRank(group.bestCandidate))
    group.bestCandidate = candidate;
  group.ordinal = Math.min(group.ordinal, ordinal);
}

function mergeActivityCandidate(
  group: MutableProductGroup,
  candidate: InternalSearchCandidate,
  ordinal: number,
) {
  group.activityCandidates.push(candidate);
  if (
    matchRank(candidate) < matchRank(group.bestCandidate) ||
    (matchRank(candidate) === matchRank(group.bestCandidate) &&
      ordinal < group.ordinal)
  )
    group.bestCandidate = candidate;
  group.ordinal = Math.min(group.ordinal, ordinal);
}

function collectMutableGroups(
  candidates: InternalSearchCandidate[],
  relationByCandidate: Map<string, string | null>,
  groupingEnabled: boolean,
): MutableGroup[] {
  const groups: MutableGroup[] = [];
  const productGroups = new Map<string, MutableProductGroup>();
  if (groupingEnabled) {
    for (const [ordinal, candidate] of candidates.entries()) {
      if (!isProductCandidate(candidate)) continue;
      const productId = relationByCandidate.get(candidateKey(candidate));
      if (!productId) continue;
      const existing = productGroups.get(productId);
      if (existing) {
        mergeProductCandidate(existing, candidate, ordinal);
        continue;
      }
      const group: MutableProductGroup = {
        kind: "product",
        key: `product:${productId}`,
        productId,
        bestCandidate: candidate,
        ordinal,
        activityCandidates: [],
      };
      productGroups.set(productId, group);
      groups.push(group);
    }
  }

  for (const [ordinal, candidate] of candidates.entries()) {
    const productId = relationByCandidate.get(candidateKey(candidate)) ?? null;
    const productGroup = productId ? productGroups.get(productId) : undefined;
    if (groupingEnabled && productGroup && isProductCandidate(candidate))
      continue;
    if (
      groupingEnabled &&
      productGroup &&
      grouping(candidate.entityKind)?.role === "activity"
    ) {
      mergeActivityCandidate(productGroup, candidate, ordinal);
      continue;
    }
    groups.push({
      kind: "entity",
      key: candidateKey(candidate),
      candidate,
      ordinal,
      linkedProductId:
        grouping(candidate.entityKind)?.role === "activity" && productId
          ? productId
          : null,
    });
  }
  return groups;
}

const mutableGroupHit = (group: MutableGroup) =>
  group.kind === "product" ? group.bestCandidate : group.candidate;

function groupPriority(group: MutableGroup, placeIntent: boolean) {
  if (placeIntent && group.kind === "entity" && isPlace(group.candidate))
    return 0;
  if (group.kind === "product") return placeIntent ? 1 : 0;
  if (group.kind === "entity" && isPlace(group.candidate)) return 1;
  return 2;
}

function sortMutableGroups(
  groups: MutableGroup[],
  candidates: InternalSearchCandidate[],
) {
  const placeIntent = candidates.some(
    (candidate) =>
      isPlace(candidate) &&
      (candidate.matchKind === "exact" || candidate.matchKind === "prefix") &&
      (candidate.matchField === "title" || candidate.matchField === "alias"),
  );
  groups.sort((left, right) => {
    const byMatch =
      matchRank(mutableGroupHit(left)) - matchRank(mutableGroupHit(right));
    return (
      byMatch ||
      groupPriority(left, placeIntent) - groupPriority(right, placeIntent) ||
      left.ordinal - right.ordinal
    );
  });
}

export function groupSearchCandidates(
  candidates: InternalSearchCandidate[],
  relationByCandidate: Map<string, string | null>,
  groupingEnabled: boolean,
) {
  const groups = collectMutableGroups(
    candidates,
    relationByCandidate,
    groupingEnabled,
  );
  sortMutableGroups(groups, candidates);
  return groups;
}

async function selectSearchGroups(
  db: Database,
  candidates: InternalSearchCandidate[],
  input: SearchQueryInput,
) {
  const exactShortcode = candidates.find(
    (candidate) =>
      candidate.matchKind === "exact" && candidate.matchField === "shortcode",
  );
  const sourceCandidates = exactShortcode ? [exactShortcode] : candidates;
  const groupingEnabled = !searchScopeNarrowed(input) && !exactShortcode;
  const relationByCandidate = new Map<string, string | null>();
  const unprojectedForRelations: InternalSearchCandidate[] = [];
  for (const candidate of sourceCandidates) {
    const rule = grouping(candidate.entityKind);
    if (!rule || (!groupingEnabled && rule.role !== "activity")) continue;
    if (candidate.projected) {
      relationByCandidate.set(
        candidateKey(candidate),
        candidate.groupProductId ?? null,
      );
    } else {
      unprojectedForRelations.push(candidate);
    }
  }
  if (unprojectedForRelations.length > 0) {
    const relations = await loadCandidateRelations(db, unprojectedForRelations);
    for (const relation of relations) {
      relationByCandidate.set(candidateKey(relation), relation.productId);
    }
  }
  return groupSearchCandidates(
    sourceCandidates,
    relationByCandidate,
    groupingEnabled,
  ).slice(0, input.limit);
}

async function hydrateSearchGroups(
  db: Database,
  selectedGroups: MutableGroup[],
  preloadedProducts: ReadonlyMap<
    string,
    PreloadedProductProjection
  > = new Map(),
): Promise<SearchResultGroup[]> {
  if (!selectedGroups.length) return [];
  const selectedProductIds = selectedGroups.flatMap((group) =>
    group.kind === "product" ? [group.productId] : [],
  );
  const productRefs = [
    ...new Set([
      ...selectedProductIds,
      ...selectedGroups.flatMap((group) =>
        group.kind === "entity" && group.linkedProductId
          ? [group.linkedProductId]
          : [],
      ),
    ]),
  ];
  const allCandidates = selectedGroups.flatMap((group) =>
    group.kind === "entity"
      ? [group.candidate]
      : [group.bestCandidate, ...group.activityCandidates],
  );
  const missingProductRefs = productRefs.filter(
    (productId) => !preloadedProducts.has(productId),
  );
  const unprojectedCandidates = allCandidates.filter(
    (candidate) => !candidate.projected,
  );
  const [missingProductHits, fallbackHitByCandidate] = await Promise.all([
    missingProductRefs.length > 0
      ? hydrateSearchHitRefs(
          db,
          missingProductRefs.map((entityId) => ({
            entityKind: "product" as const,
            entityId,
          })),
        )
      : Promise.resolve([]),
    unprojectedCandidates.length > 0
      ? addCandidateImages(db, unprojectedCandidates)
      : Promise.resolve(new Map<string, SearchHit>()),
  ]);

  const productById = new Map<string, SearchDestination>();
  const summaryByProduct = new Map<string, SearchPlacementSummary | null>();
  for (const [productId, preloaded] of preloadedProducts) {
    productById.set(productId, preloaded.destination);
    summaryByProduct.set(productId, preloaded.placementSummary);
  }
  for (const hit of missingProductHits) {
    productById.set(hit.entityId, destinationFromInternalHit(hit));
  }
  const hitByCandidate = new Map<string, SearchHit>(fallbackHitByCandidate);
  for (const candidate of allCandidates) {
    if (candidate.projected) {
      hitByCandidate.set(
        candidateKey(candidate),
        publicHitFromCandidate(candidate),
      );
    }
  }

  const result: SearchResultGroup[] = [];
  for (const group of selectedGroups) {
    if (group.kind === "entity") {
      const primary = hitByCandidate.get(candidateKey(group.candidate));
      if (!primary) continue;
      result.push({
        kind: "entity",
        key: group.key,
        primary,
        linkedProduct: group.linkedProductId
          ? (productById.get(group.linkedProductId) ?? null)
          : null,
      });
      continue;
    }
    const primary = productById.get(group.productId);
    const bestMatch = hitByCandidate.get(candidateKey(group.bestCandidate));
    if (!primary || !bestMatch) {
      if (bestMatch)
        result.push({
          kind: "entity",
          key: candidateKey(group.bestCandidate),
          primary: bestMatch,
          linkedProduct: null,
        });
      continue;
    }
    const summary = summaryByProduct.get(group.productId);
    result.push({
      kind: "product",
      key: group.key,
      primary,
      bestMatch,
      placementCount: summary?.placementCount ?? 0,
      componentPlacementCount: summary?.componentPlacementCount ?? 0,
      locationPaths: summary?.locationPaths ?? [],
      placements: [],
      componentPlacements: [],
      matchedActivity: group.activityCandidates.flatMap((candidate) => {
        const hit = hitByCandidate.get(candidateKey(candidate));
        return hit ? [hit] : [];
      }),
    });
  }
  return result;
}

async function foldSearchProductGroups(
  db: Database,
  groups: readonly SearchResultGroup[],
): Promise<SearchResultGroup[]> {
  const shortcodes = [
    ...new Set(
      groups.flatMap((group) => {
        const code = searchGroupProductShortcode(group);
        return code ? [code] : [];
      }),
    ),
  ];
  if (shortcodes.length < 2) return [...groups];
  const rows = await loadProductGroupMembershipsByShortcode(db, shortcodes);
  if (rows.length < 2) return [...groups];
  const memberships = new Map<string, ProductGroupMembership>(
    rows.map((row) => [
      row.shortcode,
      { brandId: row.brandId, groupKey: row.groupKey, facts: row.facts },
    ]),
  );
  return foldSearchResultGroups(groups, memberships);
}

export async function findGroupedSearchHits(
  db: Database,
  input: SearchQueryInput,
): Promise<z.output<typeof groupedSearchOutSchema>> {
  const timings = new SearchTimings();
  const tsQuery = buildPrefixTsQuery(input.query);
  const {
    candidates,
    preloadedProducts,
    countsByKind,
    directCount,
    fuzzyCount,
    unindexedCount,
  } = await timings.measure("sql", () =>
    findGroupedLexicalCandidates(db, input, tsQuery),
  );
  const selected = await timings.measure("grouping", () =>
    selectSearchGroups(db, candidates, input),
  );
  const hydrated = await timings.measure("hydration", () =>
    hydrateSearchGroups(db, selected, preloadedProducts),
  );
  const groups = await timings.measure("productGroupFold", () =>
    foldSearchProductGroups(db, hydrated),
  );
  return {
    groups,
    countsByKind,
    diagnostics: timings.diagnostics({
      readPolicy: "cached",
      parsedTerms: searchTerms(input.query),
      tsQuery,
      directCount,
      fuzzyCount,
      usedFuzzy: fuzzyCount > 0,
      candidateCount: candidates.length,
      returnedCount: groups.length,
      ...(unindexedCount > 0 ? { unindexedCount } : {}),
    }),
  };
}

/** Lazy-load full placement and kit-content rows for one Product family. */
export async function loadSearchProductFamily(
  db: Database,
  productCode: string,
): Promise<SearchProductFamilyOut> {
  const productEntityId = await resolveLiveShortcode(
    db,
    productCode,
    "product",
  );
  if (!productEntityId) {
    return { placements: [], componentPlacements: [] };
  }
  const [placementsByProduct, componentPlacementsByProduct] = await Promise.all(
    [
      loadProductPlacements(db, [productEntityId]),
      loadComponentPlacements(db, [productEntityId]),
    ],
  );
  return {
    placements: placementsByProduct.get(productEntityId) ?? [],
    componentPlacements:
      componentPlacementsByProduct.get(productEntityId) ?? [],
  };
}

export async function findRelatedSearchGroups(
  db: Database,
  input: SearchQueryInput,
  signal?: AbortSignal,
) {
  const timings = new SearchTimings();
  const related = await findRelatedSearchCandidates(
    db,
    { ...input, limit: Math.min(Math.max(input.limit * 4, 32), 50) },
    undefined,
    50,
    timings,
    signal,
  );
  const { results, ...coverage } = related;
  if (related.status === "unavailable") return { ...coverage, groups: [] };
  signal?.throwIfAborted();
  const selected = await raceWithSignal(
    timings.measure("grouping", () => selectSearchGroups(db, results, input)),
    signal,
  );
  signal?.throwIfAborted();
  const hydrated = await raceWithSignal(
    timings.measure("hydrate", () => hydrateSearchGroups(db, selected)),
    signal,
  );
  signal?.throwIfAborted();
  const groups = await raceWithSignal(
    timings.measure("productGroupFold", () =>
      foldSearchProductGroups(db, hydrated),
    ),
    signal,
  );
  return {
    ...coverage,
    groups,
    diagnostics: timings.diagnostics({
      ...coverage.diagnostics,
      returnedCount: groups.length,
    }),
  };
}
