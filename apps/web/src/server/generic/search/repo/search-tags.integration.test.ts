import { sql } from "drizzle-orm";
import { refreshSearchTags } from "tooling/db/search-tags-refresh";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
  refreshSearchDocument,
} from "./search-document";
import { SEARCH_STOPWORDS } from "./search-tags";

const ctx = withTestDb();

const indexed = async () => {
  const product = await createProductIdentityFixture(
    ctx.db,
    makeProductInput({
      name: "USB-C crème T-shirts",
      aliases: ["SYN-4400.118822-LONGCODE", "the loom"],
      notes: "Shirts stored beside the lanterns",
    }),
    ctx.actor,
  );
  await refreshSearchDocument(ctx.db, "product", product.entityId);
  return product.entityId;
};
const stored = async (id: string) =>
  (
    await getDb(ctx.db).execute<{ name: string; note: string }>(sql`
      SELECT "nameTags"::text AS name, "noteTags"::text AS note
      FROM "SearchDocument" WHERE "entityId" = ${id}::uuid`)
  ).rows[0];

it("tags word starts, whole words and notes with the kind", async () => {
  const id = await indexed();
  const has = async (column: "nameTags" | "noteTags", query: string) =>
    (
      await getDb(ctx.db).execute<{ has: boolean }>(sql`
        SELECT ${sql.identifier(column)} @@ ${query}::tsquery AS has
        FROM "SearchDocument" WHERE "entityId" = ${id}::uuid`)
    ).rows[0]?.has;
  for (const [column, query, expected] of [
    ["nameTags", "zproductzu & zproductzusb & zproductsusb", true],
    ["nameTags", "zproductzcrèm:A & zproductsshirt:A", true],
    // Punctuation splits a code into the words a query splits into.
    ["nameTags", "zproductzsyn:B <-> zproductz4400 <-> zproductz11882", true],
    // Names are positioned apart, so a phrase never spans two of them.
    ["nameTags", "zproductslongcod <-> zproductsthe", false],
    ["nameTags", "zproductsthe <-> zproductsloom", true],
    ["nameTags", "zproductslantern", false],
    ["noteTags", "zproductnlantern:C", true],
    // A name word is not repeated in the notes, and stopwords are not stored.
    ["noteTags", "zproductnshirt | zproductnthe", false],
    ["noteTags", "zlocationnlantern", false],
  ] as const)
    expect([query, await has(column, query)]).toEqual([query, expected]);
});

it("keeps a phrase from spanning a long title and the first alias", async () => {
  const product = await createProductIdentityFixture(
    ctx.db,
    makeProductInput({
      name: Array.from({ length: 63 }, (_, i) => `word${i + 1}`).join(" "),
      aliases: ["loom parts"],
    }),
    ctx.actor,
  );
  await refreshSearchDocument(ctx.db, "product", product.entityId);
  const { rows } = await getDb(ctx.db).execute<{ near: boolean }>(sql`
    SELECT "nameTags" @@ (SELECT string_agg(format('zproductsword63 <%s> zproductsloom', gap), ' | ')::tsquery
      FROM generate_series(1, 4) AS gap) AS near
    FROM "SearchDocument" WHERE "entityId" = ${product.entityId}::uuid`);
  expect(rows).toEqual([{ near: false }]);
});

it("restores missing and outdated tags from a refresh or the backfill alike", async () => {
  const id = await indexed();
  const other = await indexed();
  const tags = await stored(id);
  const db = getDb(ctx.db);
  for (const wrong of [sql`NULL`, sql`'zproductzold:1A'::tsvector`]) {
    const spoil = () =>
      db.execute(
        sql`UPDATE "SearchDocument" SET "nameTags" = ${wrong}, "noteTags" = ${wrong} WHERE "entityId" = ${id}::uuid`,
      );
    await spoil();
    await refreshSearchDocument(ctx.db, "product", id);
    expect(await stored(id)).toEqual(tags);
    await spoil();
    // Only the document that differs is written.
    expect(await refreshSearchTags(db)).toBe(1);
    expect(await stored(id)).toEqual(tags);
  }
  expect(await refreshSearchTags(db)).toBe(0);
  expect((await stored(other))?.name).toBe(tags?.name);
});

it("cuts tags short of the tsvector limit instead of failing the save", async () => {
  // Four-byte letters, distinct from the first one on, under the longest kind.
  const letter = (n: number) => String.fromCodePoint(0x20000 + (n % 40_000));
  const word = (n: number) =>
    Array.from({ length: 80 }, (_, i) => letter(n * 37 + i)).join("");
  const letters = (from: number) =>
    Array.from({ length: 12_000 }, (_, i) => letter(from + i)).join(" ");
  const entityId = crypto.randomUUID();
  await getDb(ctx.db).execute(sql`
    INSERT INTO "Entity" (id, kind, shortcode)
    VALUES (${entityId}, 'sourceTransactionRecord', 'STR-2222')`);
  const seed = await indexed();
  const prepared = await prepareSearchDocuments(ctx.db, [
    { entityKind: "product", entityId: seed },
  ]);
  await publishPreparedSearchDocuments(ctx.db, {
    ...prepared,
    entries: prepared.entries.map((entry) => ({
      ...entry,
      source: {
        ...entry.source,
        entityKind: "sourceTransactionRecord",
        entityId,
        aliases: Array.from({ length: 1_000 }, (_, n) => word(n)),
      },
      body: letters(0),
      imageText: letters(12_000),
    })),
  });
  const { rows } = await getDb(ctx.db).execute<{
    name: number;
    note: number;
  }>(sql`
    SELECT length("nameTags") AS name, length("noteTags") AS note
    FROM "SearchDocument" WHERE "entityId" = ${entityId}::uuid`);
  expect(rows[0]?.name).toBeGreaterThan(10_000);
  expect(rows[0]?.note).toBeGreaterThan(20_000);
});

it("lists the stopwords PostgreSQL drops", async () => {
  const { rows } = await getDb(ctx.db).execute<{ word: string }>(sql`
    SELECT word FROM unnest(ARRAY[${sql.join(
      [...SEARCH_STOPWORDS].map((word) => sql`${word}`),
      sql`, `,
    )}]) AS word WHERE ts_lexize('english_stem', word) <> '{}'`);
  expect(rows).toEqual([]);
});
