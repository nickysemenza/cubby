import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import { searchEntitySql } from "~/server/generic/search/repo/search-document-read";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { findGroupedSearchHits } from "./search-grouping.service";
import { findLexicalSearchCandidates } from "./search.service";

const ctx = withTestDb();

/** Documents published together share one `updatedAt`, so ties are common. */
const publish = async (titles: readonly string[]) => {
  const template = await createProductIdentityFixture(
    ctx.db,
    makeProductInput({ name: "Plain hook" }),
    ctx.actor,
  );
  const prepared = await prepareSearchDocuments(ctx.db, [
    { entityKind: "product", entityId: template.entityId },
  ]);
  const [entry] = prepared.entries;
  if (!entry) throw new Error("Expected a search document");
  const added = titles.map((_, index) => ({
    id: crypto.randomUUID(),
    // Shortcodes never use 0 or 1.
    shortcode: `PRD-${index
      .toString(8)
      .padStart(5, "0")
      .replaceAll(/./gu, (digit) => String(Number(digit) + 2))}`,
  }));
  await getDb(ctx.db).execute(sql`
    INSERT INTO "Entity" (id, kind, shortcode) VALUES ${sql.join(
      added.map(
        ({ id, shortcode }) =>
          sql`(${id}, ${searchEntitySql("product")}, ${shortcode})`,
      ),
      sql`, `,
    )}`);
  const ids = added.map(({ id }) => id);
  await publishPreparedSearchDocuments(ctx.db, {
    ...prepared,
    entries: titles.map((title, index) => ({
      ...entry,
      source: { ...entry.source, title, entityId: ids[index]! },
    })),
  });
  return ids;
};

const pages = async (query: string, limit: number) => {
  const read: string[][] = [];
  for (let offset = 0; offset <= 1_000; offset += limit) {
    const page = await findLexicalSearchCandidates(ctx.db, {
      query,
      entityKinds: ["product"],
      limit,
      offset,
    });
    read.push(page.map((hit) => hit.entityId));
    if (page.length < limit) return read;
  }
  throw new Error("Paging never ended");
};

it("pages through every match once, past what a ranked scan reads", async () => {
  const ids = await publish([
    "Lantern",
    ...Array.from({ length: 129 }, () => "Brass lantern"),
    ...Array.from({ length: 100 }, (_, n) => `Lantern hook ${n}`),
  ]);
  const read = await pages("lantern", 25);
  expect(read).toHaveLength(10);
  const seen = read.flat();
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen.toSorted()).toEqual(ids.toSorted());
  // The exact name, then names that start with the word, then the rest.
  expect(seen[0]).toBe(ids[0]);
  expect(new Set(seen.slice(1, 101))).toEqual(new Set(ids.slice(130)));
});

it("admits the same typos on every page", async () => {
  const ids = await publish([
    "Lantern",
    ...Array.from({ length: 30 }, () => "Lanterm"),
  ]);
  const seen = (await pages("lantern", 5)).flat();
  expect(seen).toHaveLength(ids.length);
  expect(new Set(seen)).toEqual(new Set(ids));
});

it("finds nothing when every requested kind is excluded", async () => {
  await publish(["Lantern"]);
  const input = {
    query: "lantern",
    entityKinds: ["product" as const],
    entityKindsExclude: ["product" as const],
    limit: 20,
  };
  expect(await findLexicalSearchCandidates(ctx.db, input)).toEqual([]);
  expect(await findGroupedSearchHits(ctx.db, input)).toMatchObject({
    groups: [],
    countsByKind: {},
    cappedKinds: [],
  });
});
