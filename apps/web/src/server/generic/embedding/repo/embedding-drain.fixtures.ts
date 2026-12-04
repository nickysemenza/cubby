import type { SearchableEntityRef } from "@cubby/schemas/search";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  countUnembeddedSearchDocuments,
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import {
  scheduleEmbeddingSync,
  type EmbeddingRefreshPort,
} from "~/server/workflows/background-tasks/embedding";

/** Publish search documents and schedule the singleton `embedding.sync` pass. */
export async function markEmbeddingFixture(
  db: Database,
  refs: readonly SearchableEntityRef[],
) {
  const prepared = await prepareSearchDocuments(db, refs);
  await publishPreparedSearchDocuments(db, prepared);
  await scheduleEmbeddingSync(db);
}

/** Run the singleton `embedding.sync` pass with only provider and vector storage faked. */
export async function advanceEmbeddingFixture(
  db: Database,
  port: EmbeddingRefreshPort,
) {
  const { createKernel, defineModule } = await import("~/server/kernel/api");
  const { EMBEDDING_SYNC_PASS, embeddingSyncPass } =
    await import("~/server/generic/embedding/module");
  const { syncEmbeddings } = await import("../service/embedding-sync");
  await getDb(db).execute(
    sql`UPDATE "Pass" SET "availableAt"=now() WHERE name=${EMBEDDING_SYNC_PASS} AND "doneAt" IS NULL`,
  );
  const kernel = createKernel([
    defineModule({
      name: "embedding",
      passes: [
        {
          ...embeddingSyncPass,
          run: (d, cursor, claim) => syncEmbeddings(d, cursor, claim, port),
        },
      ],
    }),
  ]);
  await kernel.run(db, { budgetMs: 1000 });
}

export async function embedFixtures(
  db: Database,
  refs: readonly SearchableEntityRef[],
  port: EmbeddingRefreshPort,
) {
  const uniqueRefs = [
    ...new Map(refs.map((ref) => [ref.entityId, ref])).values(),
  ];
  await markEmbeddingFixture(db, uniqueRefs);
  for (let attempt = 0; attempt < 5; attempt++) {
    await advanceEmbeddingFixture(db, port);
    if ((await countUnembeddedSearchDocuments(db)) === 0) return uniqueRefs;
  }
  throw new Error("Synthetic embedding drain did not settle its work items");
}
