import { and, sql } from "drizzle-orm";
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { insertInventoryEntry } from "~/domains/inventory/server/repo/crud";
import { readInventoryShelf } from "~/domains/inventory/server/repo/inventory-shelf-read";
import {
  editInventoryShelf,
  undoInventoryShelf,
} from "~/domains/inventory/server/repo/inventory-shelf-write";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { product } from "~/server/db/schema";
import {
  lexicalMatchSql,
  lexicalRankSql,
} from "~/server/generic/search/repo/search-lexical";
import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  listInventoryFixture,
  listProductsFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
  refreshSearchDocument,
} from "./search-document";

// English full text drops stopwords, so a brand such as "The Loom" must not
// collapse into every record that mentions a loom.
describe("search with stopwords in a name", () => {
  const ctx = withTestDb();

  type SyntheticRecord = {
    name: string;
    brand?: string;
    notes?: string;
    model?: string;
    aliases?: string[];
    body?: string;
    imageText?: string;
  };
  const records: SyntheticRecord[] = [
    { name: "Wool blanket", brand: "The Loom" },
    { name: "The Loom apron" },
    { name: "Peg board", notes: "Two looms of small studs near the buckle" },
    { name: "Wall hook", imageText: "looms beside the door" },
    { name: "Looms" },
    { name: "Blue tarp" },
    { name: "Belt with silver buckle" },
    { name: "Down puffer jacket" },
    { name: "The Who poster" },
    // Stored vectors concatenate each field's two halves and then the fields,
    // so these put a stopword next to a word it is nowhere near.
    { name: "Seed tray", body: "Looms of studs near the" },
    { name: "Quilt", body: "Jacket is filled with down" },
    { name: "Spare pegs", aliases: ["Peg for the", "Loom parts"] },
    { name: "Rack", body: "Hung by the", imageText: "loom" },
    // Both words are name fields' own, in different fields.
    { name: "The coat", model: "Loom" },
    { name: "Heather grey relaxed crew neck T-shirt" },
    { name: "Heather grey relaxed crew neck shirt" },
    { name: "Basket for the berry patch" },
    { name: "Crate of the berries" },
    { name: "Berry bowl" },
    { name: "Synthetic wool cardigan", brand: "Q.Wren" },
    { name: "Synthetic cotton cardigan", brand: "Q Wren Studio" },
    { name: "Synthetic linen cardigan", brand: "QWren Sport" },
    { name: "Synthetic crew cardigan", brand: "Quinton" },
  ];
  const branded = ["Wool blanket", "The Loom apron"];

  const index = async (added: readonly SyntheticRecord[]) => {
    for (const { brand, body, imageText, ...fields } of added) {
      const item = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          ...fields,
          brandId: brand ? await findOrCreateVendor(ctx.db, brand) : undefined,
        }),
        ctx.actor,
      );
      const prepared = await prepareSearchDocuments(ctx.db, [
        { entityKind: "product", entityId: item.entityId },
      ]);
      await publishPreparedSearchDocuments(ctx.db, {
        ...prepared,
        entries: prepared.entries.map((entry) => ({
          ...entry,
          body: body ?? entry.body,
          imageText: imageText ?? entry.imageText,
        })),
      });
    }
  };
  beforeEach(() => index(records));

  const input = (query: string) => ({
    query,
    entityKinds: ["product" as const],
    limit: 20,
  });
  const flatHits = (query: string) =>
    findLexicalSearchCandidates(ctx.db, input(query));
  const groupedHits = async (query: string) =>
    (await findGroupedSearchHits(ctx.db, input(query))).groups.map((group) =>
      group.kind === "product" ? group.bestMatch : group.primary,
    );
  const flat = async (query: string) =>
    (await flatHits(query)).map((hit) => hit.title).sort();
  const grouped = async (query: string) =>
    (await groupedHits(query)).map((hit) => hit.title).sort();
  const listed = async (query: string) =>
    (
      await unwrapDb(ctx.db)
        .select({ name: product.name })
        .from(product)
        .where(
          and(
            notDeleted(product),
            lexicalMatchSql("product", product.id, query),
          ),
        )
        .orderBy(lexicalRankSql("product", product.id, query))
    ).map((row) => row.name);

  it("finds maker spellings, colors and garment types in global search and both lists", async () => {
    const name = "Synthetic canvas shell";
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name,
        brandId: await findOrCreateVendor(ctx.db, "Q.Wren"),
        color: "Synthetic ultramarine",
        colorFamily: "Blue",
        secondaryColorFamily: "Gray",
        garmentType: "Jacket",
      }),
      ctx.actor,
    );
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic storage" }),
      ctx.actor,
    );
    const entry = await createInventoryFixture(
      ctx.db,
      {
        productId: item.id,
        locationId: location.id,
        placement: "stock",
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", item.entityId);
    await refreshSearchDocument(ctx.db, "inventory", entry.entityId);
    for (const query of [
      "q.wren",
      "q wren",
      "qwren",
      "q w",
      "q.wren shell",
      "q wren shell",
      "qwren shell",
      "ultramarine canvas",
      "blue outerwear",
      "gray outerwear",
      "jacket",
      "outerwear",
    ]) {
      const hits = await findLexicalSearchCandidates(ctx.db, {
        query,
        limit: 20,
      });
      expect(
        hits
          .filter((hit) => hit.matchKind !== "fuzzy")
          .map((hit) => hit.entityId),
      ).toEqual(expect.arrayContaining([item.entityId, entry.entityId]));

      const filters = { ids: [item.id], searchQuery: query };
      const products = await listProductsFixture(ctx.db, filters);
      expect(products.data.map((row) => row.name)).toContain(name);

      const inventory = await listInventoryFixture(ctx.db, {
        searchQuery: query,
      });
      expect(inventory.data.map((row) => row.id)).toContain(entry.id);
    }
  });

  it.each([
    // The notes, the caption and the title "Looms" say "loom" without "the".
    ["the loom", branded],
    ["The  LOOM!", branded],
    ["the lo", branded],
    // A typo still reaches a title that holds the stopword.
    ["the lom", ["The Loom apron"]],
    ["blue tarp", ["Blue tarp"]],
    ["the blue tarp", ["Blue tarp"]],
    ["belt with buckle", ["Belt with silver buckle"]],
    ["belt with buc", ["Belt with silver buckle"]],
    // "down" is an English stopword and also a jacket filling.
    ["down jacket", ["Down puffer jacket"]],
    ["the who", ["The Who poster"]],
    // Two other words are left, so the stopword is dropped and each word may be
    // in its own field.
    ["wool the loom", ["Wool blanket"]],
    ["the loom blan", ["Wool blanket"]],
    // "t" is a stopword, so English stemming never sees the plural.
    ["t shirt", ["Heather grey relaxed crew neck T-shirt"]],
    ["t shirts", ["Heather grey relaxed crew neck T-shirt"]],
    ["the berry", ["Basket for the berry patch", "Crate of the berries"]],
    ["the berries", ["Basket for the berry patch", "Crate of the berries"]],
  ])("%s agrees across search and lists", async (query, expected) => {
    const sorted = [...expected].sort();
    expect(await flat(query)).toEqual(sorted);
    expect(await grouped(query)).toEqual(sorted);
    expect((await listed(query)).sort()).toEqual(sorted);
  });

  it.each([
    "qwren synthetic cardigan",
    "q.wren synthetic cardigan",
    "q wren synthetic cardigan",
    "synthetic q wren cardigan",
  ])("finds only the maker's cardigans for %s", async (query) => {
    const makerMatches = [
      "Synthetic cotton cardigan",
      "Synthetic linen cardigan",
      "Synthetic wool cardigan",
    ];
    for (const search of [flat, grouped, listed])
      expect((await search(query)).sort()).toEqual(makerMatches);
  });

  it("still matches a half-typed stopword", async () => {
    expect(await flat("the")).toEqual(
      expect.arrayContaining(["The Loom apron", "The Who poster"]),
    );
  });

  it("leaves a query without stopwords matching notes and captions", async () => {
    expect(await flat("loom")).toEqual([
      "Looms",
      "Peg board",
      "Rack",
      "Seed tray",
      "Spare pegs",
      "The Loom apron",
      "The coat",
      "Wall hook",
      "Wool blanket",
    ]);
  });

  it.each(["loom", "the loom", "wool", "cardigan", "blankt"])(
    "lists rows in global search order for %s",
    async (query) => {
      const ranked = (await flatHits(query)).map((hit) => hit.title);
      expect(ranked.length).toBeGreaterThan(0);
      expect(await listed(query)).toEqual(ranked);
    },
  );

  it("names the field that matched", async () => {
    const reasons = async (query: string) =>
      Object.fromEntries(
        (await findLexicalSearchCandidates(ctx.db, input(query))).map((hit) => [
          hit.title,
          [hit.matchField, hit.matchReason],
        ]),
      );
    expect(await reasons("the loom")).toEqual({
      "The Loom apron": ["title", "Title prefix match"],
      "Wool blanket": ["keyword", "Exact identifier match"],
    });
    expect(await reasons("down jacket")).toEqual({
      "Down puffer jacket": ["title", "Title text match"],
    });
  });

  it("matches notes and captions where the words sit together", async () => {
    await index([
      { name: "Shelf", body: "Stored beside the\nloom" },
      // The body ends with the stopword, so only the caption has the phrase.
      { name: "Poster", body: "Pinned by the", imageText: "beside the loom" },
      { name: "Hamper", body: "brand: Notes on the\nkind: Loom" },
    ]);
    const found = [...branded, "Poster", "Shelf"].sort();
    expect((await listed("the loom")).sort()).toEqual(found);
    for (const search of [flatHits, groupedHits]) {
      const hits = await search("the loom");
      expect(hits.map((hit) => hit.title).sort()).toEqual(found);
      expect(
        Object.fromEntries(
          hits.map((hit) => [hit.title, [hit.matchField, hit.matchSnippet]]),
        ),
      ).toMatchObject({
        Shelf: ["body", "Stored beside the <<loom>>"],
        Poster: ["imageCaption", "beside the <<loom>>"],
      });
    }
  });

  it.each(["-", "&", "!?"])("finds nothing for %j", async (query) => {
    for (const search of [flat, grouped, listed])
      expect(await search(query)).toEqual([]);
  });

  it("matches letters whose lowercase differs between languages", async () => {
    await index([{ name: "İstanbul tea glass", notes: "From İZMİR" }]);
    for (const query of ["İstanbul", "istanbul", "İSTANBUL TEA", "İzmir"])
      for (const search of [flat, grouped, listed])
        expect([query, await search(query)]).toEqual([
          query,
          ["İstanbul tea glass"],
        ]);
  });

  it("treats query punctuation as text, not tsquery syntax", async () => {
    for (const query of ["the & | ! :* ( loom", "the' <-> 'loom\\"]) {
      await expect(flat(query)).resolves.toBeInstanceOf(Array);
    }
    const stored = await unwrapDb(ctx.db).execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM "SearchDocument" WHERE ${notDeleted("SearchDocument")}`,
    );
    expect(Number(stored.rows[0]?.count)).toBeGreaterThanOrEqual(
      records.length,
    );
  });
});

describe("apparel colorway search", () => {
  const ctx = withTestDb();

  it("uses corrected and cleared colors in Product and Inventory search", async () => {
    const [member, location, item] = await Promise.all([
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic viewer",
        kind: "member",
        userId: ctx.actor.userId,
      }),
      createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic closet" }),
        ctx.actor,
      ),
      createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: "Synthetic canvas shell",
          categoryId: taxonomyId("apparel"),
          color: "Navy",
          garmentType: "Jacket",
        }),
        ctx.actor,
      ),
    ]);
    const entry = await withTransactionDatabase(ctx.db, (db) =>
      insertInventoryEntry(
        db,
        {
          productId: item.entityId,
          locationId: location.entityId,
          placement: "stock",
          amount: { value: 1, unit: "each" },
          ownershipMode: "explicit",
          ownerLedgerPartyId: member.id,
        },
        ctx.actor,
      ),
    );
    const refs = [
      { entityKind: "product", entityId: item.entityId },
      { entityKind: "inventory", entityId: entry.id },
    ] as const;
    const targetIds: string[] = refs.map((ref) => ref.entityId).sort();
    const refresh = () => drainFixtureDerivedWrites(ctx.db);
    const hits = async (query: string) =>
      (await findLexicalSearchCandidates(ctx.db, { query, limit: 20 }))
        .filter((hit) => targetIds.includes(hit.entityId))
        .map((hit) => hit.entityId)
        .sort();
    const readItem = async () => {
      const [visible] = (
        await readInventoryShelf(ctx.db, ctx.actor, {
          scope: "me",
          inventoryId: entry.shortcode,
        })
      ).items;
      if (!visible) throw new Error("The synthetic garment disappeared.");
      return visible;
    };

    await refresh();
    expect(await hits("navy")).toEqual(targetIds);

    const corrected = await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: entry.shortcode,
      version: (await readItem()).version,
      requestId: crypto.randomUUID(),
      change: { kind: "correction", colorFamily: "Black" },
    });
    await refresh();
    expect(await hits("navy")).toEqual([]);
    expect(await hits("black")).toEqual(targetIds);

    await undoInventoryShelf(ctx.db, ctx.actor, {
      undoToken: corrected.undoToken,
      requestId: crypto.randomUUID(),
    });
    await refresh();
    expect(await hits("navy")).toEqual(targetIds);

    const cleared = await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: entry.shortcode,
      version: (await readItem()).version,
      requestId: crypto.randomUUID(),
      change: { kind: "correction", clear: ["colorFamily"] },
    });
    await refresh();
    expect(await hits("navy")).toEqual([]);
    expect(await hits("outerwear")).toEqual(targetIds);
    expect(await readItem()).toMatchObject({
      colorway: "Navy",
      colorFamily: null,
      secondaryColorFamily: null,
    });

    await undoInventoryShelf(ctx.db, ctx.actor, {
      undoToken: cleared.undoToken,
      requestId: crypto.randomUUID(),
    });
    await refresh();
    expect(await hits("navy")).toEqual(targetIds);

    await updateProduct(
      ctx.db,
      item.entityId,
      { color: "Navy / White" },
      ctx.actor,
    );
    await refresh();
    expect(await hits("white")).toEqual(targetIds);
    await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: entry.shortcode,
      version: (await readItem()).version,
      requestId: crypto.randomUUID(),
      change: { kind: "correction", clear: ["secondaryColorFamily"] },
    });
    await refresh();
    expect(await hits("white")).toEqual([]);
    expect(await hits("navy")).toEqual(targetIds);
  });
});
