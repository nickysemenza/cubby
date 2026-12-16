import { arrayOverlaps, sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/retained-tables";

/**
 * The one owner of every domain read of an order observation's kernel keys
 * (ADR 0029, "Invalidation and publication"). An observation's stored,
 * GIN-indexed `factKeys` name the `purchaseEvent` order scopes
 * (`order:vendor:`, `order:occurrence:`, `order:source:`) and its alternate
 * identity tokens (`order-identity:`) that `orderEvidence.keys` publishes; a
 * Vendor merge re-keys them in place. Purchase money and evidence intake read
 * those keys only through this module.
 */

/** Order scope keys only; alternate identity tokens are not scopes. */
const orderScopeKeySql = (key: SQL) => sql`
  (starts_with(${key}, 'order:vendor:') OR starts_with(${key}, 'order:occurrence:')
    OR starts_with(${key}, 'order:source:'))
`;

/**
 * The decision subjects (`purchaseEvent:<order scope key>`) of the order
 * scopes one observation reaches. `observationId` is SQL naming the
 * observation's uuid.
 */
export const orderScopeSubjectsOfObservationSql = (
  observationId: SQL,
): SQL => sql`(
  SELECT 'purchaseEvent:' || order_fact.key
  FROM "SourceOrderObservation" order_observation
  CROSS JOIN unnest(order_observation."factKeys") AS order_fact(key)
  WHERE order_observation.id = (${observationId})::uuid
    AND ${orderScopeKeySql(sql`order_fact.key`)}
)`;

/**
 * Order scope keys any observation names that match one of `patterns` (SQL
 * LIKE). A pattern is no index lookup: only a Vendor merge, which is rare and
 * member-initiated, scans the observations this way.
 */
export const orderObservationKeysLikeSql = (
  patterns: readonly string[],
): SQL => sql`(
  SELECT order_fact.key
  FROM "SourceOrderObservation" order_observation
  CROSS JOIN unnest(order_observation."factKeys") AS order_fact(key)
  WHERE order_fact.key LIKE ANY (${textArrayParam(patterns)})
)`;

/** Whether some observation names the order scope key `key`. */
export const orderObservationNamesKeySql = (key: SQL): SQL<boolean> =>
  sql<boolean>`EXISTS (
    SELECT 1 FROM "SourceOrderObservation" order_observation
    WHERE order_observation."factKeys" @> ARRAY[(${key})::text]
  )`;

/** Every observation, with each key it matched, that names one of `keys`. */
export async function orderObservationsNaming(
  db: RepositoryQueryInput,
  keys: readonly string[],
) {
  if (!keys.length) return [];
  const wanted = new Set(keys);
  const observations = await repositoryQueries(db)
    .select()
    .from(sourceOrderObservation)
    .where(arrayOverlaps(sourceOrderObservation.factKeys, [...wanted]));
  return observations.flatMap((observation) =>
    observation.factKeys
      .filter((key) => wanted.has(key))
      .map((key) => ({ key, observation })),
  );
}
