import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";

import { assertSearchReady } from "./search-indexes";

const ctx = withTestDb();

it("stops a production deploy that would rank with what is missing", async () => {
  // This database has the GIN indexes, but no Lakebase.
  await expect(assertSearchReady(getDb(ctx.db))).rejects.toThrow(
    "missing: extension lakebase_text, index SearchDocument_name_tags_bm25_idx, index SearchDocument_note_tags_bm25_idx. Run",
  );
});
