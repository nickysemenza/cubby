/**
 * Mark the readers of hand-spelled keys dirty after a test's raw SQL write, standing in for the
 * `changed` report a production writer makes. Production code reports facts
 * through `changed` and never spells keys.
 */
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { Key } from "~/server/kernel/define";
import { productionKernel } from "~/server/kernel/kernel";
import { wakeAfterCommit } from "~/server/kernel/wake";

export async function markKeys(
  db: Database,
  keys: readonly Key[],
  reason: string,
): Promise<number> {
  const kernel = await productionKernel();
  const dirtied = await kernel.markKeys(repositoryQueries(db), keys, reason);
  if (dirtied.count) await wakeAfterCommit(db, dirtied);
  return dirtied.count;
}
