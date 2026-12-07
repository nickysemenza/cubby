import { and, eq, inArray, sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { factKey } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/retained-tables";

/**
 * The one owner of every domain read of the kernel `FactKey` index for
 * `orderObservation` facts (ADR 0029, "Shadow-mode rollout gate"). An order
 * observation's fact keys name the `purchaseEvent` order scopes
 * (`order:vendor:`, `order:occurrence:`, `order:source:`) and its alternate
 * identity tokens (`order-identity:`) that `orderEvidence.keys` publishes.
 * Purchase money and evidence intake read those keys only through this
 * module, so retiring `FactKey` changes one file.
 */
const ORDER_OBSERVATION = "orderObservation";

/** Order scope keys only; alternate identity tokens are not scopes. */
const orderScopeKeySql = (key: SQL) => sql`
  (${key} LIKE 'order:vendor:%' OR ${key} LIKE 'order:occurrence:%'
    OR ${key} LIKE 'order:source:%')
`;

/**
 * The decision subjects (`purchaseEvent:<order scope key>`) of the order
 * scopes one observation reaches. `observationId` is SQL naming the
 * observation's uuid.
 */
export const orderScopeSubjectsOfObservationSql = (
  observationId: SQL,
): SQL => sql`(
  SELECT 'purchaseEvent:' || order_fact.key FROM "FactKey" order_fact
  WHERE order_fact."factKind" = ${ORDER_OBSERVATION}
    AND order_fact."factId" = (${observationId})::text
    AND ${orderScopeKeySql(sql`order_fact.key`)}
)`;

/** `SELECT key` of the order scope keys the observations `ids` reach. */
export const orderScopeKeysOfObservationsSql = (ids: readonly string[]): SQL =>
  sql`
  SELECT order_fact.key FROM "FactKey" order_fact
  WHERE order_fact."factKind" = ${ORDER_OBSERVATION}
    AND order_fact."factId" = ANY(${textArrayParam(ids)})
    AND ${orderScopeKeySql(sql`order_fact.key`)}`;

/**
 * `SELECT key` of the order scope keys reached by every observation naming
 * one of `keys` (an alternate `order-identity:` token or an order scope key).
 */
export const orderScopeKeysNamingSql = (keys: readonly string[]): SQL => sql`
  SELECT order_scope.key FROM "FactKey" named
  JOIN "FactKey" order_scope ON order_scope."factKind" = named."factKind"
    AND order_scope."factId" = named."factId"
    AND ${orderScopeKeySql(sql`order_scope.key`)}
  WHERE named."factKind" = ${ORDER_OBSERVATION}
    AND named.key = ANY(${textArrayParam(keys)})`;

/** Order scope keys any observation names that match one of `patterns` (SQL LIKE). */
export const orderObservationKeysLikeSql = (
  patterns: readonly string[],
): SQL => sql`(
  SELECT order_fact.key FROM "FactKey" order_fact
  WHERE order_fact."factKind" = ${ORDER_OBSERVATION}
    AND order_fact.key LIKE ANY (${textArrayParam(patterns)})
)`;

/** Whether some observation names the order scope key `key`. */
export const orderObservationNamesKeySql = (key: SQL): SQL<boolean> =>
  sql<boolean>`EXISTS (
    SELECT 1 FROM "FactKey" order_fact
    WHERE order_fact.key = ${key} AND order_fact."factKind" = ${ORDER_OBSERVATION}
  )`;

/** Every observation, with the key it matched, that names one of `keys`. */
export async function orderObservationsNaming(
  db: RepositoryQueryInput,
  keys: readonly string[],
) {
  if (!keys.length) return [];
  return repositoryQueries(db)
    .select({ key: factKey.key, observation: sourceOrderObservation })
    .from(factKey)
    .innerJoin(
      sourceOrderObservation,
      eq(factKey.factId, sql`${sourceOrderObservation.id}::text`),
    )
    .where(
      and(
        eq(factKey.factKind, ORDER_OBSERVATION),
        inArray(factKey.key, [...keys]),
      ),
    );
}
