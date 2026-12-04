import { entityRefKey } from "@cubby/schemas/entity";
import { rawSearchInventoryPlacement } from "@cubby/schemas/inventory-raw-read";
import {
  type SearchComponentPlacement,
  type SearchDestination,
  type SearchHit,
  type SearchInventoryPlacement,
  type SearchQueryInput,
  type SearchResultGroup,
  searchableEntitySchema,
  searchInventoryPlacementSchema,
} from "@cubby/schemas/search";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { inventoryScaffold } from "~/server/domains/inventory/repo/crud";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  executeSearchDocumentSql,
  searchEntitySql,
  searchRequestedRows,
} from "~/server/generic/search/repo/search-document";
import {
  findLexicalSearchCandidates,
  findRelatedSearchCandidates,
  hydrateSearchHitRefs,
  type InternalSearchCandidate,
  type InternalSearchHit,
} from "~/server/generic/search/service/search.service";
import { liveAliasSql } from "~/server/lib/live-row";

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
});

const destinationFromInternalHit = (
  hit: InternalSearchHit,
): SearchDestination => destinationFromHit(hit);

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
  const { fieldReads } = await inventoryScaffold.get(
    db,
    rows.map((row) => row.id),
    [],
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
  const groupingEnabled = !input.entityKinds?.length && !exactShortcode;
  const relations = await loadCandidateRelations(
    db,
    sourceCandidates.filter((candidate) => {
      const rule = grouping(candidate.entityKind);
      return rule && (groupingEnabled || rule.role === "activity");
    }),
  );
  const relationByCandidate = new Map(
    relations.map((relation) => [candidateKey(relation), relation.productId]),
  );
  return groupSearchCandidates(
    sourceCandidates,
    relationByCandidate,
    groupingEnabled,
  ).slice(0, input.limit);
}

async function hydrateSearchGroups(
  db: Database,
  selectedGroups: MutableGroup[],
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
  const [
    productHits,
    placementsByProduct,
    componentPlacementsByProduct,
    hitByCandidate,
  ] = await Promise.all([
    hydrateSearchHitRefs(
      db,
      productRefs.map((entityId) => ({ entityKind: "product", entityId })),
    ),
    loadProductPlacements(db, selectedProductIds),
    loadComponentPlacements(db, selectedProductIds),
    addCandidateImages(
      db,
      selectedGroups.flatMap((group) =>
        group.kind === "entity"
          ? [group.candidate]
          : [group.bestCandidate, ...group.activityCandidates],
      ),
    ),
  ]);
  const productById = new Map(
    productHits.map((hit) => [hit.entityId, destinationFromInternalHit(hit)]),
  );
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
    result.push({
      kind: "product",
      key: group.key,
      primary,
      bestMatch,
      placements: placementsByProduct.get(group.productId) ?? [],
      componentPlacements:
        componentPlacementsByProduct.get(group.productId) ?? [],
      matchedActivity: group.activityCandidates.flatMap((candidate) => {
        const hit = hitByCandidate.get(candidateKey(candidate));
        return hit ? [hit] : [];
      }),
    });
  }
  return result;
}

export async function findGroupedSearchHits(
  db: Database,
  input: SearchQueryInput,
): Promise<SearchResultGroup[]> {
  let rawLimit = input.entityKinds?.length
    ? input.limit
    : Math.min(Math.max(input.limit * 4, 32), MAX_GROUP_CANDIDATES);
  while (true) {
    const candidates = await findLexicalSearchCandidates(
      db,
      { ...input, limit: rawLimit },
      MAX_GROUP_CANDIDATES,
    );
    const groups = await selectSearchGroups(db, candidates, input);
    if (
      groups.length >= input.limit ||
      candidates.length < rawLimit ||
      rawLimit === MAX_GROUP_CANDIDATES
    )
      return hydrateSearchGroups(db, groups);
    rawLimit = Math.min(rawLimit * 2, MAX_GROUP_CANDIDATES);
  }
}

export async function findRelatedSearchGroups(
  db: Database,
  input: SearchQueryInput,
) {
  const related = await findRelatedSearchCandidates(
    db,
    { ...input, limit: Math.min(Math.max(input.limit * 4, 32), 50) },
    undefined,
    50,
  );
  const { results, ...coverage } = related;
  if (related.status === "unavailable") return { ...coverage, groups: [] };
  return {
    ...coverage,
    groups: await hydrateSearchGroups(
      db,
      await selectSearchGroups(db, results, input),
    ),
  };
}
