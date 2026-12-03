import { embeddingArtifactState } from "@cubby/schemas/derived-refresh";
import { entityRefKey } from "@cubby/schemas/entity";
import type { SearchableEntityRef } from "@cubby/schemas/search";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { withAiInputs } from "~/server/ai/evaluation-inputs";
import { setCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { entityEmbedding } from "~/server/db/schema";
import { countUnembeddedEntities } from "~/server/domains/maintenance/service/maintenance.service";
import { productPairFingerprint } from "~/server/domains/product/repo/match/product-identity-snapshot";
import { publishProductPair } from "~/server/domains/product/repo/match/product-match-candidate";
import { kernelCtx } from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import {
  queryEmbeddingAsk,
  vectorizeSync,
} from "~/server/generic/embedding/module";
import { getStoredEmbeddingHashes } from "~/server/generic/embedding/repo/entity-embedding-refresh";
import { findSimilarEntitiesWorkflow } from "~/server/generic/embedding/service/semantic-similarity";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import { embedQuery } from "~/server/generic/embedding/service/semantic/embeddings";
import {
  createInMemoryVectorizeIndex,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import { syncVectorize } from "~/server/generic/embedding/service/vectorize-sync";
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
import { reviewSuggestion } from "~/server/generic/suggestions/repo/review";
import { listSuggestionPage } from "~/server/generic/suggestions/repo/suggestion-list";
import { createKernel, defineModule, readAskAnswer } from "~/server/kernel/api";
import { releaseParkedProbes } from "~/server/kernel/claim";
import { runOnePass } from "~/server/kernel/pass";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductFixture as createProduct,
  makeExpenseInput,
  makeProductInput,
  seedSearchDocumentsFixtureRaw,
  renameFixtureRaw,
} from "~/server/testing/repo.fixtures";
import type { EmbeddingRefreshPort } from "~/server/workflows/background-tasks/embedding";
import { executeWorkflow } from "~/server/workflows/runtime/execute";

import {
  advanceEmbeddingFixture,
  embeddingWorkFor,
  markEmbeddingFixture,
  embedFixtures,
} from "../repo/embedding-drain.fixtures";

/** Stand in for `env.AI.gateway("cubby")` (see `ai-gateway.unit.test.ts`). */

/** A vector store fake that records writes without needing a cf-env binding. */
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
        ? [...vectors.keys()].map((id) => ({ id, similarity: 1 }))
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

/** The provider is the one external seam: a deterministic fake vector per call. */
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

/** Exercise the real refresh drain, upload receipt and selection publication. */
const refreshOne = async (
  db: Database,
  ref: SearchableEntityRef,
  port: EmbeddingRefreshPort,
) => {
  await markEmbeddingFixture(db, [ref]);
  await advanceEmbeddingFixture(db, port);
  await advanceEmbeddingFixture(db, port);
  const [selected] = await getDb(db)
    .select({
      id: entityEmbedding.id,
      artifactState: entityEmbedding.artifactState,
    })
    .from(entityEmbedding)
    .where(
      and(
        eq(entityEmbedding.entityId, ref.entityId),
        eq(entityEmbedding.artifactState, "selected"),
        isNull(entityEmbedding.deletedAt),
      ),
    );
  if (!selected) throw new Error("Synthetic embedding was not selected");
  return selected;
};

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
    const result = await executeWorkflow(
      findSimilarEntitiesWorkflow.definition,
      {
        context: ctx.db,
        input: { pair: "product_to_product", sourceId: source.id, limit: 5 },
      },
    );
    expect(result.source).toEqual({
      entityKind: "product",
      entityId: source.id,
    });
    expect(result.status).not.toBe("ready");
    expect(result.results).toEqual([]);

    expect(JSON.stringify(result)).not.toContain(source.entityId);
  });

  it("resolves a public entity and publishes exactly its requested refresh", async () => {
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
    expect(
      (await embeddingWorkFor(ctx.db, [product.entityId])).map(
        ({ ref }) => ref,
      ),
    ).toEqual([product.entityId]);
  });

  it("dismisses a current duplicate group and suppresses its recommendation", async () => {
    const source = await createProduct(
      ctx.db,
      makeProductInput({
        name: "Duplicate identity one",
        brandId: await findOrCreateVendor(ctx.db, "Example Fixtures"),
        model: "MODEL-REF",
        externalIds: [
          { source: "example-one", kind: "retailer_sku", externalId: "DUP-1" },
        ],
      }),
      ctx.actor,
    );
    const duplicate = await createProduct(
      ctx.db,
      makeProductInput({
        name: "Duplicate identity two",
        brandId: await findOrCreateVendor(ctx.db, "Example Fixtures"),
        model: "MODEL-REF",
        externalIds: [
          { source: "example-two", kind: "retailer_sku", externalId: "DUP-2" },
        ],
      }),
      ctx.actor,
    );
    await publishProductPair(ctx.db, {
      productIds: [source.entityId, duplicate.entityId],
      fingerprint: await productPairFingerprint(ctx.db, [
        source.entityId,
        duplicate.entityId,
      ]),
      source: "detector",
      actionable: true,
      evidence: "Synthetic retained exact identity",
      sourceUrls: [],
    });
    await drainStoredDerived(ctx.db);
    const [recommendation] = (
      await listSuggestionPage(ctx.db, {
        family: "product_pair",
        recordIds: [source.id],
      })
    ).items;
    if (!recommendation?.review?.suppression)
      throw new Error("Synthetic pair review missing");
    await reviewSuggestion(ctx.db, kernelCtx(ctx), {
      suggestionId: recommendation.suggestionId,
      expectedFingerprint: recommendation.fingerprint,
      suppression: recommendation.review.suppression,
      operationId: crypto.randomUUID(),
      verdict: "dismissed",
      intent: "history",
    });
    await publishProductPair(ctx.db, {
      productIds: [source.entityId, duplicate.entityId],
      fingerprint: await productPairFingerprint(ctx.db, [
        source.entityId,
        duplicate.entityId,
      ]),
      source: "detector",
      actionable: true,
      evidence: "Synthetic retained exact identity",
      sourceUrls: [],
    });
    await drainStoredDerived(ctx.db);
    expect(
      (
        await listSuggestionPage(ctx.db, {
          family: "product_pair",
          recordIds: [source.id],
        })
      ).items,
    ).toEqual([]);
  });

  it("rejects stale recommendation dismissals without storing them", async () => {
    const source = await createProduct(
      ctx.db,
      makeProductInput({ name: "Unrelated source" }),
      ctx.actor,
    );
    const target = await createProduct(
      ctx.db,
      makeProductInput({ name: "Unrelated target" }),
      ctx.actor,
    );
    expect(
      (
        await listSuggestionPage(ctx.db, {
          family: "product_pair",
          recordIds: [source.id],
        })
      ).items,
    ).toEqual([]);
    await expect(
      reviewSuggestion(ctx.db, kernelCtx(ctx), {
        suggestionId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        verdict: "dismissed",
        intent: "history",
        suppression: {
          scope: "product.related",
          candidateKey: target.id,
          fingerprint: null,
        },
      }),
    ).rejects.toThrow("Suggestion not found");
  });

  it("reuses settled entity and query embeddings without another provider call", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Backfill blue tarp" }),
      ctx.actor,
    );
    const calls: string[][] = [];
    const port = fakeEmbeddingPort(calls);
    const ref = { entityKind: "product" as const, entityId: product.entityId };

    const first = await refreshOne(ctx.db, ref, port);
    expect(first.artifactState).toBe("selected");
    // Legacy automatic admissions had no verification flag and can retire locally.
    await markEmbeddingFixture(ctx.db, [ref]);
    await getDb(ctx.db).execute(sql`
      UPDATE "Pass" SET cursor = cursor - 'verifySelected' - 'memberRequestedAt'
      WHERE name='vectorize.sync' AND cursor->>'entityId'=${ref.entityId}
    `);
    const getByIds = vi.spyOn(port.vectorStore, "getByIds");
    await advanceEmbeddingFixture(ctx.db, port);
    expect(await embeddingWorkFor(ctx.db, [ref.entityId])).toHaveLength(0);
    expect(getByIds).not.toHaveBeenCalled();
    getByIds.mockRestore();
    // A member's explicit refresh can still check remote visibility.
    const duplicate = await refreshOne(ctx.db, ref, port);
    expect(duplicate.id).toBe(first.id);
    expect(calls).toHaveLength(1);
    expect(
      await countUnembeddedSearchDocuments(
        ctx.db,
        getSemanticEmbeddingConfig(),
      ),
    ).toBe(0);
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
            object: "list",
            model: getSemanticEmbeddingConfig().model,
            data: [{ object: "embedding", index: 0, embedding: vector }],
            usage: { prompt_tokens: 4, total_tokens: 4 },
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
      if (/\/embeddings(?:\?|$)/.test(url)) return provider();
      if (/models\.dev|openrouter|pricing/.test(url)) return Response.json({});
      throw new Error("Unexpected synthetic query transport");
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

  it("does not upload a provider result after the source ticket changes", async () => {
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
    const writerAPort: EmbeddingRefreshPort = {
      configured: () => true,
      config: getSemanticEmbeddingConfig,
      vectorStore: remote,
      embed: async (texts) => {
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
          await markEmbeddingFixture(ctx.db, [ref]);
        }
        return texts.map(() => vectorFor(staleResult ? 0.1 : 0.9));
      },
    };

    await markEmbeddingFixture(ctx.db, [ref]);
    await advanceEmbeddingFixture(ctx.db, writerAPort);
    expect(
      [...remote.vectors.values()].every((values) => values[0] === 0.9),
    ).toBe(true);
    await embedFixtures(ctx.db, [ref], writerAPort);

    const currentText = await getSearchDocumentEmbeddingText(
      ctx.db,
      "product",
      product.entityId,
    );
    expect(currentText?.embeddingText).toContain(
      "Embedding after concurrent change",
    );
    expect(await countUnembeddedSearchDocuments(ctx.db, config)).toBe(0);
    const [selected] = await getDb(ctx.db)
      .select({ id: entityEmbedding.id })
      .from(entityEmbedding)
      .where(
        and(
          eq(entityEmbedding.entityId, ref.entityId),
          eq(entityEmbedding.artifactState, "selected"),
          isNull(entityEmbedding.deletedAt),
        ),
      );
    expect(selected).toBeDefined();
    expect(selected ? remote.vectors.get(selected.id) : null).toEqual(
      vectorFor(0.9),
    );
  });

  it("backs off a failed vector upload without selecting its prepared artifact", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Vector store outage" }),
      ctx.actor,
    );
    const ref = { entityKind: "product" as const, entityId: product.entityId };
    const config = getSemanticEmbeddingConfig();
    const throwingVectorStore: VectorStorePort = {
      configured: () => true,
      upsert: async () => {
        throw new Error("vectorize outage");
      },
      deleteByIds: async () => new Map(),
      getByIds: async () => [],
      query: async () => [],
      queryById: async () => [],
    };
    const port: EmbeddingRefreshPort = {
      configured: () => true,
      config: getSemanticEmbeddingConfig,
      vectorStore: throwingVectorStore,
      embed: async (texts) =>
        texts.map(() => Array(config.dimensions).fill(0.5)),
    };

    await markEmbeddingFixture(ctx.db, [ref]);
    await advanceEmbeddingFixture(ctx.db, port);
    const [work] = await embeddingWorkFor(ctx.db, [ref.entityId]);
    expect(work?.attempts).toBe(1);
    expect(work?.lastError).toContain("vectorize outage");

    const stored = await getStoredEmbeddingHashes(ctx.db, [ref], config);
    expect(
      stored.get(entityRefKey(ref.entityKind, ref.entityId)),
    ).toBeUndefined();
  });

  it("parks unavailable syncs, waits for visibility, and repairs a missing selected vector", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Synthetic vector recovery" }),
      ctx.actor,
    );
    const ref = { entityKind: "product" as const, entityId: product.entityId };
    const remote = fakeVectorStore();
    const port = fakeEmbeddingPort([], remote);
    await markEmbeddingFixture(ctx.db, [ref]);
    await advanceEmbeddingFixture(ctx.db, { ...port, configured: () => false });
    expect(await embeddingWorkFor(ctx.db, [ref.entityId])).toMatchObject([
      { attempts: 0, lastError: expect.stringContaining("must be configured") },
    ]);

    let visible = false;
    const delayed: VectorStorePort = {
      ...remote,
      getByIds: async (ids) => (visible ? remote.getByIds(ids) : []),
    };
    await releaseParkedProbes(ctx.db, ["configuration"]);
    await advanceEmbeddingFixture(ctx.db, { ...port, vectorStore: delayed });
    const [waiting] = await embeddingWorkFor(ctx.db, [ref.entityId]);
    expect(new Date(waiting?.readyAt ?? 0).getTime()).toBeGreaterThan(
      Date.now(),
    );
    visible = true;
    await advanceEmbeddingFixture(ctx.db, { ...port, vectorStore: delayed });
    expect(await embeddingWorkFor(ctx.db, [ref.entityId])).toHaveLength(0);

    remote.vectors.clear();
    await markEmbeddingFixture(ctx.db, [ref]);
    await advanceEmbeddingFixture(ctx.db, port);
    expect(remote.vectors.size).toBe(1);
    expect(await embeddingWorkFor(ctx.db, [ref.entityId])).toHaveLength(0);

    const other = await createProduct(
      ctx.db,
      makeProductInput({ name: "Synthetic invisible vector" }),
      ctx.actor,
    );
    const otherRef = {
      entityKind: "product" as const,
      entityId: other.entityId,
    };
    visible = false;
    await markEmbeddingFixture(ctx.db, [otherRef]);
    for (let check = 0; check < 13; check++)
      await advanceEmbeddingFixture(ctx.db, { ...port, vectorStore: delayed });
    const [failed] = await embeddingWorkFor(ctx.db, [otherRef.entityId]);
    expect(failed?.lastError).toContain(
      "did not become visible after 12 checks",
    );
  });

  it("revives an exhausted revision and waits for its superseded vector upload", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Synthetic replacement vector" }),
      ctx.actor,
    );
    const ref = { entityKind: "product" as const, entityId: product.entityId };
    const db = getDb(ctx.db);
    const config = getSemanticEmbeddingConfig();
    await markEmbeddingFixture(ctx.db, [ref]);
    await db.execute(sql`
      INSERT INTO "EntityEmbedding" ("entityKind", "entityId", "embeddingText", "embeddingHash", "artifactHash",
        provider, model, dimensions, "artifactState", "submissionId")
      VALUES (${ref.entityKind}, ${ref.entityId}::uuid, 'Superseded synthetic vector', 'old', 'old',
        ${config.provider}, ${config.model}, ${config.dimensions}, ${embeddingArtifactState.enum.submitted}, 'synthetic-receipt')
    `);
    await db.execute(sql`
      UPDATE "Pass" SET attempts = "maxAttempts", "availableAt" = now()
      WHERE name = ${vectorizeSync.name} AND cursor->>'entityId' = ${ref.entityId}
    `);
    const oldKey = `${ref.entityId}:old`;
    await db.execute(sql`
      INSERT INTO "Pass" (name, key, cursor, "claimToken", "claimDeadline")
      VALUES (${vectorizeSync.name}, ${oldKey}, jsonb_build_object('entityId', ${ref.entityId}::text, 'sourceHash', 'old'),
        gen_random_uuid(), now() + interval '5 minutes')
    `);

    const { markEmbeddingRefresh } =
      await import("~/server/generic/embedding/repo/embedding-work");
    expect(
      await markEmbeddingRefresh(ctx.db, [ref.entityId], { config, limit: 1 }),
    ).toBe(1);
    const calls: string[][] = [];
    const remote = fakeVectorStore();
    const port = fakeEmbeddingPort(calls, remote);
    await advanceEmbeddingFixture(ctx.db, port);
    const waiting = await db.execute<{
      attempts: number;
      future: boolean;
      waitCause: string;
    }>(sql`
      SELECT attempts, "availableAt" > now() AS future, "waitCause" FROM "Pass"
      WHERE name = ${vectorizeSync.name} AND cursor->>'entityId' = ${ref.entityId} AND key <> ${oldKey}
    `);
    expect(waiting.rows).toEqual([
      { attempts: 0, future: true, waitCause: "provider_capacity" },
    ]);
    expect(remote.vectors.size).toBe(0);

    await db.execute(sql`
      UPDATE "Pass" SET "claimToken" = NULL, "claimDeadline" = NULL
      WHERE name = ${vectorizeSync.name} AND key = ${oldKey}
    `);
    await advanceEmbeddingFixture(ctx.db, port);
    expect(await embeddingWorkFor(ctx.db, [ref.entityId])).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(remote.vectors.size).toBe(1);
    const artifacts = await db.execute<{ artifactState: string }>(sql`
      SELECT "artifactState" FROM "EntityEmbedding"
      WHERE "entityId" = ${ref.entityId}::uuid
      ORDER BY "artifactState"
    `);
    expect(artifacts.rows).toEqual([
      { artifactState: embeddingArtifactState.enum.retired },
      { artifactState: embeddingArtifactState.enum.selected },
    ]);
  });

  it("settles covered vector rows once across concurrent deliveries and preserves stale and explicit work", async () => {
    const db = getDb(ctx.db);
    const config = getSemanticEmbeddingConfig();
    await seedSearchDocumentsFixtureRaw(ctx.db, "product", 5);
    await db.execute(sql`
      INSERT INTO "EntityEmbedding" ("entityId","entityKind","embeddingText","embeddingHash","artifactHash","vectorHash",provider,model,dimensions,"artifactState","observedAt","indexedAt")
      SELECT "entityId","entityKind", CASE WHEN "sourceHash"='seed-fixture-4' THEN 'Old synthetic text' ELSE "semanticText" END,
        'synthetic-hash','synthetic-hash','synthetic-vector',${config.provider},${config.model},${config.dimensions},${embeddingArtifactState.enum.selected},now(),now()
      FROM "SearchDocument" WHERE "sourceHash" LIKE 'seed-fixture-%'`);
    await db.execute(sql`
      INSERT INTO "Pass" (name,key,cursor,"admittedAt","availableAt")
      SELECT 'vectorize.sync',"entityId"::text||':'||"sourceHash",jsonb_build_object('entityId',"entityId",'sourceHash',"sourceHash"),
        now(), now() - (6 - right("sourceHash",1)::int) * interval '1 minute'
      FROM "SearchDocument" WHERE "sourceHash" LIKE 'seed-fixture-%'`);
    const [explicit] = (
      await db.execute<{ id: string }>(sql`
      SELECT "entityId" AS id FROM "SearchDocument" WHERE "sourceHash"='seed-fixture-5'`)
    ).rows;
    if (!explicit) throw new Error("Missing synthetic explicit target");
    const { markEmbeddingRefresh } =
      await import("~/server/generic/embedding/repo/embedding-work");
    await markEmbeddingRefresh(ctx.db, [explicit.id]);
    const calls: string[][] = [];
    const port = fakeEmbeddingPort(calls);
    const getByIds = vi.spyOn(port.vectorStore, "getByIds");
    const bothClaimed = Promise.withResolvers<void>();
    let anchors = 0;
    const kernel = createKernel([
      defineModule({
        name: "synthetic.vector-bulk",
        passes: [
          {
            ...vectorizeSync,
            async run(db, cursor, claim) {
              if (++anchors === 2) bothClaimed.resolve();
              await bothClaimed.promise;
              return syncVectorize(db, cursor, claim, port);
            },
          },
        ],
      }),
    ]);
    await Promise.all([
      runOnePass(ctx.db, kernel.registry),
      runOnePass(ctx.db, kernel.registry),
    ]);
    expect(calls).toEqual([]);
    expect(getByIds).not.toHaveBeenCalled();
    expect(
      (
        await db.execute<{
          revision: string;
          done: boolean;
          verify: boolean;
        }>(sql`
      SELECT cursor->>'sourceHash' AS revision, "doneAt" IS NOT NULL AS done,
        COALESCE(cursor->>'verifySelected','false')::boolean AS verify
      FROM "Pass" WHERE name='vectorize.sync' ORDER BY revision`)
      ).rows,
    ).toEqual([
      { revision: "seed-fixture-1", done: true, verify: false },
      { revision: "seed-fixture-2", done: true, verify: false },
      { revision: "seed-fixture-3", done: true, verify: false },
      { revision: "seed-fixture-4", done: false, verify: false },
      { revision: "seed-fixture-5", done: false, verify: true },
    ]);
  });

  it("coalesces duplicate source admissions into one refresh item each", async () => {
    const refs: SearchableEntityRef[] = [];
    for (let index = 0; index < 10; index++) {
      const product = await createProduct(
        ctx.db,
        makeProductInput({ name: `Synthetic batch product ${index}` }),
        ctx.actor,
      );
      refs.push({ entityKind: "product", entityId: product.entityId });
    }
    const first = refs[0];
    if (!first) throw new Error("Missing synthetic ref");
    const calls: string[][] = [];
    const port = fakeEmbeddingPort(calls);
    const saved = await embedFixtures(ctx.db, [...refs, first], port);
    expect(saved).toHaveLength(10);
    expect(calls).toHaveLength(10);
    expect(await countUnembeddedSearchDocuments(ctx.db, port.config())).toBe(0);
    await embedFixtures(ctx.db, refs, port);
    expect(calls).toHaveLength(10);
  });

  it("pages the unembedded selection with a keyset cursor", async () => {
    const pageSize = 250;
    await seedSearchDocumentsFixtureRaw(ctx.db, "product", pageSize + 5);
    const config = getSemanticEmbeddingConfig();
    expect(await countUnembeddedSearchDocuments(ctx.db, config)).toBe(
      pageSize + 5,
    );
    const first = await selectUnembeddedSearchDocumentRefs(ctx.db, config);
    expect(first.refs).toHaveLength(pageSize);
    expect(first.nextCursor).not.toBeNull();
    const second = await selectUnembeddedSearchDocumentRefs(ctx.db, config, {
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
    // A financial entity with no EntityEmbedding row: searchable but not
    // embeddable, so the maintenance embeddings step must never count or
    // refresh it (see `unembeddedDocumentsSql`'s `embeddableEntityKindsSql`
    // filter, which both the count and the step's page selection share).
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({ name: "Example unembeddable expense" }),
    );
    setCfEnv(
      fromPartial<Env>({
        // The backlog count gates on semanticEmbeddingsConfigured(), which
        // needs both the egress binding and a configured vector store.
        ...gatewayEgressEnv(),
        VECTORIZE: createInMemoryVectorizeIndex(),
      }),
    );
    expect(await countUnembeddedEntities(ctx.db)).toBe(3);
    const page = await selectUnembeddedSearchDocumentRefs(
      ctx.db,
      getSemanticEmbeddingConfig(),
    );
    expect(page.refs.map((ref) => ref.entityKind)).toEqual([
      "product",
      "product",
      "product",
    ]);
  });

  it("unembeddedEntities is 0 when semantic embeddings are unconfigured", async () => {
    await seedSearchDocumentsFixtureRaw(ctx.db, "product", 2);
    // No setCfEnv call: no VECTORIZE binding, so semanticEmbeddingsConfigured()
    // is false and the count must degrade to 0 rather than report an
    // unfixable backlog.
    expect(await countUnembeddedEntities(ctx.db)).toBe(0);
  });
});
