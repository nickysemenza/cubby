import { sql, type SQL } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import { sourceOrderObservation } from "~/server/db/retained-tables";
import { decisionProjectionColumns } from "~/server/domains/email/repo/decision-projection";
import { orderScopeSubjectsOfObservationSql } from "~/server/domains/purchase-money/repo/order-observation-keys";

const DECISION_CHANNEL_ASSIGNMENT_SQL = sql.raw("'assignment'");
const DECISION_KIND_SET_SQL = sql.raw("'set'");

/** The Purchase an observation accepted, followed through its merge redirect. */
const ownerPurchaseId = sql`coalesce(owner."mergedIntoId", owner_row."acceptedPurchaseId")`;

// The observation keeps its original Purchase; a merge records the survivor
// on that Purchase's `Entity` row, and explicit deleted-Purchase reimports
// record replacement owners in `Decision` (`reimport-purchase`), so the
// projection exposes both historical deleted Purchases and live replacements.
const acceptedOrderProjection = (observationScope?: SQL) => sql`(
  SELECT observation.*, owner_row."acceptedPurchaseId",
    live_owner.id AS "boundPurchaseId"
  FROM "SourceOrderObservation" observation
  CROSS JOIN LATERAL (
    SELECT observation."purchaseId" AS "acceptedPurchaseId"
    UNION ALL
    SELECT (reimport.value->>'purchaseId')::uuid AS "acceptedPurchaseId"
    FROM "Decision" reimport
    WHERE reimport.channel = ${DECISION_CHANNEL_ASSIGNMENT_SQL}
      AND reimport.field = 'reimport-purchase'
      AND reimport.kind = ${DECISION_KIND_SET_SQL}
      AND reimport.value->>'observationId' = observation.id::text
  ) owner_row
  LEFT JOIN "Entity" owner ON owner.id = owner_row."acceptedPurchaseId"
  LEFT JOIN "Purchase" live_owner ON live_owner.id = ${ownerPurchaseId} AND ${notDeleted("live_owner")}
  ${observationScope ? sql`WHERE ${observationScope}` : sql``}
)`;

/** Accepted observations point at the canonical Purchase identity. */
export const acceptedOrderPurchasesSql = acceptedOrderProjection();

/** Resolve bindings only for observations belonging to the requested Email and party. */
export const acceptedOrdersForEmailSql = (emailId: SQL, ledgerPartyId: SQL) =>
  acceptedOrderProjection(sql`observation."emailId"=${emailId}
    AND observation."ledgerPartyId"=${ledgerPartyId}`);

/** Resolve bindings only for observations whose Email matches `emailIdsSubquery`. */
export const acceptedOrdersForEmailIdsSql = (emailIdsSubquery: SQL) =>
  acceptedOrderProjection(sql`observation."emailId" IN (${emailIdsSubquery})`);

/** Accepted observations whose bound Purchase satisfies `bound`. */
export const acceptedOrdersBoundToSql = (
  bound: (purchaseId: SQL) => SQL,
): SQL => sql`(
  SELECT bound_order.* FROM ${acceptedOrderProjection(sql`(${bound(sql`observation."purchaseId"`)}
    OR observation."purchaseId" IN (SELECT absorbed.id FROM "Entity" absorbed WHERE ${bound(sql`absorbed."mergedIntoId"`)})
    OR EXISTS (
      SELECT 1 FROM "Decision" d
      WHERE d.channel = ${DECISION_CHANNEL_ASSIGNMENT_SQL}
        AND d.field = 'reimport-purchase'
        AND d.kind = ${DECISION_KIND_SET_SQL}
        AND d.value->>'observationId' = observation.id::text
    ))`)} bound_order
  WHERE ${bound(sql`bound_order."boundPurchaseId"`)}
)`;

/** Resolve line choices from an already selected accepted-order relation. */
export const acceptedOrderLinesFrom = (acceptedOrdersSql: SQL) => sql`(
 SELECT accepted.id AS "sourceOrderId", accepted."runId", accepted."boundPurchaseId"::uuid AS "purchaseId",
   coalesce(binding->>'stableLineId',binding->>'lineIndex') AS "lineKey",
   (binding->>'lineIndex')::int AS "lineIndex", (binding->>'productId')::uuid AS "productId",
   CASE WHEN choice.kind=${"set"} AND jsonb_typeof(choice.value)='string' THEN (choice.value#>>'{}')::uuid
     ELSE (binding->>'legacyExpenseId')::uuid END AS "expenseId",
   accepted.extraction, jsonb_build_object('checksum',accepted.checksum,'extraction',accepted.extraction) AS "originalOrder"
 FROM ${acceptedOrdersSql} accepted
 CROSS JOIN LATERAL jsonb_array_elements(accepted."productBindings") binding
 LEFT JOIN LATERAL (
   SELECT d.kind,d.value FROM "Decision" d WHERE d.channel=${"assignment"}
     AND d.subject = ANY(ARRAY(${orderScopeSubjectsOfObservationSql(sql`accepted.id`)}))
     AND d.field='line-record:'||coalesce(binding->>'stableLineId',binding->>'lineIndex')
   ORDER BY d.at DESC,d.id DESC LIMIT 1
 ) choice ON true
)`;

/** Immutable accepted line identity joined to its current record without repointing the evidence. */
export const acceptedOrderLinesSql = acceptedOrderLinesFrom(
  acceptedOrderPurchasesSql,
);

/** Restrict observations before expanding their accepted Expense bindings. */
export const acceptedOrderLinesForObservationsSql = (observations: SQL) =>
  acceptedOrderLinesFrom(acceptedOrderProjection(observations));

/** Accepted lines for reads keyed by Purchase; see `acceptedOrdersBoundToSql`. */
export const acceptedOrderLinesBoundToSql = (bound: (purchaseId: SQL) => SQL) =>
  acceptedOrderLinesFrom(acceptedOrdersBoundToSql(bound));

const acceptedOrdersFrom = (source: SQL) =>
  new QueryBuilder()
    .select({
      ...decisionProjectionColumns(sourceOrderObservation),
      purchaseId: sql<
        import("@cubby/schemas/identifiers").PurchaseId | null
      >`"SourceOrderObservation"."boundPurchaseId"`.as("purchaseId"),
    })
    .from(sql`${source} "SourceOrderObservation"`)
    .where(sql`"SourceOrderObservation"."boundPurchaseId" IS NOT NULL`)
    .as("accepted_orders");

/** Typed accepted sources expose the bound Purchase rather than a mutable import claim. */
export const acceptedOrders = acceptedOrdersFrom(acceptedOrderPurchasesSql);

/** `acceptedOrders` for reads keyed by Purchase; see `acceptedOrdersBoundToSql`. */
export const acceptedOrdersBoundTo = (bound: (purchaseId: SQL) => SQL) =>
  acceptedOrdersFrom(acceptedOrdersBoundToSql(bound));
