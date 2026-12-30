import { entityRefKey } from "@cubby/schemas/entity";
import {
  groupedSearchOutSchema,
  type SearchDestination,
  searchDestinationSchema,
  searchEntityScope,
  searchPlacementSummarySchema,
  type SearchQueryInput,
  type SearchResultGroup,
  searchScopeNarrowed,
} from "@cubby/schemas/search";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  executeSearchDocumentSql,
  pendingSearchDocumentsSql,
  resolveSearchCoverUrl,
  searchEntitySql,
  searchGroupProductsSql,
  searchResultRole,
  storedDisplaySql,
} from "~/server/generic/search/repo/search-document-read";
import {
  cleanSnippet,
  describeLexicalMatch,
  lexicalCandidatesSql,
  matchFieldSql,
  matchSnippetSql,
  parseLexicalQuery,
  searchTerms,
  searchTermsSql,
} from "~/server/generic/search/repo/search-lexical";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import {
  foldSearchResultGroups,
  productGroupMembershipSchema,
} from "./product-group-fold";
import {
  type InternalSearchCandidate,
  publicSearchHit,
  searchCandidateRowSchema,
  toSearchCandidate,
} from "./search-candidate";
import { SearchTimings } from "./search-diagnostics";

const MAX_GROUP_CANDIDATES = 200;

const candidateKey = (candidate: InternalSearchCandidate) =>
  entityRefKey(candidate.entityKind, candidate.entityId);

export const searchGroupProductRowSchema = searchDestinationSchema
  .omit({ imageUrl: true, fieldFacts: true })
  .extend({
    productId: z.uuid(),
    coverImageKey: z.string().nullable(),
    fieldFacts: z.record(z.string(), z.json()).nullable(),
    placementSummary: searchPlacementSummarySchema.nullable(),
    membership: productGroupMembershipSchema.nullable(),
  });
type SearchGroupProduct = z.output<typeof searchGroupProductRowSchema>;

const groupedLexicalBatchSchema = z.object({
  hits: z.array(
    searchCandidateRowSchema
      .omit({ matchKind: true, matchReason: true })
      .extend({ tier: z.number() }),
  ),
  products: z.array(searchGroupProductRowSchema),
  countsByKind: groupedSearchOutSchema.shape.countsByKind,
  cappedKinds: groupedSearchOutSchema.shape.cappedKinds,
  directCount: z.number().int().nonnegative(),
  fuzzyCount: z.number().int().nonnegative(),
  unindexedCount: z.number().int().nonnegative(),
});

/**
 * Single-query grouped lexical retrieval: collapses duplicate product anchors
 * inside SQL and reads the linked Products in the same round trip.
 */
async function findGroupedLexicalCandidates(
  db: Database,
  input: SearchQueryInput,
): Promise<
  Omit<z.output<typeof groupedLexicalBatchSchema>, "hits"> & {
    candidates: InternalSearchCandidate[];
  }
> {
  const query = parseLexicalQuery(input.query);
  const entityKinds = searchEntityScope(input);
  if (!query || entityKinds.length === 0)
    return {
      candidates: [],
      products: [],
      countsByKind: {},
      cappedKinds: [],
      directCount: 0,
      fuzzyCount: 0,
      unindexedCount: 0,
    };
  const groupingEnabled = !searchScopeNarrowed(input);
  const candidateLimit = groupingEnabled
    ? Math.min(Math.max(input.limit * 4, 32), MAX_GROUP_CANDIDATES)
    : input.limit;
  const anchorRole = "anchor";
  const activityRole = "activity";
  const financialTxEntitySql = searchEntitySql("financialTransaction");
  const sourceTxEntitySql = searchEntitySql("sourceTransactionRecord");
  const highVolumeKindCap = Math.max(
    3,
    Math.min(6, Math.floor(input.limit / 6)),
  );

  const batch = await withTrace(
    TraceNames.service("search", "groupedLexical"),
    async (span) => {
      const [result] = await executeSearchDocumentSql(
        db,
        groupedLexicalBatchSchema,
        sql`
    WITH ${lexicalCandidatesSql(query, entityKinds, input.limit)},
    facets AS (
      SELECT coalesce(jsonb_object_agg("entityKind", count), '{}'::jsonb) AS "countsByKind",
        coalesce(sum(count), 0)::integer AS "directCount"
      FROM (SELECT "entityKind", count(*) AS count FROM direct GROUP BY 1) kinds
    ),
    prioritized AS (
      SELECT scored.*,
        ${
          groupingEnabled
            ? sql`CASE "entityKind" WHEN ${sourceTxEntitySql} THEN 2 WHEN ${financialTxEntitySql} THEN 1 ELSE 0 END`
            : sql`0`
        } AS kind_priority
      FROM scored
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
      FROM prioritized s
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
        ${storedDisplaySql("sd")},
        sd.body, sd."imageText",
        ${matchFieldSql(query)} AS "matchField",
        r.tier, r.kind_priority, r.text_rank, r.sim_rank, r."updatedAt", e."shortcode"
      FROM ranked r
      JOIN "SearchDocument" sd ON sd.id = r.id
      JOIN "Entity" e ON e."id" = sd."entityId"
      JOIN q ON q.kind = sd."entityKind"
    ),
    hits AS (
      SELECT c."entityId", c.id, c."entityKind", c.title, c.subtitle, c."typeHint",
        c.emoji, c."coverImageKey", c.facts, c."fieldFacts",
        c."groupProductId", c.tier, c."matchField",
        jsonb_build_object('tier', c.tier, 'textRank', c.text_rank, 'trigramSimilarity', c.sim_rank) AS scores,
        ${searchTermsSql(input.query)} AS "matchTerms",
        ${matchSnippetSql(query)} AS "matchSnippet"
      FROM classified c
      ORDER BY c.tier, c.kind_priority, c.text_rank DESC, c.sim_rank DESC, c."updatedAt" DESC, c."shortcode" ASC
    ),
    products AS (${searchGroupProductsSql(
      sql`SELECT DISTINCT "groupProductId"::uuid AS id FROM classified`,
    )})
    SELECT
      facets."countsByKind", facets."directCount",
      (SELECT coalesce(jsonb_agg("entityKind"), '[]'::jsonb) FROM capped) AS "cappedKinds",
      (SELECT count(*)::integer FROM typos) AS "fuzzyCount",
      (SELECT coalesce(jsonb_agg(hits), '[]'::jsonb) FROM hits) AS hits,
      (SELECT coalesce(jsonb_agg(products), '[]'::jsonb) FROM products) AS products,
      CASE
        WHEN facets."directCount" = 0
          THEN ${pendingSearchDocumentsSql(entityKinds)}
        ELSE 0
      END AS "unindexedCount"
    FROM facets
  `,
      );
      if (!result) throw new Error("Missing grouped search aggregate");
      span.setAttributes({
        "search.query_length": query.normalized.length,
        "search.scope_count": entityKinds.length,
        "search.limit": input.limit,
        "search.candidate_count": result.hits.length,
      });
      return result;
    },
  );

  const { hits, ...rest } = batch;
  return {
    ...rest,
    candidates: hits.map(({ tier, ...row }) => ({
      ...toSearchCandidate({
        ...row,
        ...describeLexicalMatch(tier, row.matchField),
      }),
      matchSnippet: cleanSnippet(row.matchSnippet),
    })),
  };
}

/** Notes and photo captions rank below every name, whatever kind it names. */
const matchRank = (hit: InternalSearchCandidate) =>
  hit.matchKind === "text" &&
  (hit.matchField === "body" || hit.matchField === "imageCaption")
    ? 3
    : { exact: 0, prefix: 1, text: 2, fuzzy: 4, semantic: 5 }[hit.matchKind];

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

const isPlace = (candidate: InternalSearchCandidate) =>
  searchResultRole(candidate.entityKind) === "place";
const isProductCandidate = (candidate: InternalSearchCandidate) =>
  searchResultRole(candidate.entityKind) === "anchor";

function mergeProductCandidate(
  group: MutableProductGroup,
  candidate: InternalSearchCandidate,
) {
  if (matchRank(candidate) < matchRank(group.bestCandidate))
    group.bestCandidate = candidate;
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
  groupingEnabled: boolean,
): MutableGroup[] {
  const groups: MutableGroup[] = [];
  const productGroups = new Map<string, MutableProductGroup>();
  if (groupingEnabled) {
    for (const [ordinal, candidate] of candidates.entries()) {
      if (!isProductCandidate(candidate)) continue;
      const productId = candidate.groupProductId;
      if (!productId) continue;
      const existing = productGroups.get(productId);
      if (existing) {
        mergeProductCandidate(existing, candidate);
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
    const productId = candidate.groupProductId;
    const activity = searchResultRole(candidate.entityKind) === "activity";
    const productGroup = productId ? productGroups.get(productId) : undefined;
    if (productGroup && isProductCandidate(candidate)) continue;
    if (productGroup && activity) {
      mergeActivityCandidate(productGroup, candidate, ordinal);
      continue;
    }
    groups.push({
      kind: "entity",
      key: candidateKey(candidate),
      candidate,
      ordinal,
      linkedProductId: activity ? productId : null,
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
  groupingEnabled: boolean,
) {
  const groups = collectMutableGroups(candidates, groupingEnabled);
  sortMutableGroups(groups, candidates);
  return groups;
}

export function selectSearchGroups(
  candidates: InternalSearchCandidate[],
  input: SearchQueryInput,
) {
  const exactShortcode = candidates.find(
    (candidate) =>
      candidate.matchKind === "exact" && candidate.matchField === "shortcode",
  );
  return groupSearchCandidates(
    exactShortcode ? [exactShortcode] : candidates,
    !searchScopeNarrowed(input) && !exactShortcode,
  ).slice(0, input.limit);
}

const productDestination = ({
  productId: _productId,
  coverImageKey,
  fieldFacts,
  placementSummary: _placementSummary,
  membership: _membership,
  ...row
}: SearchGroupProduct): SearchDestination => ({
  ...row,
  imageUrl: resolveSearchCoverUrl(coverImageKey),
  ...(fieldFacts ? { fieldFacts } : {}),
});

/** Shape selected groups from their stored rows, then fold Product siblings. */
export function buildSearchGroups(
  selected: readonly MutableGroup[],
  products: readonly SearchGroupProduct[],
): SearchResultGroup[] {
  const productById = new Map(products.map((row) => [row.productId, row]));
  const groups = selected.map((group): SearchResultGroup => {
    if (group.kind === "entity") {
      const linked = productById.get(group.linkedProductId ?? "");
      return {
        kind: "entity",
        key: group.key,
        primary: publicSearchHit(group.candidate),
        linkedProduct: linked ? productDestination(linked) : null,
      };
    }
    const bestMatch = publicSearchHit(group.bestCandidate);
    const product = productById.get(group.productId);
    if (!product)
      return {
        kind: "entity",
        key: candidateKey(group.bestCandidate),
        primary: bestMatch,
        linkedProduct: null,
      };
    const placement = product.placementSummary;
    return {
      kind: "product",
      key: group.key,
      primary: productDestination(product),
      bestMatch,
      placementCount: placement?.placementCount ?? 0,
      componentPlacementCount: placement?.componentPlacementCount ?? 0,
      locationPaths: placement?.locationPaths ?? [],
      placements: [],
      componentPlacements: [],
      matchedActivity: group.activityCandidates.map(publicSearchHit),
    };
  });
  return foldSearchResultGroups(
    groups,
    new Map(
      products.flatMap(({ id, membership }) =>
        membership ? [[id, membership] as const] : [],
      ),
    ),
  );
}

export async function findGroupedSearchHits(
  db: Database,
  input: SearchQueryInput,
): Promise<z.output<typeof groupedSearchOutSchema>> {
  const timings = new SearchTimings();
  const { candidates, products, countsByKind, cappedKinds, ...counts } =
    await timings.measure("sql", () => findGroupedLexicalCandidates(db, input));
  const groups = await timings.measure("grouping", async () =>
    buildSearchGroups(selectSearchGroups(candidates, input), products),
  );
  return {
    groups,
    countsByKind,
    cappedKinds,
    diagnostics: timings.diagnostics({
      readPolicy: "strong",
      parsedTerms: searchTerms(input.query),
      directCount: counts.directCount,
      fuzzyCount: counts.fuzzyCount,
      usedFuzzy: counts.fuzzyCount > 0,
      candidateCount: candidates.length,
      returnedCount: groups.length,
      ...(counts.unindexedCount > 0
        ? { unindexedCount: counts.unindexedCount }
        : {}),
    }),
  };
}
