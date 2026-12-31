import { entitySchema } from "@cubby/schemas/entity-core";
import type { ProductCategoryId } from "@cubby/schemas/identifiers";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { upsertCookbook } from "~/domains/cookbook/server/repo/cookbook";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import {
  cookbook as cookbookTable,
  image,
  imageDerivative,
  location,
  project,
  shipmentItem,
} from "~/server/db/schema";
import { IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION } from "~/server/entity-kernel/repo/image-media-sql";
import { isDerivedSink } from "~/server/generic/derived/repo/compute";
import { readCapturedWrites } from "~/server/generic/derived/repo/write-capture";
import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { loadSearchProductFamily } from "~/server/generic/search/service/search-product-family.service";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  insertEntityFixtures,
  makeCookbookExtraction,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { productionEmbeddingRefreshPort } from "~/server/workflows/background-tasks/embedding";
import { derivedComputes } from "~/server/workflows/derived-computes";

import {
  countUnembeddedSearchDocuments,
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
  refreshSearchDocument,
  seedSearchDocumentEmbedding,
} from "./search-document";

// A requested source must not compile unrelated entity branches into its SQL.
// Stable source columns and recursive location paths must survive narrowing.
describe("search source selection", () => {
  const ctx = withTestDb();

  it("repairs derived lexical columns when the source fingerprint is unchanged", async () => {
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic search repair" }),
      ctx.actor,
    );
    const refresh = () =>
      refreshSearchDocument(ctx.db, "product", item.entityId);
    await refresh();
    const readLexical = async () => {
      const result = await unwrapDb(ctx.db).execute<{
        normalizedText: string;
        nameTags: string | null;
        sourceHash: string;
        embeddingTextHash: string | null;
      }>(sql`SELECT "normalizedText", "nameTags"::text, "sourceHash", "embeddingTextHash"
        FROM "SearchDocument" WHERE "entityKind" = ${entitySchema.enum.product} AND "entityId" = ${item.entityId}`);
      return result.rows[0];
    };
    const expected = await readLexical();
    expect(expected?.normalizedText).toBe("synthetic search repair");
    expect(expected?.nameTags).toContain("zproductzsynthetic");
    await unwrapDb(ctx.db).execute(sql`UPDATE "SearchDocument"
      SET "normalizedText" = ${"stale"}, "nameTags" = ''::tsvector
      WHERE "entityKind" = ${entitySchema.enum.product} AND "entityId" = ${item.entityId}`);
    expect((await refresh()).status).toBe("upserted");
    expect(await readLexical()).toEqual(expected);
    expect((await refresh()).status).toBe("unchanged");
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
    const overflowHits = await findLexicalSearchCandidates(ctx.db, {
      query: overflowQuery,
      entityKinds: ["product"],
      limit: 5,
    });
    expect(overflowHits.map((hit) => hit.entityId)).toContain(
      overflow.entityId,
    );
  });

  it("ranks body hits before captions and highlights the matching field", async () => {
    const content = [
      {
        name: "Synthetic binder",
        body: "notes: the horse gallops",
        imageText: "",
      },
      {
        name: "Synthetic folder",
        body: "brand: horse galloping",
        imageText: "",
      },
      { name: "Synthetic ledger", body: "paper", imageText: "a horse gallops" },
    ];
    for (const { name, body, imageText } of content) {
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name }),
        ctx.actor,
      );
      const prepared = await prepareSearchDocuments(ctx.db, [
        { entityKind: "product", entityId: product.entityId },
      ]);
      await publishPreparedSearchDocuments(ctx.db, {
        ...prepared,
        entries: prepared.entries.map((entry) => ({
          ...entry,
          body,
          imageText,
        })),
      });
    }
    const query = { query: "gallops", limit: 8 };
    const flat = await findLexicalSearchCandidates(ctx.db, query);
    const grouped = await findGroupedSearchHits(ctx.db, query);
    const scoped = await findGroupedSearchHits(ctx.db, {
      ...query,
      entityKinds: ["product"],
      limit: 1,
    });
    expect(scoped.groups).toHaveLength(1);
    expect(scoped.countsByKind).toEqual({ product: 3 });
    expect(scoped.diagnostics).toMatchObject({
      readPolicy: "strong",
      directCount: 3,
      fuzzyCount: 0,
      candidateCount: 1,
      returnedCount: 1,
    });
    const empty = await findGroupedSearchHits(ctx.db, {
      ...query,
      entityKinds: ["recipe"],
    });
    expect(empty).toMatchObject({
      groups: [],
      countsByKind: {},
      diagnostics: { directCount: 0, fuzzyCount: 0, returnedCount: 0 },
    });
    expect(empty.diagnostics.unindexedCount).toBeUndefined();
    // The Products above are captured but not drained, so a zero-hit answer
    // over them has to say that publication is behind.
    const behind = await findGroupedSearchHits(ctx.db, {
      query: "unmatchedsyntheticword",
      entityKinds: ["product"],
      limit: 8,
    });
    expect(behind.groups).toEqual([]);
    expect(behind.diagnostics.unindexedCount).toBeGreaterThan(0);
    for (const hits of [
      flat,
      grouped.groups.map((group) =>
        group.kind === "product" ? group.bestMatch : group.primary,
      ),
    ]) {
      const byTitle = Object.fromEntries(
        hits.map((hit) => [
          hit.title,
          [hit.matchField, hit.matchReason, hit.matchSnippet, hit.matchTerms],
        ]),
      );
      expect(byTitle).toEqual({
        "Synthetic binder": [
          "body",
          "Body text match",
          "the horse <<gallops>>",
          ["gallops"],
        ],
        "Synthetic folder": [
          "body",
          "Body text match",
          "horse <<galloping>>",
          ["gallops"],
        ],
        "Synthetic ledger": [
          "imageCaption",
          "Photo caption match",
          "horse <<gallops>>",
          ["gallops"],
        ],
      });
      expect(hits[2]?.title).toBe("Synthetic ledger");
      expect(hits[2]?.scores).toMatchObject({
        tier: 4.3,
        textRank: expect.any(Number),
        trigramSimilarity: 0,
      });
    }
  });

  it("quotes the subtitle when the match is there", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic crate" }),
      ctx.actor,
    );
    const prepared = await prepareSearchDocuments(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
    ]);
    await publishPreparedSearchDocuments(ctx.db, {
      ...prepared,
      entries: prepared.entries.map((entry) => ({
        ...entry,
        source: { ...entry.source, subtitle: "Kept near lanterns" },
        body: "notes: painted green",
      })),
    });
    const snippet = async (query: string) =>
      (await findLexicalSearchCandidates(ctx.db, { query, limit: 8 })).map(
        (hit) => [hit.matchField, hit.matchSnippet],
      );
    expect(await snippet("lantern")).toEqual([
      ["body", expect.stringContaining("near <<lanterns>>")],
    ]);
    expect(await snippet("painted")).toEqual([["body", "<<painted>> green"]]);
  });

  it("classifies a hit the same way in flat and grouped search", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Calibrated wrench",
        aliases: ["Torque spanner"],
      }),
      ctx.actor,
    );
    const prepared = await prepareSearchDocuments(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
    ]);
    await publishPreparedSearchDocuments(ctx.db, {
      ...prepared,
      entries: prepared.entries.map((entry) => ({
        ...entry,
        body: "stored beside a lantern",
        imageText: "a turquoise handle",
      })),
    });
    const snippets: Partial<Record<string, string>> = {
      lantern: "stored beside a <<lantern>>",
      lanterns: "stored beside a <<lantern>>",
      turquoise: "<<turquoise>> handle",
    };
    for (const [query, tier, kind, field, reason] of [
      [product.id, 0, "exact", "shortcode", "Exact shortcode match"],
      ["calibrated wrench", 1, "exact", "title", "Exact title match"],
      ["torque spanner", 2, "exact", "alias", "Exact alias match"],
      ["calibrat", 3, "prefix", "title", "Title prefix match"],
      ["torq", 3, "prefix", "alias", "Alias prefix match"],
      ["wrench", 4, "text", "title", "Title text match"],
      ["wrenc", 4.1, "text", "title", "Title text match"],
      ["spanners", 4, "text", "alias", "Alias text match"],
      ["lantern", 4.2, "text", "body", "Body text match"],
      ["lanterns", 4.2, "text", "body", "Body text match"],
      ["turquoise", 4.3, "text", "imageCaption", "Photo caption match"],
      ["calibratd wrench", 5, "fuzzy", "title", "Title typo match"],
    ] as const) {
      const [flat] = await findLexicalSearchCandidates(ctx.db, {
        query,
        limit: 5,
      });
      const [group] = (await findGroupedSearchHits(ctx.db, { query, limit: 5 }))
        .groups;
      const grouped =
        group?.kind === "product" ? group.bestMatch : group?.primary;
      for (const hit of [flat, grouped])
        expect({
          query,
          tier: hit?.scores?.tier,
          matchKind: hit?.matchKind,
          matchField: hit?.matchField,
          matchReason: hit?.matchReason,
          matchTerms: hit?.matchTerms,
          matchSnippet: hit?.matchSnippet,
        }).toEqual({
          query,
          tier,
          matchKind: kind,
          matchField: field,
          matchReason: reason,
          matchTerms: query.toLowerCase().split(/[ -]/u),
          matchSnippet: snippets[query] ?? null,
        });
    }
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

  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());
  const embeddingJobs = () =>
    queue.messages.filter(
      (message) => "kind" in message && message.kind === "embedding_sync",
    ).length;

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
    queue.messages.length = 0;
    try {
      const publish = () =>
        repositoryTransactionDatabase(ctx.db, (tx) =>
          adapter.publish(tx, [first.source.entityId], changed),
        );
      await publish();
      await publish();
      expect(embeddingJobs()).toBe(1);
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

  it("tracks embedding freshness on SearchDocument and schedules singleton embedding.sync", async () => {
    const refs: Parameters<typeof prepareSearchDocuments>[1][number][] = [];
    for (let index = 0; index < 3; index++) {
      const item = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: `Synthetic vector ${index}` }),
        ctx.actor,
      );
      refs.push({ entityKind: "product", entityId: item.entityId });
    }
    const prepared = await prepareSearchDocuments(ctx.db, refs);
    await publishPreparedSearchDocuments(ctx.db, prepared);
    expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(3);

    for (const ref of refs) {
      await seedSearchDocumentEmbedding(ctx.db, ref);
    }
    expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(0);

    const adapter = derivedComputes["search.product"];
    if (!adapter || !isDerivedSink(adapter))
      throw new Error("Expected search sink");
    const configured = vi
      .spyOn(productionEmbeddingRefreshPort, "configured")
      .mockReturnValue(true);
    const publish = (entries: typeof prepared.entries) =>
      repositoryTransactionDatabase(ctx.db, (tx) =>
        adapter.publish(
          tx,
          refs.map((ref) => ref.entityId),
          { entries, missing: [] },
        ),
      );
    queue.messages.length = 0;
    try {
      const first = prepared.entries[0]!;
      // Non-semantic metadata edits (typeHint/subtitle) keep embeddingTextHash unchanged.
      await publish([
        {
          ...first,
          source: { ...first.source, typeHint: "changed-hint" },
        },
      ]);
      expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(0);
      // Semantic body edits change embeddingTextHash so the row becomes pending.
      await publish([{ ...first, body: `${first.body} changed` }]);
      expect(await countUnembeddedSearchDocuments(ctx.db)).toBe(1);
      expect(embeddingJobs()).toBe(1);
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

  it("serves projected grouped search in one SQL query and lazy-loads placements", async () => {
    const bay = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Pantry Shelf" }),
      ctx.actor,
    );
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Passiflora Syrup",
        notes: "Contains distinctive botanical maracuja extract for mocktails.",
      }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: product.id,
        locationId: bay.id,
        placement: "stock",
        amount: { value: 2, unit: "each" },
      },
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "location", bay.entityId);
    await refreshSearchDocument(ctx.db, "product", product.entityId);

    const grouped = await withDatabaseOperationMetrics(async (metrics) => {
      const result = await findGroupedSearchHits(ctx.db, {
        query: "maracuja",
        limit: 12,
      });
      return { result, statements: metrics.queryCount };
    });

    expect(grouped.statements).toBe(1);
    expect(grouped.result.groups).toHaveLength(1);
    const first = grouped.result.groups[0];
    if (first?.kind !== "product") throw new Error("Expected product group");
    expect(first.primary.id).toBe(product.id);
    expect(first.placementCount).toBe(1);
    expect(first.locationPaths).toEqual(["Home › Synthetic Pantry Shelf"]);
    expect(first.placements).toEqual([]);
    expect(first.bestMatch.matchField).toBe("body");
    expect(first.bestMatch.matchSnippet).toContain("<<maracuja>>");

    const family = await loadSearchProductFamily(ctx.db, product.id);
    expect(family.placements).toHaveLength(1);
    expect(family.placements[0]?.locationPath).toBe(
      "Home › Synthetic Pantry Shelf",
    );
  });

  const drainAll = async () => {
    await drainFixtureDerivedWrites(ctx.db);
    queue.messages.length = 0;
  };
  const readCovers = async (ids: readonly string[]) => {
    const { rows } = await unwrapDb(ctx.db).execute<{
      entityKind: string;
      entityId: string;
      coverImageKey: string | null;
    }>(sql`
      SELECT "entityKind", "entityId"::text AS "entityId", "coverImageKey"
      FROM "SearchDocument"
      WHERE "entityId" = ANY(${uuidArrayParam(ids)})
        AND "deletedAt" IS NULL`);
    return new Map(
      rows.map((row) => [
        `${row.entityKind}:${row.entityId}`,
        row.coverImageKey,
      ]),
    );
  };

  it("refreshes borrowed SearchDocument covers on purpose-only product updates and ready cutout derivatives", async () => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Hallway Shelf" }),
      ctx.actor,
    );
    const ingredient = await insertWithShortcode(ctx.db, "ingredient", {
      name: "Synthetic Botanical Wax",
    });
    const tote = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Structured Tote",
        ingredientId: ingredient.shortcode,
      }),
      ctx.actor,
    );
    const entry = await createInventoryFixture(
      ctx.db,
      {
        productId: tote.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    const containerBin = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Tote Bin" }),
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(location)
      .set({ productId: tote.entityId })
      .where(sql`${location.id} = ${containerBin.entityId}::uuid`);
    const expenseRow = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Tote Line",
      cost: 5000n,
      productId: tote.entityId,
      date: "2026-02-01",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    const taskRow = await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic Condition Tote",
      subjectProductId: tote.entityId,
      status: "not_started",
    });
    const cookbook = await upsertCookbook(
      ctx.db,
      {
        name: "Synthetic Leather Care Manual",
        rawJson: makeCookbookExtraction(),
        sourceLabel: "synthetic-care.epub",
      },
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(cookbookTable)
      .set({ productId: tote.entityId })
      .where(sql`${cookbookTable.id} = ${cookbook.entityId}::uuid`);

    const dustBag = await createUploadedImageRecord(ctx.db, {
      key: "uploads/synthetic-dust-bag.jpg",
      filename: "synthetic-dust-bag.jpg",
      contentType: "image/jpeg",
      size: 1024,
      sha256: "a".repeat(64),
    });
    const totePhoto = await createUploadedImageRecord(ctx.db, {
      key: "uploads/synthetic-tote-photo.jpg",
      filename: "synthetic-tote-photo.jpg",
      contentType: "image/jpeg",
      size: 2048,
      sha256: "b".repeat(64),
    });
    await insertEntityAttachments(ctx.db, [
      {
        entityId: tote.entityId,
        imageId: dustBag.id,
        sortOrder: 0,
        purpose: "item",
      },
      {
        entityId: tote.entityId,
        imageId: totePhoto.id,
        sortOrder: 1,
        purpose: "item",
      },
    ]);

    const trackedReferences = [
      ["product", tote.entityId],
      ["inventory", entry.entityId],
      ["ingredient", ingredient.id],
      ["cookbook", cookbook.entityId],
      ["location", containerBin.entityId],
      ["expense", expenseRow.id],
      ["task", taskRow.id],
    ] as const;
    const trackedIds = trackedReferences.map(([, id]) => id);
    await drainAll();
    const initialCovers = await readCovers(trackedIds);
    for (const [kind, id] of trackedReferences)
      expect(initialCovers.get(`${kind}:${id}`)).toBe(dustBag.key);

    // 1. Purpose-only update (no Product scalar change): borrowed covers must follow.
    await updateProduct(
      ctx.db,
      tote.entityId,
      { pendingImagePurposes: { [dustBag.shortcode]: "packaging" } },
      ctx.actor,
    );
    await drainAll();

    const afterPurposeFlip = await readCovers(trackedIds);
    for (const [kind, id] of trackedReferences)
      expect(afterPurposeFlip.get(`${kind}:${id}`)).toBe(totePhoto.key);

    // 2. A newly ready transparent cutout derivative updates cutout-eligible covers
    // with one captured dirty row and one debounced derived_drain wake.
    const cutoutKey = "derivatives/synthetic-tote-cutout.png";
    const [pendingDerivative] = await getDb(ctx.db)
      .insert(imageDerivative)
      .values({
        imageId: totePhoto.id,
        purpose: "transparent",
        sourceContentHash: "b".repeat(64),
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
        status: "pending",
        key: cutoutKey,
      })
      .returning({ id: imageDerivative.id });
    await drainAll();
    expect(
      (await readCovers(trackedIds)).get(`inventory:${entry.entityId}`),
    ).toBe(totePhoto.key);

    await getDb(ctx.db)
      .update(imageDerivative)
      .set({
        status: "ready",
        key: cutoutKey,
        contentType: "image/png",
        sha256: "c".repeat(64),
        width: 512,
        height: 512,
      })
      .where(sql`${imageDerivative.id} = ${pendingDerivative!.id}::uuid`);

    const capturedDerivativeWrites = (
      await readCapturedWrites(ctx.db, 100)
    ).filter((row) => row.table === "ImageDerivative");
    expect(capturedDerivativeWrites).toHaveLength(1);
    expect(
      queue.messages.filter(
        (message) => "kind" in message && message.kind === "derived_drain",
      ),
    ).toHaveLength(1);

    await drainAll();

    const afterCutout = await readCovers(trackedIds);
    expect(afterCutout.get(`product:${tote.entityId}`)).toBe(cutoutKey);
    expect(afterCutout.get(`inventory:${entry.entityId}`)).toBe(cutoutKey);
    expect(afterCutout.get(`ingredient:${ingredient.id}`)).toBe(cutoutKey);
    expect(afterCutout.get(`cookbook:${cookbook.entityId}`)).toBe(cutoutKey);
    // Non-cutout-eligible entities stay on the original key.
    expect(afterCutout.get(`location:${containerBin.entityId}`)).toBe(
      totePhoto.key,
    );
    expect(afterCutout.get(`expense:${expenseRow.id}`)).toBe(totePhoto.key);
    expect(afterCutout.get(`task:${taskRow.id}`)).toBe(totePhoto.key);
  });

  it("refreshes borrowed SearchDocument covers through ShipmentItem, inherited subtasks, Purchase.defaultProjectId, and inherited project tasks on purpose-only flips", async () => {
    const tote = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Inherited Cover Tote" }),
      ctx.actor,
    );
    // 1. Shipment linked only via ShipmentItem (no purchaseId).
    const parcel = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic Parcel Only",
      purpose: "incoming",
    });
    await getDb(ctx.db).insert(shipmentItem).values({
      shipmentId: parcel.id,
      productId: tote.entityId,
    });

    // 2. Child Task inheriting subjectProductId from its parent Task.
    const parentTask = await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic Parent Subject Task",
      subjectProductId: tote.entityId,
      status: "not_started",
    });
    const childTask = await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic Child Inherited Task",
      parentTaskId: parentTask.id,
      status: "not_started",
    });

    // 3. Project borrowing product cover only through Purchase.defaultProjectId.
    const purchaseProject = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic Default Project",
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Leather Goods",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      date: "2026-03-01",
      vendorId: seller.id,
      defaultProjectId: purchaseProject.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Default Project Expense",
      cost: 4200n,
      productId: tote.entityId,
      purchaseId: purchase.id,
      date: "2026-03-01",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });

    // 4. Project borrowing product cover only through a subtask inheriting projectId.
    const taskProject = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic Inherited Task Project",
    });
    const projectParentTask = await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic Project Parent Task",
      projectId: taskProject.id,
      status: "not_started",
    });
    await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic Project Child Subject Task",
      parentTaskId: projectParentTask.id,
      subjectProductId: tote.entityId,
      status: "not_started",
    });

    const dustBag = await createUploadedImageRecord(ctx.db, {
      key: "uploads/synthetic-round3-dust-bag.jpg",
      filename: "synthetic-round3-dust-bag.jpg",
      contentType: "image/jpeg",
      size: 1024,
      sha256: "d".repeat(64),
    });
    const totePhoto = await createUploadedImageRecord(ctx.db, {
      key: "uploads/synthetic-round3-tote.jpg",
      filename: "synthetic-round3-tote.jpg",
      contentType: "image/jpeg",
      size: 2048,
      sha256: "e".repeat(64),
    });
    await insertEntityAttachments(ctx.db, [
      {
        entityId: tote.entityId,
        imageId: dustBag.id,
        sortOrder: 0,
        purpose: "item",
      },
      {
        entityId: tote.entityId,
        imageId: totePhoto.id,
        sortOrder: 1,
        purpose: "item",
      },
    ]);

    const trackedReferences = [
      ["shipment", parcel.id],
      ["task", childTask.id],
      ["project", purchaseProject.id],
      ["project", taskProject.id],
    ] as const;
    const trackedIds = trackedReferences.map(([, id]) => id);
    await drainAll();
    const beforeFlip = await readCovers(trackedIds);
    for (const [kind, id] of trackedReferences)
      expect(beforeFlip.get(`${kind}:${id}`)).toBe(dustBag.key);

    // Purpose-only update: every borrowed path above must refresh to totePhoto.key.
    await updateProduct(
      ctx.db,
      tote.entityId,
      { pendingImagePurposes: { [dustBag.shortcode]: "packaging" } },
      ctx.actor,
    );
    await drainAll();

    const afterFlip = await readCovers(trackedIds);
    for (const [kind, id] of trackedReferences)
      expect(afterFlip.get(`${kind}:${id}`)).toBe(totePhoto.key);
  });

  it("refreshes the household Project cover when a food item photo goes missing and comes back", async () => {
    const [household] = await insertEntityFixtures(ctx.db, project, "project", [
      { shortcode: "PRJ-HSHD", name: "Synthetic household" },
    ]);
    const food = await unwrapDb(ctx.db).execute<{ id: ProductCategoryId }>(
      sql`SELECT id FROM "ProductCategory" WHERE feature = ${productCategoryFeature.enum.food} AND "deletedAt" IS NULL LIMIT 1`,
    );
    const oats = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic oats",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic mill"),
      categoryId: food.rows[0]!.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic oats line",
      cost: 100n,
      productId: oats.id,
      date: "2026-03-01",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    const photo = (name: string, sha: string) =>
      createUploadedImageRecord(ctx.db, {
        key: `uploads/synthetic-${name}.jpg`,
        filename: `synthetic-${name}.jpg`,
        contentType: "image/jpeg",
        size: 1024,
        sha256: sha.repeat(64),
      });
    const box = await photo("oats-box", "1");
    const item = await photo("oats", "2");
    await insertEntityAttachments(ctx.db, [
      { entityId: oats.id, imageId: box.id, purpose: "packaging" },
      { entityId: oats.id, imageId: item.id, sortOrder: 1, purpose: "item" },
    ]);
    const cover = async () => {
      await drainFixtureDerivedWrites(ctx.db);
      const { rows } = await unwrapDb(ctx.db).execute<{ key: string | null }>(
        sql`SELECT "coverImageKey" AS key FROM "SearchDocument"
          WHERE "entityKind" = ${entitySchema.enum.project} AND "entityId" = ${household!.id} AND "deletedAt" IS NULL`,
      );
      return rows[0]?.key;
    };
    const setStorage = (status: "missing" | "available") =>
      getDb(ctx.db)
        .update(image)
        .set({ storageStatus: status })
        .where(eq(image.id, item.id));

    expect(await cover()).toBe(item.key);
    await setStorage("missing");
    expect(await cover()).toBe(box.key);
    await setStorage("available");
    expect(await cover()).toBe(item.key);
  });
});
