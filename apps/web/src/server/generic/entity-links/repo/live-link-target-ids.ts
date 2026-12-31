import type { EntityLinkKind } from "@cubby/schemas/entity-link-catalog";
import { and, eq, inArray } from "drizzle-orm";

import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { entityLink } from "~/server/db/retained-tables";

import { liveLinks } from "./entity-links";

/** Find which requested targets already have a live link of this kind. */
export async function loadLiveLinkTargetIds(
  db: Pick<RepositoryQueryClient, "select">,
  kind: EntityLinkKind,
  fromId: string,
  targetIds: readonly string[],
): Promise<Set<string>> {
  if (targetIds.length === 0) return new Set();
  const rows = await db
    .select({ id: entityLink.toEntityId })
    .from(entityLink)
    .where(
      and(
        eq(entityLink.fromEntityId, fromId),
        inArray(entityLink.toEntityId, [...targetIds]),
        liveLinks(kind),
      ),
    );
  return new Set(rows.map((row) => row.id));
}
