import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { sql } from "drizzle-orm";

import { assertSearchReady } from "./search-indexes";

const ctx = withTestDb();

it("stops a production deploy that would rank with what is missing", async () => {
  const db = getDb(ctx.db);
  // This database has the GIN indexes, but no Lakebase.
  const lakebase =
    "missing: extension lakebase_text, index SearchDocument_name_tags_bm25_idx, index SearchDocument_note_tags_bm25_idx";
  await expect(assertSearchReady(db)).rejects.toThrow(`${lakebase}. Run`);

  const product = await createProductIdentityFixture(
    ctx.db,
    makeProductInput({ name: "Lantern" }),
    ctx.actor,
  );
  await refreshSearchDocument(ctx.db, "product", product.entityId);
  await db.execute(sql`UPDATE "SearchDocument" SET "nameTags" = NULL`);
  await expect(assertSearchReady(db)).rejects.toThrow(
    `${lakebase}, tags of some documents. Run`,
  );
});
