import { sql, type SQL } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import { sourceOrderObservation } from "~/server/db/retained-tables";
import { decisionProjectionColumns } from "~/server/domains/email/repo/decision-projection";
import { orderScopeSubjectsOfObservationSql } from "~/server/domains/purchase-money/repo/order-observation-keys";

const DECISION_CHANNEL_ASSIGNMENT_SQL = sql.raw("'assignment'");
const DECISION_KIND_SET_SQL = sql.raw("'set'");
const REIMPORT_DECISION_FILTER_SQL = sql`reimport.channel = ${DECISION_CHANNEL_ASSIGNMENT_SQL}
  AND reimport.field = 'reimport-purchase'
  AND reimport.kind = ${DECISION_KIND_SET_SQL}
  AND reimport.value->>'observationId' IS NOT NULL`;

// The observation keeps its original Purchase; a merge records the survivor
// on that Purchase's `Entity` row, and explicit deleted-Purchase reimports
// record replacement owners in `Decision` (`reimport-purchase`), so the
// projection exposes both historical deleted Purchases and live replacements.
// Avoid a correlated LATERAL scan over `Decision`: the second branch starts
// from the partial `Decision_reimport_purchase_obs_idx` index once. Each
// branch takes its own scope so a Purchase-keyed read can restrict the first
// branch by `purchaseId` alone (see `acceptedOrdersBoundToSql`).
const acceptedOrderProjection = (
  scope: { original?: SQL; reimport?: SQL } = {},
) => sql`(
  SELECT observation.*, observation."purchaseId" AS "acceptedPurchaseId",
    live_owner.id AS "boundPurchaseId"
  FROM "SourceOrderObservation" observation
  LEFT JOIN "Entity" owner ON owner.id = observation."purchaseId"
  LEFT JOIN "Purchase" live_owner
    ON live_owner.id = coalesce(owner."mergedIntoId", observation."purchaseId")
    AND ${notDeleted("live_owner")}
  ${scope.original ? sql`WHERE ${scope.original}` : sql``}
  UNION ALL
  SELECT observation.*, (reimport.value->>'purchaseId')::uuid AS "acceptedPurchaseId",
    live_owner.id AS "boundPurchaseId"
  FROM "Decision" reimport
  JOIN "SourceOrderObservation" observation
    ON observation.id = (reimport.value->>'observationId')::uuid
  LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
  LEFT JOIN "Purchase" live_owner
    ON live_owner.id = coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid)
    AND ${notDeleted("live_owner")}
  WHERE ${REIMPORT_DECISION_FILTER_SQL}
  ${scope.reimport ? sql`AND ${scope.reimport}` : sql``}
)`;

/** One scope applied to both projection branches. */
const observationScoped = (observationScope: SQL) =>
  acceptedOrderProjection({
    original: observationScope,
    reimport: observationScope,
  });

/** Accepted observations point at the canonical Purchase identity. */
export const acceptedOrderPurchasesSql = acceptedOrderProjection();

/** Resolve bindings only for observations belonging to the requested Email and party. */
export const acceptedOrdersForEmailSql = (emailId: SQL, ledgerPartyId: SQL) =>
  observationScoped(sql`observation."emailId"=${emailId}
    AND observation."ledgerPartyId"=${ledgerPartyId}`);

/** Resolve bindings only for observations whose Email matches `emailIdsSubquery`. */
export const acceptedOrdersForEmailIdsSql = (emailIdsSubquery: SQL) =>
  observationScoped(sql`observation."emailId" IN (${emailIdsSubquery})`);

/**
 * Accepted observations whose bound Purchase satisfies `bound`.
 *
 * A first-branch row binds `coalesce(owner."mergedIntoId", purchaseId)`, so
 * it can satisfy `bound` only through its own `purchaseId` or a Purchase merged
 * into a bound one: that disjunction is its whole index-friendly pre-filter
 * (`SourceOrderObservation_purchase_idx`, `Entity_mergedIntoId_idx`). A
 * reimport row is found from the `Decision` side, so it needs no observation
 * pre-filter. Both branches then keep only rows whose live bound Purchase
 * satisfies `bound`.
 */
export const acceptedOrdersBoundToSql = (
  bound: (purchaseId: SQL) => SQL,
): SQL =>
  acceptedOrderProjection({
    original: sql`(${bound(sql`observation."purchaseId"`)}
      OR observation."purchaseId" = ANY(ARRAY(SELECT absorbed.id FROM "Entity" absorbed WHERE ${bound(sql`absorbed."mergedIntoId"`)})))
      AND ${bound(sql`live_owner.id`)}`,
    reimport: bound(sql`live_owner.id`),
  });

const acceptedOrderLineColumns = (accepted: string) => {
  const row = sql.identifier(accepted);
  return sql`${row}.id AS "sourceOrderId", ${row}."runId", ${row}."boundPurchaseId"::uuid AS "purchaseId",
   coalesce(binding->>'stableLineId',binding->>'lineIndex') AS "lineKey",
   (binding->>'lineIndex')::int AS "lineIndex", (binding->>'productId')::uuid AS "productId",
   CASE WHEN choice.kind=${"set"} AND jsonb_typeof(choice.value)='string' THEN (choice.value#>>'{}')::uuid
     ELSE (binding->>'legacyExpenseId')::uuid END AS "expenseId",
   ${row}.extraction, jsonb_build_object('checksum',${row}.checksum,'extraction',${row}.extraction) AS "originalOrder"`;
};

/** Each Expense binding of one accepted row and its current line-record choice. */
const acceptedOrderLineBindings = (accepted: string) => {
  const row = sql.identifier(accepted);
  return sql`jsonb_array_elements(${row}."productBindings") binding
 LEFT JOIN LATERAL (
   SELECT d.kind,d.value FROM "Decision" d WHERE d.channel=${"assignment"}
     AND d.subject = ANY(ARRAY(${orderScopeSubjectsOfObservationSql(sql`${row}.id`)}))
     AND d.field='line-record:'||coalesce(binding->>'stableLineId',binding->>'lineIndex')
   ORDER BY d.at DESC,d.id DESC LIMIT 1
 ) choice ON true`;
};

/** Resolve line choices from an already selected accepted-order relation. */
export const acceptedOrderLinesFrom = (acceptedOrdersSql: SQL) => sql`(
 SELECT ${acceptedOrderLineColumns("accepted")}
 FROM ${acceptedOrdersSql} accepted
 CROSS JOIN LATERAL ${acceptedOrderLineBindings("accepted")}
)`;

/**
 * The accepted lines of one already selected accepted-order row `accepted`,
 * with `acceptedOrderLinesFrom`'s columns. It reads the row's own bindings
 * rather than projecting every accepted observation again, so a read that
 * already holds the row never re-joins `SourceOrderObservation`, `Entity`,
 * `Purchase` or the reimport `Decision`s. Use it as a correlated relation.
 */
export const acceptedOrderLinesOfRowSql = (accepted: string) => sql`(
 SELECT ${acceptedOrderLineColumns(accepted)}
 FROM ${acceptedOrderLineBindings(accepted)}
)`;

/** Immutable accepted line identity joined to its current record without repointing the evidence. */
export const acceptedOrderLinesSql = acceptedOrderLinesFrom(
  acceptedOrderPurchasesSql,
);

/** Restrict observations before expanding their accepted Expense bindings. */
export const acceptedOrderLinesForObservationsSql = (observations: SQL) =>
  acceptedOrderLinesFrom(observationScoped(observations));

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
