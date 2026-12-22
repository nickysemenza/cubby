import { eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityIdentity } from "~/server/db/schema";

/** The row an entity's merges lead to: its own id when it was never merged. */
export async function resolveCanonicalEntityId(
  tx: Database,
  id: string,
): Promise<string> {
  const q = repositoryQueries(tx);
  let current = id;
  const seen = new Set<string>([current]);
  for (let hop = 0; hop < 10; hop++) {
    const [row] = await q
      .select({ mergedIntoId: entityIdentity.mergedIntoId })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, current))
      .limit(1);
    const next = row?.mergedIntoId ?? null;
    if (!next || seen.has(next)) break;
    seen.add(next);
    current = next;
  }
  return current;
}
