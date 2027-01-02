import { importExtractionReviewReason } from "@cubby/schemas/purchase-import";
import {
  and,
  arrayOverlaps,
  isNotNull,
  isNull,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { compact } from "es-toolkit";

import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";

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

/**
 * An observation still held for the member's review by the Browser
 * Companion: only the member's release lifts it.
 */
export const browserHoldSql = () => {
  const extraction = sourceOrderObservation.extraction;
  return sql<boolean>`((${extraction} ? 'browserReviewHold')
    OR coalesce(${extraction}->>'reason', '') = ${sqlEnumConstant(importExtractionReviewReason, importExtractionReviewReason.enum.browser_review_hold)})`;
};

/** Not another member's hold, which is private until it has a Purchase. */
export const notPrivateToOthersSql = (members: readonly (string | null)[]) =>
  or(
    isNull(sourceOrderObservation.ledgerPartyId),
    sql`${sourceOrderObservation.ledgerPartyId}::text = ANY(${textArrayParam(compact(members))})`,
    isNotNull(sourceOrderObservation.purchaseId),
    not(browserHoldSql()),
  );

/** Every observation, with each key it matched, that names one of `keys`;
 * for `members`, without the holds private to others. */
export async function orderObservationsNaming(
  db: RepositoryQueryInput,
  keys: readonly string[],
  members?: readonly (string | null)[],
) {
  if (!keys.length) return [];
  const wanted = new Set(keys);
  const observations = await repositoryQueries(db)
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        arrayOverlaps(sourceOrderObservation.factKeys, [...wanted]),
        members && notPrivateToOthersSql(members),
      ),
    );
  return observations.flatMap((observation) =>
    observation.factKeys
      .filter((key) => wanted.has(key))
      .map((key) => ({ key, observation })),
  );
}

/** Use the purchaseEvent subject and its bare counterpart. Decisions can
 * replace the source even when the new observation has a different order key. */
export function currentOrderObservationSql(subject: SQL) {
  return sql`NOT EXISTS (SELECT 1 FROM "SourceOrderObservation" newer
          WHERE newer."ledgerPartyId" IS NOT DISTINCT FROM ${sourceOrderObservation.ledgerPartyId}
            AND newer."vendorId" = ${sourceOrderObservation.vendorId}
            AND newer."orderKey" = ${sourceOrderObservation.orderKey}
            AND (newer."createdAt",newer.id) > (${sourceOrderObservation.createdAt},${sourceOrderObservation.id})) AND NOT EXISTS (SELECT 1 FROM "DecisionCurrentState" head
          WHERE head.channel = ${"assignment"} AND (head.subject IN (${subject},substr(${subject},length('purchaseEvent:')+1))
            OR head.field = 'source-head:' || coalesce(${sourceOrderObservation.sourceClaimId}::text, ${sourceOrderObservation.sourceKind} || ':' || ${sourceOrderObservation.sourceExternalKey}))
            AND head.kind = ${"set"} AND head.field LIKE 'source-head:%'
            AND jsonb_exists(head.value->'supersedes', ${sourceOrderObservation.id}::text))`;
}
