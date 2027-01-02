import type { EntityLinkKind } from "@cubby/schemas/entity-link-catalog";
import { and, eq, inArray } from "drizzle-orm";

import type { RepositoryQueryTransaction } from "~/server/db/repository-access.boundary";
import { entityLink } from "~/server/db/retained-tables";

import { liveLinks } from "./entity-links";

/** Soft-delete live outgoing links of `kind` from `fromEntityId` to any of `toEntityIds`. */
export async function detachLiveLinksFrom(
  tx: RepositoryQueryTransaction,
  kind: EntityLinkKind,
  fromEntityId: string,
  toEntityIds: readonly string[],
): Promise<number> {
  if (toEntityIds.length === 0) return 0;
  const removed = await tx
    .update(entityLink)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(entityLink.fromEntityId, fromEntityId),
        inArray(entityLink.toEntityId, [...toEntityIds]),
        liveLinks(kind),
      ),
    )
    .returning({ id: entityLink.id });
  return removed.length;
}
