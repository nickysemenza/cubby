import type { Database } from "~/server/db/database";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import type {
  DirectPageClaim,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

/** Each database's in-flight snapshot cursor, as the queue runner would carry it. */
const cursors = new WeakMap<Database, PageJson | null>();

const directClaim = (db: Database): DirectPageClaim => ({
  deadline: new Date(Date.now() + 25_000),
  signal: new AbortController().signal,
  renew: async () => true,
  fence: async () => {},
  fenced: (work) =>
    withTransaction(db, (tx) => work(databaseForTransaction(tx))),
});

/**
 * Runs one direct `derived.snapshot` page and publishes it in one fenced
 * transaction. Returns true while the cycle has more pages.
 */
export async function runSnapshotPage(
  db: Database,
  computes: DerivedComputes,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  if (options.force) {
    await requestDerivedRebuild(db);
    cursors.delete(db);
  }
  const claim = directClaim(db);
  const page = await rebuildSnapshotPage(
    db,
    computes,
    cursors.get(db) ?? null,
    claim,
  );
  if (page.publish) await claim.fenced(page.publish);
  if (page.done) cursors.delete(db);
  else cursors.set(db, page.cursor);
  return !page.done && !options.signal?.aborted;
}
