import { searchHitSchema } from "@cubby/schemas/search";
import { relatedSearchOutSchema } from "@cubby/schemas/search-related";
import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { env } from "~/env";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import { SEMANTIC_RELATED_MIN_SIMILARITY } from "~/server/generic/embedding/service/semantic/constants";
import type { VectorStorePort } from "~/server/generic/embedding/service/semantic/vector-store";
import { searchTerms } from "~/server/generic/search/repo/search-lexical";

import { searchDocumentPdfs } from "./document-search.service";
import {
  findRelatedSearchCandidates,
  findRelatedSearchHits,
} from "./related-search.service";
import type { RelatedSearchPort } from "./related-search.service";

const unavailableVectorStore: VectorStorePort = {
  configured: () => false,
  upsert: async () => {
    throw new Error("Unavailable vector store does not accept writes.");
  },
  deleteByIds: async () => {
    throw new Error("Unavailable vector store does not accept deletes.");
  },
  getByIds: async () => {
    throw new Error("Unavailable vector store cannot be read.");
  },
  query: async () => {
    throw new Error("Unavailable vector store cannot be queried.");
  },
  queryById: async () => {
    throw new Error("Unavailable vector store cannot be queried.");
  },
};

const unavailableRelatedSearch: RelatedSearchPort = {
  configured: () => false,
  embedWithMeta: async () => {
    throw new Error("Unavailable embeddings do not create query vectors.");
  },
  vectorStore: unavailableVectorStore,
};

describe("search query preparation", () => {
  it("defaults omitted facts to an empty list and rejects more than three", () => {
    expect(searchHitSchema.shape.facts.parse(undefined)).toEqual([]);
    expect(
      searchHitSchema.shape.facts.safeParse(["a", "b", "c", "d"]).success,
    ).toBe(false);
  });

  it("normalizes terms and creates an ANDed prefix tsquery", () => {
    expect(searchTerms("  Blue   TARP! ")).toEqual(["blue", "tarp"]);
  });
});

describe("related search availability", () => {
  it("preserves unavailable diagnostics on the wire", async () => {
    const result = await findRelatedSearchHits(
      createDatabase(() => {
        throw new Error("Database should not be accessed");
      }),
      { query: "related pantry item", limit: 12 },
      {
        ...unavailableRelatedSearch,
        configured: () => true,
        embedWithMeta: async () => {
          throw new Error("Synthetic upstream failure");
        },
      },
    );
    expect(relatedSearchOutSchema.parse(result)).toEqual({
      status: "unavailable",
      diagnostics: {
        totalMs: expect.any(Number),
        readPolicy: "strong",
        parsedTerms: ["related", "pantry", "item"],
        cacheStatus: "none",
        candidateCount: 0,
        returnedCount: 0,
        stages: [{ name: "embed", durationMs: expect.any(Number) }],
      },
      reason: "upstream_error",
      detail: "Synthetic upstream failure",
      results: [],
    });
  });
  it("returns unavailable without touching the database when embeddings are off", async () => {
    await expect(
      findRelatedSearchHits(
        undefined,
        { query: "related pantry item", limit: 12 },
        unavailableRelatedSearch,
      ),
    ).resolves.toMatchObject({
      status: "unavailable",
      results: [],
      diagnostics: { stages: [], returnedCount: 0, candidateCount: 0 },
    });
  });
});

it("stops before vector work when an in-flight embedding is cancelled", async () => {
  const embedding =
    Promise.withResolvers<
      Awaited<ReturnType<RelatedSearchPort["embedWithMeta"]>>
    >();
  const vectorQuery = vi.fn(unavailableVectorStore.query);
  const port: RelatedSearchPort = {
    ...unavailableRelatedSearch,
    configured: () => true,
    embedWithMeta: () => embedding.promise,
    vectorStore: { ...unavailableVectorStore, query: vectorQuery },
  };
  const controller = new AbortController();
  const db = createDatabase(() => {
    throw new Error("No database work expected");
  });
  const result = findRelatedSearchCandidates(
    db,
    { query: "sample query", limit: 5 },
    port,
    50,
    undefined,
    controller.signal,
  );
  controller.abort(new Error("superseded"));
  await expect(result).rejects.toThrow("superseded");
  embedding.resolve(null);
  await Promise.resolve();
  expect(vectorQuery).not.toHaveBeenCalled();
});

it("skips reranking and filters by cosine cutoff when rerank is false", async () => {
  const highId = "00000000-0000-4000-8000-000000000001";
  const midId = "00000000-0000-4000-8000-000000000002";
  const lowId = "00000000-0000-4000-8000-000000000003";
  const rerankSpy = vi.fn(async () => []);
  const execute = vi
    .fn()
    .mockResolvedValueOnce({
      rows: [
        {
          entityKind: "product",
          entityId: midId,
          title: "Mid item",
          subtitle: null,
          body: "",
          imageText: "",
        },
        {
          entityKind: "product",
          entityId: highId,
          title: "High item",
          subtitle: null,
          body: "",
          imageText: "",
        },
      ],
    })
    .mockResolvedValueOnce([
      {
        entityId: highId,
        id: testShortcode("product", "PRD-2222"),
        entityKind: "product",
        title: "High item",
        subtitle: null,
        emoji: null,
        typeHint: null,
        coverImageKey: null,
        facts: [],
        fieldFacts: null,
        groupProductId: null,
        matchKind: "semantic",
        matchField: "embedding",
        matchReason: "Related meaning match",
        matchTerms: [],
        matchSnippet: null,
      },
      {
        entityId: midId,
        id: testShortcode("product", "PRD-3333"),
        entityKind: "product",
        title: "Mid item",
        subtitle: null,
        emoji: null,
        typeHint: null,
        coverImageKey: null,
        facts: [],
        fieldFacts: null,
        groupProductId: null,
        matchKind: "semantic",
        matchField: "embedding",
        matchReason: "Related meaning match",
        matchTerms: [],
        matchSnippet: null,
      },
    ]);
  const client = fromPartial<DatabaseClient>({ execute });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  const port: RelatedSearchPort = {
    configured: () => true,
    embedWithMeta: async () => ({
      vector: [0.1, 0.2],
      cacheStatus: "memory",
    }),
    vectorStore: {
      ...unavailableVectorStore,
      configured: () => true,
      query: async () => [
        { id: `product:${midId}`, similarity: SEMANTIC_RELATED_MIN_SIMILARITY },
        { id: `product:${highId}`, similarity: 0.88 },
        {
          id: `product:${lowId}`,
          similarity: SEMANTIC_RELATED_MIN_SIMILARITY - 0.01,
        },
      ],
    },
    rerank: rerankSpy,
  };

  const out = await findRelatedSearchCandidates(
    db,
    { query: "synthetic item", limit: 6, rerank: false },
    port,
  );
  expect(rerankSpy).not.toHaveBeenCalled();
  expect(out.status).toBe("ready");
  expect(out.results.map((hit) => hit.entityId)).toEqual([highId, midId]);
  expect(out.results.map((hit) => hit.scores)).toEqual([
    { vectorSimilarity: 0.88, rerankScore: undefined },
    {
      vectorSimilarity: SEMANTIC_RELATED_MIN_SIMILARITY,
      rerankScore: undefined,
    },
  ]);
});

it("sends keyword-only retrieval without reranking to AI Search when mode is keyword", async () => {
  const searchSpy = vi.fn(async () => ({
    search_query: "synthetic manual",
    chunks: [],
  }));
  const db = createDatabase(() => {
    throw new Error("No database work expected when AI Search returns no hits");
  });

  const out = await searchDocumentPdfs(
    db,
    { query: "synthetic manual", limit: 5, mode: "keyword" },
    { search: searchSpy },
  );

  expect(out.status).toBe("ready");
  expect(searchSpy).toHaveBeenCalledWith({
    query: "synthetic manual",
    ai_search_options: {
      retrieval: {
        retrieval_type: "keyword",
        keyword_match_mode: "and",
        max_num_results: 15,
        filters: {
          folder: {
            $gte: `${env.R2_KEY_PREFIX}/documents/`,
            $lt: `${env.R2_KEY_PREFIX}/documents0`,
          },
        },
      },
      reranking: {
        enabled: false,
      },
      cache: {
        enabled: true,
        cache_threshold: "super_strict_match",
      },
    },
  });
});
