import type { SearchableEntityRef } from "@cubby/schemas/search";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { withAiInputs } from "~/server/ai/evaluation-inputs";
import { setCfEnv } from "~/server/cf-env";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { countUnembeddedEntities } from "~/server/domains/maintenance/service/maintenance.service";
import {
  EMBEDDING_SYNC_PASS,
  queryEmbeddingAsk,
} from "~/server/generic/embedding/module";
import { getEntityEmbeddingReadiness } from "~/server/generic/embedding/repo/entity-embedding";
import { findSimilarEntitiesWorkflow } from "~/server/generic/embedding/service/semantic-similarity";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import { embedQuery } from "~/server/generic/embedding/service/semantic/embeddings";
import {
  createInMemoryVectorizeIndex,
  entityVectorId,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import { requestEmbeddingRefreshWorkflow } from "~/server/generic/search/operations/search.server";
import {
  countUnembeddedSearchDocuments,
  getSearchDocumentEmbeddingText,
  refreshSearchDocument,
  selectUnembeddedSearchDocumentRefs,
} from "~/server/generic/search/repo/search-document";
import {
  hydrateSearchHitRefs,
  readSearchHitRefs,
} from "~/server/generic/search/service/search.service";
import { readAskAnswer } from "~/server/kernel/api";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";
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
      return new Map(items.map((item) => [item.id, crypto.randomUUID()]));
    },
    async deleteByIds(refs) {
      for (const ref of refs) vectors.delete(ref);
      return new Map(refs.map((id) => [id, crypto.randomUUID()]));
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

  it("keeps roster text and live-reference ordering while skipping visual hydration", async () => {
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
    expect(visual.statements).toBeGreaterThan(text.statements);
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
    const published: unknown[] = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (messages: Iterable<{ body: unknown }>) => {
            published.push(...[...messages].map((m) => m.body));
          },
        },
      }),
    );
    const result = await requestEmbeddingRefreshWorkflow(ctx.db, {
      entityKind: "product",
      entityId: product.id,
    });
    expect(result).toEqual({ accepted: true });
    expect(published).toContainEqual(
      expect.objectContaining({ version: 3, queueType: "background" }),
    );
    const pass = await getDb(ctx.db).execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM "Pass" WHERE name=${EMBEDDING_SYNC_PASS} AND "doneAt" IS NULL`,
    );
    expect(pass.rows[0]?.n).toBe(1);
  });

  it("reuses settled entity vectors and query embedding Answers without extra provider calls", async () => {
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
    expect(await embedQuery(text, { db: ctx.db })).toEqual(vector);
    expect(
      await readAskAnswer(ctx.db, queryEmbeddingAsk, {
        text,
        interactive: false,
      }),
    ).toEqual(vector);
    const prepared = await withAiInputs(
      true,
      () => embedQuery("  SYNTHETIC   QUERY LEDGER PROOF  ", { db: ctx.db }),
      { providerFree: true },
    );
    expect(prepared.result).toEqual(vector);
    expect(prepared.incomplete).toBe(false);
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
    // CAS saw title/semanticText changed, kept the pass open, and converged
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
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Tombstone cleanup kettle" }),
      ctx.actor,
    );
    const ref = { entityKind: "product" as const, entityId: product.entityId };
    const calls: string[][] = [];
    const remote = fakeVectorStore();
    const port = fakeEmbeddingPort(calls, remote);
    const vectorId = entityVectorId("product", product.entityId);

    await embedFixtures(ctx.db, [ref], port);
    expect(remote.vectors.has(vectorId)).toBe(true);

    // Soft-delete the SearchDocument; next sync pass removes the vector and clears embeddedAt.
    await getDb(ctx.db).execute(
      sql`UPDATE "SearchDocument" SET "deletedAt" = now() WHERE "entityId" = ${product.entityId}::uuid`,
    );
    await markEmbeddingFixture(ctx.db, []);
    await advanceEmbeddingFixture(ctx.db, port);
    expect(remote.vectors.has(vectorId)).toBe(false);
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
    const saved = await embedFixtures(ctx.db, [...refs, refs[0]!], port);
    expect(saved).toHaveLength(10);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(10);
    expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(0);
    await embedFixtures(ctx.db, refs, port);
    expect(calls).toHaveLength(1);
  });

  it("pages the unembedded selection with a keyset cursor", async () => {
    const pageSize = 250;
    await seedSearchDocumentsFixtureRaw(ctx.db, "product", pageSize + 5);
    expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(pageSize + 5);
    const first = await selectUnembeddedSearchDocumentRefs(ctx.db);
    expect(first.refs).toHaveLength(pageSize);
    expect(first.nextCursor).not.toBeNull();
    const second = await selectUnembeddedSearchDocumentRefs(ctx.db, {
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.refs).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    const seen = new Set(
      [...first.refs, ...second.refs].map((ref) => ref.entityId),
    );
    expect(seen.size).toBe(pageSize + 5);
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
    const page = await selectUnembeddedSearchDocumentRefs(ctx.db);
    expect(page.refs.map((ref) => ref.entityKind)).toEqual([
      "product",
      "product",
      "product",
    ]);
  });

  it("unembeddedEntities is 0 when semantic embeddings are unconfigured", async () => {
    await seedSearchDocumentsFixtureRaw(ctx.db, "product", 2);
    expect(await countUnembeddedEntities(ctx.db)).toBe(0);
  });
});
