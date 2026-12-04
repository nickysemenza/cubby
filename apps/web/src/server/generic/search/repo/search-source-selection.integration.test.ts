import { embeddingArtifactState } from "@cubby/schemas/derived-refresh";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { normalizeSearchText } from "~/lib/search-normalization";
import { TEXT_WHITESPACE } from "~/lib/text-whitespace";
import { normalizeSearchTextSql } from "~/server/db/computed/search-normalization";
import { unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import { isDerivedSink } from "~/server/generic/derived/repo/compute";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import { buildPrefixTsQuery } from "~/server/generic/search/repo/search-lexical";
import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";
import { productionEmbeddingRefreshPort } from "~/server/workflows/background-tasks/embedding";
import { derivedComputes } from "~/server/workflows/derived-computes";

import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
  refreshSearchDocument,
  searchCoverageIncomplete,
} from "./search-document";

// A requested source must not compile unrelated entity branches into its SQL.
// Stable source columns and recursive location paths must survive narrowing.
describe("search source selection", () => {
  const ctx = withTestDb();

  // #3327: coverage is unconfirmed per candidate kind, not while any search
  // work anywhere is pending.
  it("confirms coverage for a kind unless that kind's search documents are pending", async () => {
    const config = getSemanticEmbeddingConfig();
    expect(await searchCoverageIncomplete(ctx.db, config, ["product"])).toBe(
      false,
    );
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic uncovered source" }),
      ctx.actor,
    );
    expect(await searchCoverageIncomplete(ctx.db, config, ["product"])).toBe(
      true,
    );
    // Retained tickets do not establish coverage; an eligible source still needs its embedding.
    await refreshSearchDocument(ctx.db, "product", product.entityId);
    expect(await searchCoverageIncomplete(ctx.db, config, ["product"])).toBe(
      true,
    );
  });

  it("indexes a document whose body exceeds the full-text size limit", async () => {
    // Distinct synthetic tokens: a tsvector over this whole body is ~2 MB.
    const notes = Array.from(
      { length: 180_000 },
      (_, index) => `token${index.toString(36)}`,
    ).join(" ");
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic oversized notes",
        notes,
        aliases: [
          `Synthetic long identifier ${"x".repeat(120_000)}`,
          "O'Reilly grinder",
          "CAFÉ spare part",
          "Synthetic under_score",
          "Synthetic slash\\part",
        ],
      }),
      ctx.actor,
    );
    const result = await refreshSearchDocument(
      ctx.db,
      "product",
      item.entityId,
    );
    expect(result.status).not.toBe("missing");
    const stored = await unwrapDb(ctx.db).execute<{ length: number }>(sql`
      SELECT length(body) AS length FROM "SearchDocument"
       WHERE "entityId" = ${item.entityId}::uuid`);
    expect(Number(stored.rows[0]?.length)).toBeGreaterThan(1_000_000);
    for (const query of [
      `Synthetic long identifier ${"x".repeat(70)}`,
      "O'Reilly",
      "café spare",
      "Synthetic under_",
      "Synthetic slash\\",
    ]) {
      const hits = await findLexicalSearchCandidates(ctx.db, {
        query,
        entityKinds: ["product"],
        limit: 5,
      });
      expect(hits.map((hit) => hit.entityId)).toContain(item.entityId);
    }
    const overflow = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic many aliases",
        aliases: [
          "Overflow.example.needle",
          ...Array.from(
            { length: 1025 },
            (_, index) => `Distinct alias ${index}`,
          ),
        ],
      }),
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", overflow.entityId);
    const overflowQuery = "overflow.example";
    const overflowState = await unwrapDb(ctx.db).execute(
      sql`
      SELECT search_name_prefixes(aliases || keywords) IS NULL AS overflow,
        "searchVector" @@ to_tsquery('simple', ${buildPrefixTsQuery(overflowQuery)}) AS "fullTextMatch"
      FROM "SearchDocument" WHERE "entityId" = ${overflow.entityId}::uuid`,
      "objects",
    );
    expect(overflowState[0]).toMatchObject({
      overflow: true,
      fullTextMatch: false,
    });
    const overflowHits = await findLexicalSearchCandidates(ctx.db, {
      query: overflowQuery,
      entityKinds: ["product"],
      limit: 5,
    });
    expect(overflowHits.map((hit) => hit.entityId)).toContain(
      overflow.entityId,
    );
  });

  it("typo-matches names but never identifier-like queries", async () => {
    // Short documents, so one wrong character stays above the trigram threshold.
    const indexed = async (name: string) => {
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name }),
        ctx.actor,
      );
      await refreshSearchDocument(ctx.db, "product", product.entityId);
      return product.entityId;
    };
    const coded = await indexed("SYN4400118822");
    const named = await indexed("Calibrated wrench");
    const found = async (query: string) =>
      (
        await findLexicalSearchCandidates(ctx.db, {
          query,
          entityKinds: ["product"],
          limit: 5,
        })
      ).map((hit) => hit.entityId);
    expect(await found("syn44001188")).toEqual([coded]);
    expect(await found("syn4400118823")).toEqual([]);
    expect(await found("calibratd wrench")).toEqual([named]);
  });

  it("normalizes document text and query input with the same recipe", async () => {
    for (const text of [
      "",
      TEXT_WHITESPACE,
      `${TEXT_WHITESPACE}Blue\t\nTARP${TEXT_WHITESPACE}`,
      "CAFÉ\u00a0KIT",
      "a\u200bb",
    ]) {
      const result = await unwrapDb(ctx.db).execute<{ normalized: string }>(sql`
        SELECT ${normalizeSearchTextSql(sql`${text}::text`)} AS normalized
      `);
      expect(result.rows[0]?.normalized).toBe(normalizeSearchText(text));
    }
  });

  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());

  it("prepares a Product search document", async () => {
    const subject = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic source gauge" }),
      ctx.actor,
    );
    const prepared = await prepareSearchDocuments(ctx.db, [
      { entityKind: "product", entityId: subject.entityId },
    ]);
    expect(
      prepared.entries.map((entry) => ({
        id: entry.source.entityId,
        title: entry.source.title,
      })),
    ).toEqual([{ id: subject.entityId, title: "Synthetic source gauge" }]);
    expect(prepared.missing).toEqual([]);
    await publishPreparedSearchDocuments(ctx.db, prepared);
    const [group] = await findGroupedSearchHits(ctx.db, {
      query: subject.id,
      limit: 1,
    });
    expect(group?.primary.fieldFacts).toEqual(
      prepared.entries[0]?.source.fieldFacts,
    );
    expect(JSON.stringify(group?.primary.fieldFacts)).toContain("TEST-123");
  });

  it("publishes, removes and retains a search page", async () => {
    const refs: Parameters<typeof prepareSearchDocuments>[1][number][] = [];
    for (let index = 0; index < 8; index++) {
      const item = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: `Synthetic publication ${index}` }),
        ctx.actor,
      );
      refs.push({ entityKind: "product", entityId: item.entityId });
    }
    const prepared = await prepareSearchDocuments(ctx.db, refs);
    await publishPreparedSearchDocuments(ctx.db, {
      entries: prepared.entries.slice(0, 1),
      missing: [],
    });
    const page = await publishPreparedSearchDocuments(ctx.db, prepared);
    expect(page).toHaveLength(8);
    expect(page.filter((row) => row.status === "upserted")).toHaveLength(7);
    expect(page.filter((row) => row.status === "unchanged")).toHaveLength(1);
    const stored = await unwrapDb(ctx.db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM "SearchDocument"
       WHERE "entityId" = ANY(${uuidArrayParam(refs.map((ref) => ref.entityId))})
         AND "deletedAt" IS NULL`);
    expect(stored.rows[0]?.count).toBe(8);
    const first = prepared.entries[0];
    if (!first) throw new Error("Expected synthetic prepared document");
    const adapter = derivedComputes["search.product"];
    if (!adapter || !isDerivedSink(adapter))
      throw new Error("Expected search sink");
    const changed = {
      entries: [{ ...first, body: "Synthetic changed embedding text" }],
      missing: [],
    };
    const configured = vi
      .spyOn(productionEmbeddingRefreshPort, "configured")
      .mockReturnValue(true);
    try {
      const publish = () =>
        repositoryTransactionDatabase(ctx.db, (tx) =>
          adapter.publish(tx, [first.source.entityId], changed),
        );
      await publish();
      await publish();
      const passes = await unwrapDb(ctx.db).execute(
        sql`SELECT count(*)::int AS n FROM "Pass" WHERE name='vectorize.sync' AND cursor->>'entityId'=${first.source.entityId}`,
        "objects",
      );
      expect(passes).toEqual([{ n: 1 }]);
    } finally {
      configured.mockRestore();
    }
    await publishPreparedSearchDocuments(ctx.db, prepared);
    const ordered = [...prepared.entries].sort((a, b) =>
      a.source.entityId.localeCompare(b.source.entityId),
    );
    const missing = ordered
      .filter((_, index) => index % 2 === 0)
      .map((entry) => entry.source);
    const retained = ordered.filter((_, index) => index % 2 !== 0);
    const mixed = await publishPreparedSearchDocuments(ctx.db, {
      entries: retained,
      missing,
    });
    expect(mixed.filter((row) => row.status === "missing")).toHaveLength(4);
    expect(mixed.filter((row) => row.status === "unchanged")).toHaveLength(4);
    const removed = await unwrapDb(ctx.db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM "SearchDocument"
       WHERE "entityId" = ANY(${uuidArrayParam(missing.map((ref) => ref.entityId))})
         AND "deletedAt" IS NOT NULL`);
    expect(removed.rows[0]?.count).toBe(4);
    await publishPreparedSearchDocuments(ctx.db, { entries: [], missing });
    const history = await unwrapDb(ctx.db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM "SearchDocument"
      WHERE "entityId" = ANY(${uuidArrayParam(refs.map((ref) => ref.entityId))})`);
    expect(history.rows[0]?.count).toBe(8);
    await publishPreparedSearchDocuments(ctx.db, prepared);
    // Opposing live/missing sets must still acquire publication locks in the
    // same order, including when one publisher starts with reversed input.
    const competing = await Promise.all([
      publishPreparedSearchDocuments(ctx.db, { entries: retained, missing }),
      publishPreparedSearchDocuments(ctx.db, {
        entries: ordered.filter((_, index) => index % 2 === 0).reverse(),
        missing: retained.map((entry) => entry.source).reverse(),
      }),
    ]);
    expect(competing.map((results) => results.length)).toEqual([8, 8]);
  });

  it("admits only search documents that need a vector", async () => {
    const refs: Parameters<typeof prepareSearchDocuments>[1][number][] = [];
    for (let index = 0; index < 4; index++) {
      const item = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: `Synthetic vector ${index}` }),
        ctx.actor,
      );
      refs.push({ entityKind: "product", entityId: item.entityId });
    }
    const prepared = await prepareSearchDocuments(ctx.db, refs);
    await publishPreparedSearchDocuments(ctx.db, prepared);
    const config = getSemanticEmbeddingConfig();
    for (const entry of prepared.entries) {
      await unwrapDb(ctx.db).execute(
        sql`INSERT INTO "EntityEmbedding" ("entityId", "entityKind", "embeddingText", "embeddingHash", "artifactHash", "vectorHash", provider, model, dimensions, "artifactState", "observedAt", "indexedAt") VALUES (${entry.source.entityId}::uuid, ${entry.source.entityKind}, ${normalizeSearchText(entry.body)}, 'synthetic-prior-hash', 'synthetic-prior-hash', 'synthetic', ${config.provider}, ${config.model}, ${config.dimensions}, ${embeddingArtifactState.enum.selected}, now(), now())`,
      );
    }
    const adapter = derivedComputes["search.product"];
    if (!adapter || !isDerivedSink(adapter))
      throw new Error("Expected search sink");
    const configured = vi
      .spyOn(productionEmbeddingRefreshPort, "configured")
      .mockReturnValue(true);
    const publish = (
      entries: typeof prepared.entries,
      followUpLimit?: number,
    ) =>
      repositoryTransactionDatabase(ctx.db, (tx) =>
        adapter.publish(
          tx,
          refs.map((ref) => ref.entityId),
          { entries, missing: [] },
          followUpLimit,
        ),
      );
    const count = async () =>
      (
        await unwrapDb(ctx.db).execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM "Pass" WHERE name='vectorize.sync' AND (cursor->>'entityId')::uuid = ANY(${uuidArrayParam(refs.map((ref) => ref.entityId))})`,
        )
      ).rows[0]?.n;
    try {
      await publish(prepared.entries);
      await publish(prepared.entries);
      expect(await count()).toBe(0);
      const first = prepared.entries[0]!;
      await publish([
        {
          ...first,
          source: { ...first.source, title: `${first.source.title} metadata` },
        },
      ]);
      expect(await count()).toBe(0);
      configured.mockReturnValue(false);
      await publish([{ ...first, body: `${first.body} changed` }]);
      expect(await count()).toBe(0);
      configured.mockReturnValue(true);
      await publish([{ ...first, body: `${first.body} changed` }]);
      expect(await count()).toBe(1);
      const unindexed = prepared.entries
        .slice(1)
        .map((entry) => entry.source.entityId);
      await unwrapDb(ctx.db).execute(
        sql`DELETE FROM "EntityEmbedding" WHERE "entityId" = ANY(${uuidArrayParam(unindexed)})`,
      );
      await publish(prepared.entries.slice(1), 0);
      expect(await count()).toBe(1);
      await publish(prepared.entries.slice(1), 1);
      expect(await count()).toBe(2);
      await publish(prepared.entries.slice(1), 1);
      expect(await count()).toBe(3);
    } finally {
      configured.mockRestore();
    }
  });

  it("retains source columns and deduplicates mixed requested records", async () => {
    const subject = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic source gauge" }),
      ctx.actor,
    );
    const place = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic source bay" }),
      ctx.actor,
    );
    const refs: Parameters<typeof prepareSearchDocuments>[1] = [
      { entityKind: "product", entityId: subject.entityId },
      { entityKind: "location", entityId: place.entityId },
      { entityKind: "product", entityId: subject.entityId },
    ];
    const prepared = await prepareSearchDocuments(ctx.db, refs);
    expect(
      prepared.entries.map((entry) => ({
        kind: entry.source.entityKind,
        title: entry.source.title,
      })),
    ).toEqual([
      { kind: "product", title: "Synthetic source gauge" },
      { kind: "location", title: "Synthetic source bay" },
    ]);
    expect(prepared.missing).toEqual([]);
  });
});
