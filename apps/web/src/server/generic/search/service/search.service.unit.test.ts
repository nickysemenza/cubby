import { relatedSearchOutSchema, searchHitSchema } from "@cubby/schemas/search";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import type { VectorStorePort } from "~/server/generic/embedding/service/semantic/vector-store";
import {
  buildPrefixTsQuery,
  searchTerms,
} from "~/server/generic/search/repo/search-lexical";

import {
  findRelatedSearchCandidates,
  findRelatedSearchHits,
} from "./search.service";
import type { RelatedSearchPort } from "./search.service";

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
    expect(buildPrefixTsQuery("Blue TARP")).toBe("blue:* & tarp:*");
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
