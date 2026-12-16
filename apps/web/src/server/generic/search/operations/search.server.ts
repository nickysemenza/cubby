import type { requestEmbeddingRefreshInputSchema } from "@cubby/schemas/search";
import type { z } from "zod";

import {
  searchContract,
  searchStreamsContract,
} from "~/domains/search/search.contract";
import type { Database } from "~/server/db";
import { findSimilarEntitiesWorkflow } from "~/server/generic/embedding/service/semantic-similarity";
import { searchDocumentPdfs } from "~/server/generic/search/service/document-search.service";
import { withOptionalSearchDeadline } from "~/server/generic/search/service/optional-search-deadline";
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
import { selectOperationContext } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";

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

const GLOBAL_RELATED_SEARCH_TIMEOUT_MS = 6_000;

/**
 * Pure lexical, product-family, similarity, and PDF search reads ride the
 * read-only cached handle (`HYPERDRIVE_CACHED`). Query-embedding operations
 * (`related`, `relatedGrouped`, `photos`, `debug`, `global`) declare
 * `readPolicy: "strong"` because `embedQuery` files durable `Ask`/`Answer` rows;
 * `global` routes its lexical arm through `selectOperationContext(..., "context")`
 * so browser reads outside the fresh-after-write window use `HYPERDRIVE_CACHED`
 * while MCP callers and fresh post-write reads stay strong, and bounds its
 * optional semantic arm so slow embeddings degrade gracefully.
 */
export const searchHandlers = implementOperationDomain(searchContract, {
  find: (context, input) => findSearchHits(context.db, input),
  grouped: (context, input) => findGroupedSearchHits(context.db, input),
  productFamily: async (context, input) =>
    loadSearchProductFamily(
      context.db,
      await resolveOrThrow(context.db, "product", input.productId),
    ),
  related: (context, input) => findRelatedSearchHits(context.db, input),
  relatedGrouped: (context, input) =>
    withOptionalSearchDeadline(
      context.signal,
      (signal) => findRelatedSearchGroups(context.db, input, signal),
      {
        status: "unavailable" as const,
        groups: [],
        detail: "Search timed out.",
      },
    ),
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
    const { db: lexicalDb } = await selectOperationContext(context, "context");
    if (!includeRelated)
      return {
        results: await findSearchHits(lexicalDb, query),
        related: [],
        relatedStatus: "not_requested" as const,
      };
    const relatedSignal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(GLOBAL_RELATED_SEARCH_TIMEOUT_MS),
    ]);
    const [results, related] = await Promise.all([
      findSearchHits(lexicalDb, query),
      findRelatedSearchHits(context.db, query, undefined, relatedSignal).catch(
        (error: unknown) => {
          if (context.signal.aborted) throw error;
          if (relatedSignal.aborted)
            return { status: "unavailable" as const, results: [] };
          throw error;
        },
      ),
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
  photos: (context, input) =>
    withOptionalSearchDeadline(
      context.signal,
      (signal) => searchPhotos(context.db, input, signal),
      {
        status: "unavailable" as const,
        results: [],
        detail: "Search timed out.",
      },
    ),
  documents: (context, input) =>
    withOptionalSearchDeadline(
      context.signal,
      (signal) => searchDocumentPdfs(context.db, input, undefined, signal),
      {
        status: "unavailable" as const,
        results: [],
        detail: "Search timed out.",
      },
    ),
});

export const searchStreamHandlers = implementSubscriptionDomain(
  searchStreamsContract,
  {
    repairIndex: async function* (context, _input, signal) {
      yield* repairSearchIndex(context.db, signal);
    },
  },
);
