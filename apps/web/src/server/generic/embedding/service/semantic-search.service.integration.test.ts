import type { SearchableEntityRef } from "@cubby/schemas/search";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { countUnembeddedEntities } from "~/domains/maintenance/server/service/maintenance.service";
import { withAiInputs } from "~/server/ai/evaluation-inputs";
import { setCfEnv } from "~/server/cf-env";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { getEntityEmbeddingReadiness } from "~/server/generic/embedding/repo/entity-embedding";
import { photoVectorId } from "~/server/generic/embedding/repo/semantic/hash";
import {
  findVisualProductMatches,
  syncPhotoEmbeddings,
} from "~/server/generic/embedding/service/photo-embedding-sync";
import { findSimilarEntitiesWorkflow } from "~/server/generic/embedding/service/semantic-similarity";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import {
  embedQuery,
  embedQueryWithMeta,
} from "~/server/generic/embedding/service/semantic/embeddings";
import {
  createInMemoryVectorizeIndex,
  entityVectorId,
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import { requestEmbeddingRefreshWorkflow } from "~/server/generic/search/operations/search.server";
import {
  countUnembeddedSearchDocuments,
  getSearchDocumentEmbeddingText,
  refreshSearchDocument,
  seedSearchDocumentEmbedding,
} from "~/server/generic/search/repo/search-document";
import { searchDocumentPdfs } from "~/server/generic/search/service/document-search.service";
import {
  hydrateSearchHitRefs,
  readSearchHitRefs,
} from "~/server/generic/search/service/search.service";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductFixture as createProduct,
  makeExpenseInput,
  makeProductInput,
  seedSearchDocumentsFixtureRaw,
  renameFixtureRaw,
} from "~/server/testing/repo.fixtures";
import type { EmbeddingRefreshPort } from "~/server/workflows/background-tasks/embedding";

import {
  advanceEmbeddingFixture,
  markEmbeddingFixture,
  embedFixtures,
} from "../repo/embedding-drain.fixtures";

const fakeVectorStore = (): VectorStorePort & {
  readonly vectors: Map<string, number[]>;
} => {
  const vectors = new Map<string, number[]>();
  return {
    vectors,
    configured: () => true,
    async upsert(items) {
      for (const item of items) vectors.set(item.id, item.values);
    },
    async deleteByIds(refs) {
      for (const ref of refs) vectors.delete(ref);
    },
    async query() {
      return [];
    },
    async queryById(id) {
      return vectors.has(id)
        ? [...vectors.keys()].map((key) => ({ id: key, similarity: 1 }))
        : [];
    },
    async getByIds(ids) {
      return ids.flatMap((id) => {
        const values = vectors.get(id);
        return values ? [{ id, values }] : [];
      });
    },
  };
};

const fakeEmbeddingPort = (
  calls: string[][],
  vectorStore: VectorStorePort = fakeVectorStore(),
): EmbeddingRefreshPort => ({
  configured: () => true,
  config: getSemanticEmbeddingConfig,
  vectorStore,
  embed: async (texts) => {
    calls.push(texts);
    const { dimensions } = getSemanticEmbeddingConfig();
    return texts.map((_, index) =>
      Array.from({ length: dimensions }, (__, i) => (i === index ? 1 : 0)),
    );
  },
});

describe("semantic search background tasks", () => {
  const ctx = withTestDb();

  afterEach(() => {
    setCfEnv(undefined);
    vi.unstubAllGlobals();
  });

  it("keeps roster text and live-reference ordering in one query", async () => {
    const first = await createProduct(
      ctx.db,
      makeProductInput({ name: "Synthetic roster kettle" }),
      ctx.actor,
    );
    const second = await createProduct(
      ctx.db,
      makeProductInput({ name: "Synthetic roster cup" }),
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", first.entityId);
    await refreshSearchDocument(ctx.db, "product", second.entityId);
    const refs: SearchableEntityRef[] = [
      { entityKind: "product", entityId: second.entityId },
      { entityKind: "product", entityId: crypto.randomUUID() },
      { entityKind: "product", entityId: first.entityId },
    ];
    const measure = <T>(read: () => Promise<T>) =>
      withDatabaseOperationMetrics(async (metrics) => {
        const result = await read();
        return { result, statements: metrics.queryCount };
      });
    const visual = await measure(() => hydrateSearchHitRefs(ctx.db, refs));
    const text = await measure(() => readSearchHitRefs(ctx.db, refs));
    const project = (rows: Awaited<ReturnType<typeof readSearchHitRefs>>) =>
      rows.map(({ id, title, subtitle }) => ({ id, title, subtitle }));
    expect(project(text.result)).toEqual(project(visual.result));
    expect(text.result.map(({ id }) => id)).toEqual([second.id, first.id]);
    expect(text.statements).toBe(1);
    expect(visual.statements).toBe(1);
    await getDb(ctx.db).execute(
      sql`UPDATE "SearchDocument" SET "deletedAt" = now() WHERE "entityId" = ${second.entityId}::uuid`,
    );
    expect((await readSearchHitRefs(ctx.db, refs)).map(({ id }) => id)).toEqual(
      [first.id],
    );
    expect(
      (await hydrateSearchHitRefs(ctx.db, refs)).map(({ id }) => id),
    ).toEqual([first.id]);
  });

  it("keeps unavailable similarity results public and skips candidate work", async () => {
    const source = await createProduct(
      ctx.db,
      makeProductInput({ name: "Unembedded source" }),
      ctx.actor,
    );
    const result = await findSimilarEntitiesWorkflow(ctx.db, {
      pair: "product_to_product",
      sourceId: source.id,
      limit: 5,
    });
    expect(result.source).toEqual({
      entityKind: "product",
      entityId: source.id,
    });
    expect(result.status).not.toBe("ready");
    expect(result.results).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(source.entityId);
  });

  it("resolves a public entity and schedules singleton embedding.sync on refresh request", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Refresh test kettle" }),
      ctx.actor,
    );
    const queue = captureBackgroundQueue();
    const result = await requestEmbeddingRefreshWorkflow(ctx.db, {
      entityKind: "product",
      entityId: product.id,
    });
    expect(result).toEqual({ accepted: true });
    expect(queue.messages).toContainEqual(
      expect.objectContaining({ kind: "embedding_sync" }),
    );
    queue.restore();
  });

  it("reuses settled entity vectors and query embeddings without extra provider calls", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Backfill blue tarp" }),
      ctx.actor,
    );
    const calls: string[][] = [];
    const remote = fakeVectorStore();
    const port = fakeEmbeddingPort(calls, remote);
    const ref = { entityKind: "product" as const, entityId: product.entityId };

    await embedFixtures(ctx.db, [ref], port);
    expect(calls).toHaveLength(1);
    expect(
      remote.vectors.has(entityVectorId("product", product.entityId)),
    ).toBe(true);
    expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(0);
    expect(
      await getEntityEmbeddingReadiness(
        ctx.db,
        ref,
        getSemanticEmbeddingConfig(),
      ),
    ).toBe("ready");

    // Re-running sync when nothing changed issues zero additional provider calls.
    await embedFixtures(ctx.db, [ref], port);
    expect(calls).toHaveLength(1);

    const dimensions = getSemanticEmbeddingConfig().dimensions;
    const vector = Array.from({ length: dimensions }, (_, index) =>
      index === 0 ? 1 : 0,
    );
    setCfEnv(
      fromPartial<Env>({
        ...gatewayEgressEnv("synthetic-gateway-token"),
        VECTORIZE: createInMemoryVectorizeIndex(),
      }),
    );
    const provider = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            result: {
              data: [{ object: "embedding", index: 0, embedding: vector }],
              usage: { prompt_tokens: 4, total_tokens: 4 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (/\/workers-ai\/run\/@cf\/google\/embeddinggemma-2/.test(url))
        return provider();
      if (/models\.dev|openrouter|pricing/.test(url)) return Response.json({});
      throw new Error(`Unexpected synthetic query transport: ${url}`);
    });
    const text = "synthetic query ledger proof";
    const edgeHit = vi.fn(
      async (_url: string): Promise<Response | undefined> => undefined,
    );
    const edgePut = vi.fn(async (_url: string, _response: Response) => {});
    vi.stubGlobal("caches", { default: { match: edgeHit, put: edgePut } });
    const [first, concurrent] = await Promise.all([
      embedQueryWithMeta(text, { db: ctx.db }),
      embedQueryWithMeta(text.toUpperCase(), { db: ctx.db }),
    ]);
    expect(first).toEqual({ vector, cacheStatus: "provider" });
    expect(concurrent).toEqual(first);
    expect(await embedQueryWithMeta(text)).toEqual({
      vector,
      cacheStatus: "memory",
    });
    const embeddingEdgeHits = edgeHit.mock.calls.filter(([url]) =>
      /\/512\/[a-f0-9]{64}$/u.test(new URL(url).pathname),
    );
    const embeddingEdgePuts = edgePut.mock.calls.filter(([url]) =>
      /\/512\/[a-f0-9]{64}$/u.test(new URL(url).pathname),
    );
    expect(embeddingEdgeHits).toHaveLength(1);
    expect(embeddingEdgePuts).toHaveLength(1);
    const [key, stored] = embeddingEdgePuts[0]!;
    expect(embeddingEdgeHits[0]?.[0]).toBe(key);
    expect(stored.headers.get("cache-control")).toBe("max-age=86400");
    const cachedQuery = "synthetic cold query";
    const coldKey = new URL(key);
    coldKey.pathname = coldKey.pathname.replace(
      /[^/]+$/,
      await sha256Hex(cachedQuery),
    );
    const edgeEntries = new Map([
      [key, stored],
      [coldKey.href, stored.clone()],
    ]);
    edgeHit.mockImplementation(async (url: string) =>
      edgeEntries.get(url)?.clone(),
    );
    expect(await embedQueryWithMeta(cachedQuery)).toEqual({
      vector,
      cacheStatus: "edge",
    });
    expect(await embedQueryWithMeta("synthetic unrelated edge key")).toBeNull();
    const prepared = await withAiInputs(
      true,
      () => embedQuery("  SYNTHETIC   QUERY LEDGER PROOF  ", { db: ctx.db }),
      { providerFree: true },
    );
    expect(prepared.result).toEqual(vector);
    expect(prepared.incomplete).toBe(false);
    const missing = await withAiInputs(
      true,
      () => embedQuery("synthetic unprepared query", { db: ctx.db }),
      { providerFree: true },
    );
    expect(missing.result).toBeNull();
    expect(missing.incomplete).toBe(true);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("converges to the latest vector when a concurrent edit lands during embedding", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Embedding before concurrent change" }),
      ctx.actor,
    );
    const ref = { entityKind: "product" as const, entityId: product.entityId };
    const config = getSemanticEmbeddingConfig();
    const vectorFor = (marker: number) =>
      Array.from({ length: config.dimensions }, () => marker);
    const remote = fakeVectorStore();
    let racedOnce = false;
    let embedCalls = 0;
    const port: EmbeddingRefreshPort = {
      configured: () => true,
      config: getSemanticEmbeddingConfig,
      vectorStore: remote,
      embed: async (texts) => {
        embedCalls += 1;
        const staleResult = !racedOnce;
        if (!racedOnce) {
          racedOnce = true;
          await renameFixtureRaw(
            ctx.db,
            "product",
            product.entityId,
            "Embedding after concurrent change",
          );
          await refreshSearchDocument(ctx.db, "product", product.entityId);
        }
        return texts.map(() => vectorFor(staleResult ? 0.1 : 0.9));
      },
    };

    await markEmbeddingFixture(ctx.db, [ref]);
    await advanceEmbeddingFixture(ctx.db, port);
    // CAS saw title/body/imageText changed, kept the pass open, and converged
    // automatically on the next page to the latest revision.
    expect(embedCalls).toBe(2);
    const currentText = await getSearchDocumentEmbeddingText(
      ctx.db,
      "product",
      product.entityId,
    );
    expect(currentText?.embeddingText).toContain(
      "Embedding after concurrent change",
    );
    expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(0);
    expect(
      remote.vectors.get(entityVectorId("product", product.entityId)),
    ).toEqual(vectorFor(0.9));
  });

  it("deletes vectors for soft-deleted tombstones without deleting live twins", async () => {
    const retiredProduct = await createProduct(
      ctx.db,
      makeProductInput({ name: "Tombstone cleanup kettle" }),
      ctx.actor,
    );
    const reindexedProduct = await createProduct(
      ctx.db,
      makeProductInput({ name: "Live twin survival carafe" }),
      ctx.actor,
    );
    const retiredRef = {
      entityKind: "product" as const,
      entityId: retiredProduct.entityId,
    };
    const reindexedRef = {
      entityKind: "product" as const,
      entityId: reindexedProduct.entityId,
    };
    const calls: string[][] = [];
    const remote = fakeVectorStore();
    const port = fakeEmbeddingPort(calls, remote);
    const retiredVectorId = entityVectorId("product", retiredProduct.entityId);
    const reindexedVectorId = entityVectorId(
      "product",
      reindexedProduct.entityId,
    );

    await embedFixtures(ctx.db, [retiredRef, reindexedRef], port);
    expect(remote.vectors.has(retiredVectorId)).toBe(true);
    expect(remote.vectors.has(reindexedVectorId)).toBe(true);

    // Soft-delete the retired entity's SearchDocument (no live twin).
    await getDb(ctx.db).execute(
      sql`UPDATE "SearchDocument" SET "deletedAt" = now() WHERE "entityId" = ${retiredProduct.entityId}::uuid`,
    );

    // Soft-delete the reindexed entity's embedded row and insert a live twin
    // sharing the same (entityKind, entityId) identity (unique index is partial
    // on deletedAt IS NULL). Marking the live twin embedded ensures no upsert
    // runs in the sync pass, so surviving in remote.vectors proves the tombstone
    // sweep did not delete the live twin's vector.
    await getDb(ctx.db).execute(
      sql`UPDATE "SearchDocument" SET "deletedAt" = now() WHERE "entityId" = ${reindexedProduct.entityId}::uuid`,
    );
    await refreshSearchDocument(ctx.db, "product", reindexedProduct.entityId);
    await seedSearchDocumentEmbedding(ctx.db, reindexedRef);

    await markEmbeddingFixture(ctx.db, []);
    await advanceEmbeddingFixture(ctx.db, port);

    expect(remote.vectors.has(retiredVectorId)).toBe(false);
    expect(remote.vectors.has(reindexedVectorId)).toBe(true);

    const rows = await getDb(ctx.db).execute<{
      entityId: string;
      deleted: boolean;
      embedded: boolean;
      hasHash: boolean;
    }>(sql`
      SELECT "entityId"::text AS "entityId",
        "deletedAt" IS NOT NULL AS deleted,
        "embeddedAt" IS NOT NULL AS embedded,
        "embeddedTextHash" IS NOT NULL AS "hasHash"
      FROM "SearchDocument"
      WHERE "entityId" IN (${retiredProduct.entityId}::uuid, ${reindexedProduct.entityId}::uuid)
      ORDER BY "entityId", deleted
    `);

    const retiredTombstone = rows.rows.find(
      (row) => row.entityId === retiredProduct.entityId && row.deleted,
    );
    const reindexedTombstone = rows.rows.find(
      (row) => row.entityId === reindexedProduct.entityId && row.deleted,
    );
    const reindexedLiveTwin = rows.rows.find(
      (row) => row.entityId === reindexedProduct.entityId && !row.deleted,
    );

    expect(retiredTombstone).toMatchObject({ embedded: false, hasHash: false });
    expect(reindexedTombstone).toMatchObject({
      embedded: false,
      hasHash: false,
    });
    expect(reindexedLiveTwin).toMatchObject({ embedded: true, hasHash: true });
  });

  it("batches multiple pending documents in one provider request", async () => {
    const refs: SearchableEntityRef[] = [];
    for (let index = 0; index < 10; index++) {
      const product = await createProduct(
        ctx.db,
        makeProductInput({ name: `Synthetic batch product ${index}` }),
        ctx.actor,
      );
      refs.push({ entityKind: "product", entityId: product.entityId });
    }
    const calls: string[][] = [];
    const port = fakeEmbeddingPort(calls);
    await embedFixtures(ctx.db, refs, port);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(10);
  });

  it("the maintenance embeddings backlog counts only embeddable documents", async () => {
    await seedSearchDocumentsFixtureRaw(ctx.db, "product", 3);
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({ name: "Example unembeddable expense" }),
    );
    setCfEnv(
      fromPartial<Env>({
        ...gatewayEgressEnv(),
        VECTORIZE: createInMemoryVectorizeIndex(),
      }),
    );
    expect(await countUnembeddedEntities(ctx.db)).toBe(3);
  });

  it("unembeddedEntities is 0 when semantic embeddings are unconfigured", async () => {
    await seedSearchDocumentsFixtureRaw(ctx.db, "product", 2);
    expect(await countUnembeddedEntities(ctx.db)).toBe(0);
  });

  it("searchDocumentPdfs filters to cubby/documents/ and verifies live Image and owning Product records in Postgres", async () => {
    const { entityAttachment } = await import("~/server/db/schema");
    const { insertWithShortcode } =
      await import("~/server/generic/shortcode/repo/shortcode-utils");
    const { env } = await import("~/env");

    const owner = await createProduct(
      ctx.db,
      makeProductInput({ name: "Espresso Grinder Pro" }),
      ctx.actor,
    );
    const livePdf = await insertWithShortcode(ctx.db, "image", {
      key: `${env.R2_KEY_PREFIX}/documents/grinder-manual.pdf`,
      filename: "grinder-manual.pdf",
      contentType: "application/pdf",
      size: 2048,
      status: "UPLOADED",
      sha256: "a".repeat(64),
    });
    const deletedPdf = await insertWithShortcode(ctx.db, "image", {
      key: `${env.R2_KEY_PREFIX}/documents/old-manual.pdf`,
      filename: "old-manual.pdf",
      contentType: "application/pdf",
      size: 1024,
      status: "UPLOADED",
      sha256: "b".repeat(64),
      deletedAt: new Date(),
    });
    await getDb(ctx.db).insert(entityAttachment).values({
      entityKind: "product",
      entityId: owner.entityId,
      imageId: livePdf.id,
      role: "attachment",
      purpose: "item",
      sortOrder: 0,
    });

    const unavailable = await searchDocumentPdfs(
      ctx.db,
      { query: "burr calibration", limit: 8 },
      null,
    );
    expect(unavailable).toMatchObject({
      status: "unavailable",
      results: [],
      diagnostics: {
        readPolicy: "cached",
        candidateCount: 0,
        returnedCount: 0,
        stages: [],
      },
    });

    const searchSpy = vi.fn(async () => ({
      search_query: "burr calibration",
      chunks: [
        {
          id: "c1",
          type: "text",
          score: 0.91,
          text: "Step 3: Turn the burr collar clockwise for fine espresso grind.",
          item: { key: livePdf.key },
          scoring_details: {
            vector_score: 0.62,
            keyword_score: 8.4,
            vector_rank: 1,
            keyword_rank: 2,
            reranking_score: 0.91,
            fusion_method: "rrf" as const,
          },
        },
        {
          id: "c2",
          type: "text",
          score: 0.95,
          text: "Soft-deleted PDF should never surface.",
          item: { key: deletedPdf.key },
        },
        {
          id: "c3",
          type: "text",
          score: 0.99,
          text: "Foreign bucket prefix should be rejected.",
          item: { key: "other-prefix/documents/secret.pdf" },
        },
      ],
    }));

    const out = await searchDocumentPdfs(
      ctx.db,
      { query: "burr calibration", limit: 8, contextExpansion: 1 },
      { search: searchSpy },
    );

    expect(searchSpy).toHaveBeenCalledWith({
      query: "burr calibration",
      ai_search_options: {
        retrieval: {
          retrieval_type: "hybrid",
          fusion_method: "rrf",
          keyword_match_mode: "or",
          match_threshold: 0.4,
          max_num_results: 24,
          filters: {
            folder: {
              $gte: `${env.R2_KEY_PREFIX}/documents/`,
              $lt: `${env.R2_KEY_PREFIX}/documents0`,
            },
          },
          context_expansion: 1,
        },
        reranking: {
          enabled: true,
          match_threshold: 0.02,
        },
        cache: {
          enabled: true,
          cache_threshold: "super_strict_match",
        },
      },
    });
    expect(out.status).toBe("ready");
    expect(out.results).toHaveLength(1);
    expect(out.results[0]).toMatchObject({
      id: livePdf.shortcode,
      filename: "grinder-manual.pdf",
      scoringDetails: {
        vectorScore: 0.62,
        keywordScore: 8.4,
        vectorRank: 1,
        keywordRank: 2,
        rerankingScore: 0.91,
        fusionMethod: "rrf",
      },
      owner: {
        entityKind: "product",
        id: owner.id,
        title: "Espresso Grinder Pro",
      },
    });
    expect(out.diagnostics).toMatchObject({
      readPolicy: "cached",
      candidateCount: 2,
      returnedCount: 1,
      stages: [{ name: "aiSearch" }, { name: "resolveDocuments" }],
    });
    expect(out.results[0]?.snippet).toContain("burr collar clockwise");
  });

  it("syncPhotoEmbeddings embeds uploaded photos including AVIF into photo:<id>, skips PDFs, backs off failed renditions, resolves live Products, and cleans up tombstones", async () => {
    const { entityAttachment, image } = await import("~/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const { insertWithShortcode } =
      await import("~/server/generic/shortcode/repo/shortcode-utils");

    const owner = await createProduct(
      ctx.db,
      makeProductInput({ name: "Ceramic Pour Over" }),
      ctx.actor,
    );
    const upload = (
      filename: string,
      contentType: string,
      hash: string,
      folder = "images",
    ) =>
      insertWithShortcode(ctx.db, "image", {
        key: `cubby/${folder}/${filename}`,
        filename,
        contentType,
        size: 4096,
        status: "UPLOADED",
        sha256: hash.repeat(64),
      });
    const photo = await upload("pour-over.jpg", "image/jpeg", "1");
    const subjectPhoto = await upload("query-photo.jpg", "image/jpeg", "2");
    const pdfDoc = await upload(
      "skip-me.pdf",
      "application/pdf",
      "3",
      "documents",
    );
    const avifPhoto = await upload("embed-me.avif", "image/avif", "4");
    const brokenPhoto = await upload("broken.jpg", "image/jpeg", "5");
    await getDb(ctx.db).insert(entityAttachment).values({
      entityKind: "product",
      entityId: owner.entityId,
      imageId: photo.id,
      role: "attachment",
      purpose: "item",
      sortOrder: 0,
    });

    const vectorIndex = createInMemoryVectorizeIndex();
    setCfEnv(
      fromPartial<Env>({
        ...gatewayEgressEnv(),
        VECTORIZE: vectorIndex,
      }),
    );
    const config = getSemanticEmbeddingConfig();
    const sharedVector = Array.from({ length: config.dimensions }, (_, i) =>
      i === 0 ? 1 : 0,
    );
    const startedKeys: string[] = [];
    const seenOrder: string[] = [];
    let activeFetches = 0;
    let peakActiveFetches = 0;
    const resolvers = new Map<string, () => void>();
    const expectedPageKeys = [
      photo.key,
      subjectPhoto.key,
      avifPhoto.key,
      brokenPhoto.key,
    ];
    const port = {
      configured: () => true,
      config: () => config,
      vectorStore: productionVectorStore,
      embedImages: async (items: readonly { base64: string }[]) => {
        for (const item of items) {
          seenOrder.push(Buffer.from(item.base64, "base64").toString("utf8"));
        }
        return items.map(() => sharedVector);
      },
      fetchRendition: async (key: string) => {
        if (expectedPageKeys.includes(key)) {
          startedKeys.push(key);
          activeFetches += 1;
          peakActiveFetches = Math.max(peakActiveFetches, activeFetches);
          await new Promise<void>((resolve) => {
            resolvers.set(key, resolve);
            if (startedKeys.length === expectedPageKeys.length) {
              // Release out of order once all 4 fetches are in flight.
              for (const k of [...startedKeys].reverse()) {
                resolvers.get(k)?.();
              }
            }
          });
          activeFetches -= 1;
        }
        if (key === brokenPhoto.key) {
          throw new Error("corrupt source bytes");
        }
        return {
          base64: Buffer.from(key).toString("base64"),
          mimeType: "image/jpeg",
        };
      },
    };

    const firstPass = await syncPhotoEmbeddings(ctx.db, null, undefined, port);
    expect(firstPass.done).toBe(false); // A full page schedules one continuation.
    expect(peakActiveFetches).toBe(4);
    // Out-of-order completion still feeds embedImages in pending query order.
    expect(seenOrder).toEqual(
      startedKeys.filter((key) => key !== brokenPhoto.key),
    );

    const storedVectors = await vectorIndex.getByIds([
      photoVectorId(photo.id),
      photoVectorId(subjectPhoto.id),
      photoVectorId(pdfDoc.id),
      photoVectorId(avifPhoto.id),
      photoVectorId(brokenPhoto.id),
    ]);
    expect(storedVectors.map((v) => v.id).sort()).toEqual(
      [
        photoVectorId(photo.id),
        photoVectorId(subjectPhoto.id),
        photoVectorId(avifPhoto.id),
      ].sort(),
    );

    const [failedRow] = await getDb(ctx.db)
      .select({
        attempts: image.photoEmbedAttempts,
        failedAt: image.photoEmbedFailedAt,
      })
      .from(image)
      .where(eq(image.id, brokenPhoto.id));
    expect(failedRow?.attempts).toBe(1);
    expect(failedRow?.failedAt).toBeInstanceOf(Date);

    // Durable backoff prevents immediate re-selection on the next pass.
    const secondPass = await syncPhotoEmbeddings(ctx.db, null, undefined, port);
    expect(secondPass.done).toBe(true);
    const [failedRowAfterSecond] = await getDb(ctx.db)
      .select({ attempts: image.photoEmbedAttempts })
      .from(image)
      .where(eq(image.id, brokenPhoto.id));
    expect(failedRowAfterSecond?.attempts).toBe(1);

    const lookup = () =>
      findVisualProductMatches(
        ctx.db,
        { imageId: subjectPhoto.id, topK: 10 },
        port,
      );
    const { matches: visualHits, unavailable } = await lookup();
    expect(unavailable).toBeNull();
    expect(visualHits).toHaveLength(1);
    expect(visualHits[0]?.productId).toBe(owner.entityId);
    expect(visualHits[0]?.imageId).toBe(photo.id);
    const [indexedPhoto] = await getDb(ctx.db)
      .select({ hash: image.photoVectorHash })
      .from(image)
      .where(eq(image.id, photo.id));
    await getDb(ctx.db)
      .update(image)
      .set({ storageStatus: "missing" })
      .where(eq(image.id, photo.id));
    expect((await lookup()).matches).toEqual([]);
    await getDb(ctx.db)
      .update(image)
      .set({
        storageStatus: "available",
        photoVectorHash: null,
      })
      .where(eq(image.id, photo.id));
    expect((await lookup()).matches).toEqual([]);

    await getDb(ctx.db)
      .update(image)
      .set({ photoVectorHash: indexedPhoto?.hash })
      .where(eq(image.id, photo.id));

    // #2096: a rejected stored-vector query is a diagnostic, not "no match".
    const failed = await findVisualProductMatches(
      ctx.db,
      { imageId: subjectPhoto.id, topK: 10 },
      {
        configured: () => true,
        vectorStore: {
          ...productionVectorStore,
          queryById: async () => {
            throw new Error("INVALID_ARGUMENT: synthetic vector query refusal");
          },
        },
        embedImages: port.embedImages,
      },
    );
    expect(failed.matches).toEqual([]);
    expect(failed.unavailable).toMatchObject({
      status: "unavailable",
      detail: expect.stringContaining("INVALID_ARGUMENT"),
    });

    // Soft-delete the photo and confirm tombstone cleanup removes photo:<id>.
    await getDb(ctx.db)
      .update(image)
      .set({ deletedAt: new Date() })
      .where(eq(image.id, photo.id));
    await syncPhotoEmbeddings(ctx.db, null, undefined, port);
    const afterDelete = await vectorIndex.getByIds([photoVectorId(photo.id)]);
    expect(afterDelete).toHaveLength(0);
  });
});
