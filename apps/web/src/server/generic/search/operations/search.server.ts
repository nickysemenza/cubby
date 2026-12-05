import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entitySummary } from "@cubby/schemas/entity-summary";
import {
  searchDestinationSchema,
  type SearchResultGroup,
} from "@cubby/schemas/search";
import type { requestEmbeddingRefreshInputSchema } from "@cubby/schemas/search";
import type { z } from "zod";

import {
  searchContract,
  searchStreamsContract,
} from "~/contracts/search.contract";
import { listEntities } from "~/entity/model/list-contracts";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { loadEntityReadBinding } from "~/server/entity-kernel/read-binding";
import { findSimilarEntitiesWorkflow } from "~/server/generic/embedding/service/semantic-similarity";
import { searchDocumentPdfs } from "~/server/generic/search/service/document-search.service";
import { searchPhotos } from "~/server/generic/search/service/photo-search";
import {
  findGroupedSearchHits,
  findRelatedSearchGroups,
  loadSearchProductFamily,
} from "~/server/generic/search/service/search-grouping.service";
import { repairSearchIndex } from "~/server/generic/search/service/search-index-repair.service";
import {
  findRelatedSearchHits,
  findSearchHits,
} from "~/server/generic/search/service/search.service";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";

/**
 * Fallback hydration for unprojected SearchDocument rows (before backfill).
 * Projected rows carry `fieldFacts` on `SearchDocument` and skip this entirely.
 */
async function withMissingSearchFacts(
  context: EntityKernelContext,
  groups: SearchResultGroup[],
): Promise<SearchResultGroup[]> {
  const hitsByKind = new Map<string, SearchResultGroup["primary"][]>();
  for (const { primary } of groups) {
    if (primary.fieldFacts !== undefined) continue;
    const hits = hitsByKind.get(primary.entityKind) ?? [];
    hits.push(primary);
    hitsByKind.set(primary.entityKind, hits);
  }
  if (hitsByKind.size === 0) return groups;
  const batches = listEntities.flatMap((entity) => {
    const hits = hitsByKind.get(entity);
    return hits && entitySummary[entity].searchFacts.length
      ? [{ entity, hits }]
      : [];
  });
  await mapConcurrently(batches, 2, async ({ entity, hits }) => {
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
    const result = await (
      await listOperations(entity)
    ).listFields(
      context,
      {
        filters: { ids: hits.map((hit) => hit.id) },
        includeCount: false,
        pagination: { pageIndex: 0, pageSize: hits.length },
      },
      keys,
    );
    const rowsById = new Map(result.items.map((row) => [row.id, row]));
    for (const hit of hits) {
      const row = rowsById.get(hit.id);
      if (row)
        hit.fieldFacts = searchDestinationSchema.shape.fieldFacts.parse(
          JSON.parse(JSON.stringify(row)),
        );
    }
  });
  return groups;
}

type RefreshInput = z.output<typeof requestEmbeddingRefreshInputSchema>;
export async function requestEmbeddingRefreshWorkflow(
  db: Database,
  input: RefreshInput,
) {
  const entityId = await resolveOrThrow(db, input.entityKind, input.entityId);
  // Acknowledgment means the durable intent committed, even if the queue wake is lost.
  await publishBackgroundTasks(
    db,
    [
      {
        kind: "entity-embedding.refresh",
        requestedAt: new Date().toISOString(),
        entityKind: input.entityKind,
        entityId,
      },
    ],
    { source: "relatedness.indexNow" },
  );
  return { accepted: true as const };
}

/**
 * Pure lexical, product-family, similarity, and PDF search reads ride the
 * read-only cached handle (`HYPERDRIVE_CACHED`). Query-embedding operations
 * (`related`, `relatedGrouped`, `photos`, `debug`, `global`) declare
 * `readPolicy: "strong"` because `embedQuery` files durable `Ask`/`Answer` rows.
 */
export const searchHandlers = implementOperationDomain(searchContract, {
  find: (context, input) => findSearchHits(context.db, input),
  grouped: async (context, input) => {
    const result = await findGroupedSearchHits(context.db, input);
    const groups = await withMissingSearchFacts(context, result.groups);
    return { ...result, groups };
  },
  productFamily: async (context, input) =>
    loadSearchProductFamily(
      context.db,
      await resolveOrThrow(context.db, "product", input.productId),
    ),
  related: (context, input) => findRelatedSearchHits(context.db, input),
  relatedGrouped: async (context, input) => {
    const result = await findRelatedSearchGroups(context.db, input);
    return {
      ...result,
      groups: await withMissingSearchFacts(context, result.groups),
    };
  },
  debug: async (context, input) => {
    const [lexical, related] = await Promise.all([
      findSearchHits(context.db, input),
      findRelatedSearchHits(context.db, input),
    ]);
    return {
      query: input.query,
      lexical,
      semantic: related.results,
      results: lexical,
    };
  },
  requestEmbeddingRefresh: (context, input) =>
    requestEmbeddingRefreshWorkflow(context.db, input),
  global: async (context, input) => {
    const { includeRelated, ...query } = input;
    if (!includeRelated)
      return {
        results: await findSearchHits(context.db, query),
        related: [],
        relatedStatus: "not_requested" as const,
      };
    const [results, related] = await Promise.all([
      findSearchHits(context.db, query),
      findRelatedSearchHits(context.db, query),
    ]);
    const primaryKeys = new Set(
      results.map((result) => `${result.entityKind}:${result.id}`),
    );
    return {
      results,
      related: related.results.filter(
        (result) => !primaryKeys.has(`${result.entityKind}:${result.id}`),
      ),
      relatedStatus: related.status,
    };
  },
  similar: (context, input) => findSimilarEntitiesWorkflow(context.db, input),
  photos: (context, input) => searchPhotos(context.db, input),
  documents: (context, input) => searchDocumentPdfs(context.db, input),
});

export const searchStreamHandlers = implementSubscriptionDomain(
  searchStreamsContract,
  {
    repairIndex: async function* (context, _input, signal) {
      yield* repairSearchIndex(context.db, signal);
    },
  },
);
