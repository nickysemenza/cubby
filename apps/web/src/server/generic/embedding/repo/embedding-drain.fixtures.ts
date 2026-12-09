import type { SearchableEntityRef } from "@cubby/schemas/search";

import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  countUnembeddedSearchDocuments,
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import type {
  DirectPageClaim,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";
import {
  scheduleEmbeddingSync,
  type EmbeddingRefreshPort,
} from "~/server/workflows/background-tasks/embedding";

import { syncEmbeddings } from "../service/embedding-sync";

function makeDirectClaim(db: Database): DirectPageClaim {
  const controller = new AbortController();
  return {
    deadline: new Date(Date.now() + 25_000),
    signal: controller.signal,
    fence: async () => {},
    renew: async () => true,
    fenced: async (work) =>
      withTransaction(db, async (tx) => work(databaseForTransaction(tx))),
  };
}

/** Publish search documents and schedule the direct embedding sync job. */
export async function markEmbeddingFixture(
  db: Database,
  refs: readonly SearchableEntityRef[],
) {
  const prepared = await prepareSearchDocuments(db, refs);
  await publishPreparedSearchDocuments(db, prepared);
  await scheduleEmbeddingSync(db);
}

/** Run `syncEmbeddings` directly in pages with only provider and vector storage faked. */
export async function advanceEmbeddingFixture(
  db: Database,
  port: EmbeddingRefreshPort,
) {
  let cursor: PageJson | null = null;
  for (let page = 0; page < 10; page++) {
    const claim = makeDirectClaim(db);
    const result = await syncEmbeddings(db, cursor, claim, port);
    if (result.publish) {
      await claim.fenced(result.publish);
    }
    cursor = result.cursor;
    if (result.done) break;
  }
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
