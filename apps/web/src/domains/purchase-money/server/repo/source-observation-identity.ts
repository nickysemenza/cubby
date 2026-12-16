import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { DrizzleTransaction } from "~/server/db";
import { entityIdentity } from "~/server/db/schema";

/**
 * Money identity across merges: an accepted observation keeps the historical
 * Purchase, Vendor or Product id it recorded, and matches the current record
 * through the merge redirect.
 */
const observationIdentity = alias(
  entityIdentity,
  "source_observation_identity",
);

/** Existing Entity redirects are compressed at merge; historical UUIDs never move. */
export function sourceObservationIdentitySql(
  kind: "purchase" | "vendor" | "product",
  original: SQLWrapper,
  current: SQLWrapper,
) {
  return sql<boolean>`(${original} = ${current} OR EXISTS (
    SELECT 1 FROM ${entityIdentity} AS "source_observation_identity"
    WHERE ${observationIdentity.id} = ${original}
      AND ${observationIdentity.kind} = ${kind}
      AND ${observationIdentity.mergedIntoId} = ${current}
  ))`;
}

export async function sourceObservationIdentityMatches(
  tx: Pick<DrizzleTransaction, "select">,
  kind: "purchase" | "vendor" | "product",
  original: string,
  current: string,
) {
  if (original === current) return true;
  const [identity] = await tx
    .select({ id: entityIdentity.id })
    .from(entityIdentity)
    .where(
      and(
        eq(entityIdentity.id, original),
        eq(entityIdentity.kind, kind),
        eq(entityIdentity.mergedIntoId, current),
      ),
    );
  return Boolean(identity);
}
