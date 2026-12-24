import { searchIndexRepairEventSchema } from "@cubby/schemas/maintenance";
import {
  globalSearchMcpInputSchema,
  globalSearchMcpOut,
  similarEntitiesMcpOut,
} from "@cubby/schemas/mcp";
import {
  documentSearchInputSchema,
  documentSearchOutSchema,
  mediaSearchInputSchema,
  similarEntitiesInputSchema,
  relatedSearchGroupsOutSchema,
  relatedSearchOutSchema,
  requestEmbeddingRefreshInputSchema,
  requestEmbeddingRefreshOutSchema,
  searchDebugOutSchema,
  searchHitsOut,
  searchProductFamilyInputSchema,
  searchProductFamilyOutSchema,
  searchQueryInputSchema,
  groupedSearchOutSchema,
} from "@cubby/schemas/search";
import { z } from "zod";

import {
  defineContract,
  mutation,
  query,
  subscription,
} from "~/contracts/define";

export const searchContract = defineContract(
  "search",
  {
    find: query({
      native: true,
      exposure: "view",
      input: searchQueryInputSchema.extend({
        offset: z.number().int().nonnegative().optional(),
      }),
      output: searchHitsOut,
    }),
    grouped: query({
      native: { method: "searchGrouped" },
      exposure: "view",
      input: searchQueryInputSchema,
      output: groupedSearchOutSchema,
    }),
    productFamily: query({
      exposure: "view",
      input: searchProductFamilyInputSchema,
      output: searchProductFamilyOutSchema,
    }),
    related: query({
      exposure: "view",
      readPolicy: "strong",
      note: "includeRelated: true runs the same free-text related search",
      input: searchQueryInputSchema,
      output: relatedSearchOutSchema,
    }),
    relatedGrouped: query({
      exposure: "view",
      readPolicy: "strong",
      note: "includeRelated: true runs the same free-text related search",
      input: searchQueryInputSchema,
      output: relatedSearchGroupsOutSchema,
    }),
    photos: query({
      native: { method: "searchPhotos" },
      exposure: "view",
      readPolicy: "strong",
      input: mediaSearchInputSchema,
      output: relatedSearchOutSchema,
    }),
    // Integrity/repair diagnostics.
    debug: query({
      readPolicy: "strong",
      description:
        "Inspect search-index coverage and query diagnostics for the supplied entity or search term. This is read-only; use request_embedding_refresh only after identifying stale embeddings.",
      input: searchQueryInputSchema,
      output: searchDebugOutSchema,
    }),
    requestEmbeddingRefresh: mutation({
      description:
        "Queue embedding refresh for the selected records or search partition. This schedules model-backed indexing work; inspect search_read.debug after it finishes.",
      input: requestEmbeddingRefreshInputSchema,
      output: requestEmbeddingRefreshOutSchema,
      invalidates: [],
    }),
    // Agent-facing (MCP `search`).
    /** Lexical hits plus, on request, semantic related hits kept separate. */
    global: query({
      readPolicy: "strong",
      description:
        "Fast name, alias, identifier, and shortcode search across Cubby entities. Pass entityKinds to restrict results, or entityKindsExclude to leave types out. Every hit carries its public shortcode in id, ready for entity_read.get. This lexical lookup never calls an embedding provider. Set includeRelated only when useful; semantic results come back separately and never replace direct matches. For entity-to-entity matching use search_read.similar.",
      input: globalSearchMcpInputSchema,
      output: globalSearchMcpOut,
    }),
    /** Nearest stored embeddings to one seed; ranks, never verifies. */
    similar: query({
      description:
        "Records whose stored embedding is closest to one seed across active same-entity pairs (product, recipe, ingredient, location, project, vendor). Pass the pair key plus the seed's id; results are nearest first with similarity score and the resolved source ref. Similarity ranks candidates but never verifies a match. Returns no results when the seed is uncomputed, stale, or embeddings are unavailable.",
      input: similarEntitiesInputSchema,
      output: similarEntitiesMcpOut,
    }),
    /** Hybrid semantic + lexical search across indexed PDF manuals and documents. */
    documents: query({
      native: { method: "searchDocuments" },
      description:
        "Search the text inside stored PDF manuals, receipts, and documents indexed in Cloudflare AI Search. Every match is verified against live Postgres records and carries its IMG- shortcode, filename, snippet, scoringDetails, and live owning entity when attached. Pass contextExpansion (1-3) when you need surrounding chunks.",
      input: documentSearchInputSchema,
      output: documentSearchOutSchema,
    }),
  },
  { exposure: "capability" },
);

/**
 * Audit + repair the search index as one cancellable stream: orphaned
 * documents retired, missing/stale projections rebuilt, embedding refreshes
 * published. The done event carries this run's counters.
 */
export const searchStreamsContract = defineContract("search", {
  repairIndex: subscription({
    input: z.undefined(),
    event: searchIndexRepairEventSchema,
  }),
});
