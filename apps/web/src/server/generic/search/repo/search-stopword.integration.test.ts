import { and, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { product } from "~/server/db/schema";
import {
  lexicalEligibility,
  lexicalRelevance,
} from "~/server/generic/search/repo/search-lexical";
import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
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
  const flat = async (query: string) =>
    (await findLexicalSearchCandidates(ctx.db, input(query)))
      .map((hit) => hit.title)
      .sort();
  const grouped = async (query: string) =>
    (await findGroupedSearchHits(ctx.db, input(query))).groups
      .map((group) =>
        group.kind === "product" ? group.bestMatch.title : group.primary.title,
      )
      .sort();
  const listed = async (query: string) =>
    (
      await unwrapDb(ctx.db)
        .select({ name: product.name })
        .from(product)
        .where(
          and(
            notDeleted(product),
            lexicalEligibility("product", product.id, query),
          ),
        )
        .orderBy(lexicalRelevance("product", product.id, query))
    )
      .map((row) => row.name)
      .sort();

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
    // "Wool blanket" holds its words in two fields. With two content words the
    // apron is an ordinary trigram neighbour of either query.
    ["wool the loom", branded],
    ["the loom blan", branded],
    // "t" is a stopword, so English stemming never sees the plural.
    ["t shirt", ["Heather grey relaxed crew neck T-shirt"]],
    ["t shirts", ["Heather grey relaxed crew neck T-shirt"]],
    ["the berry", ["Basket for the berry patch", "Crate of the berries"]],
    ["the berries", ["Basket for the berry patch", "Crate of the berries"]],
  ])("%s agrees across search and lists", async (query, expected) => {
    const sorted = [...expected].sort();
    expect(await flat(query)).toEqual(sorted);
    expect(await grouped(query)).toEqual(sorted);
    expect(await listed(query)).toEqual(sorted);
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

  it("labels notes and captions by the field holding the phrase", async () => {
    await index([
      { name: "Shelf", body: "Stored beside the\nloom" },
      // The body ends with the stopword, so only the caption has the phrase.
      { name: "Poster", body: "Pinned by the", imageText: "beside the loom" },
    ]);
    for (const search of [
      async () => await findLexicalSearchCandidates(ctx.db, input("the loom")),
      async () =>
        (await findGroupedSearchHits(ctx.db, input("the loom"))).groups.map(
          (group) =>
            group.kind === "product" ? group.bestMatch : group.primary,
        ),
    ]) {
      const fields = Object.fromEntries(
        (await search()).map((hit) => [hit.title, hit.matchField]),
      );
      expect(fields).toMatchObject({ Shelf: "body", Poster: "imageCaption" });
    }
  });

  it.each(["-", "&", "!?"])("runs %j, which has no terms", async (query) => {
    for (const search of [flat, grouped, listed])
      await expect(search(query)).resolves.toBeInstanceOf(Array);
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
