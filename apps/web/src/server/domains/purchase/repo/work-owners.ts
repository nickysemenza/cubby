import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { related } from "~/server/db/helpers/related";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  vendorAccount,
} from "~/server/db/schema";
import {
  acceptedOrderPurchasesSql,
  acceptedOrdersBoundToSql,
} from "~/server/domains/purchase-import/repo/accepted-order-read";
import { workRunOwners } from "~/server/domains/run/repo/work-owners";
import type { WorkCte } from "~/server/generic/work-queue/repo/work-source";

/** Shared by Work sources that route accepted Purchase evidence. */
const acceptedOrderOwners = (
  observations: SQL,
  name = "work_accepted_order_owners",
): WorkCte => ({
  name,
  sql: sql`SELECT jsonb_object_agg(owners."boundPurchaseId", owners.parties) AS by_purchase
    FROM (
      SELECT "boundPurchaseId", jsonb_agg(DISTINCT "ledgerPartyId") AS parties
      FROM ${observations} accepted
      WHERE "boundPurchaseId" IS NOT NULL
      GROUP BY "boundPurchaseId"
    ) owners`,
});
export const workAcceptedOrderOwners = acceptedOrderOwners(
  acceptedOrderPurchasesSql,
);

/** Resolve accepted-order evidence only for the Purchases named by the Work cause. */
export const workAcceptedOrderOwnersFor = (purchases: SQL, name?: string) =>
  acceptedOrderOwners(
    acceptedOrdersBoundToSql(
      (purchaseId) => sql`${purchaseId} IN (${purchases})`,
    ),
    name,
  );

/** Original item evidence follows current source accounts; a payment does not establish access. */
export const workPurchaseSourceOwners = (
  id: SQL,
  source = workAcceptedOrderOwners.name,
): SQL => sql`ARRAY(
  SELECT DISTINCT authority.owner FROM "Purchase" p
  CROSS JOIN LATERAL (
    SELECT account."ledgerPartyId" AS owner
    FROM "VendorAccount" account
    WHERE p."vendorAccountId" IS NOT NULL AND account.id = p."vendorAccountId" AND ${notDeleted(alias(vendorAccount, "account"))}
    UNION ALL
    SELECT NULL::uuid WHERE p."vendorAccountId" IS NOT NULL AND NOT ${related(vendorAccount, (account) => sql`${account.id} = p."vendorAccountId"`).exists()}
    UNION ALL
    SELECT unnest(${workRunOwners(sql`p."runId"`)}) WHERE p."vendorAccountId" IS NULL
    UNION ALL
    SELECT NULL::uuid WHERE p."vendorAccountId" IS NULL AND p."runId" IS NOT NULL
      AND NOT EXISTS (SELECT FROM "Run" source WHERE source.id = p."runId" AND ${notDeleted("source")})
    UNION ALL
    SELECT party::uuid FROM jsonb_array_elements_text(
      (SELECT by_purchase FROM ${sql.identifier(source)}) -> p.id::text
    ) party
  ) authority
  WHERE p.id = ${id} AND ${notDeleted(alias(purchase, "p"))}
)`;

const workPurchaseTenderOwners = (id: SQL): SQL => sql`ARRAY(
  SELECT DISTINCT account."ledgerPartyId"
  FROM "FinancialTransactionAllocation" allocation
  JOIN "FinancialTransaction" transaction ON transaction.id = allocation."transactionId" AND ${notDeleted(alias(financialTransaction, "transaction"))}
  LEFT JOIN "FinancialAccount" account ON account.id = transaction."accountId" AND ${notDeleted(alias(financialAccount, "account"))}
  WHERE allocation."purchaseId" = ${id} AND ${notDeleted(alias(financialTransactionAllocation, "allocation"))}
)`;

/** Financial reconciliation requires its source evidence and every current tender authority. */
export const workPurchaseOwners = (id: SQL, source?: string): SQL => sql`ARRAY(
  SELECT DISTINCT owner FROM (
    SELECT CASE WHEN cardinality(original.owners) > 0 THEN original.owners ELSE ARRAY[NULL::uuid] END
      || ${workPurchaseTenderOwners(id)} AS owners
    FROM (SELECT ${workPurchaseSourceOwners(id, source)} AS owners OFFSET 0) original
  ) authority CROSS JOIN LATERAL unnest(authority.owners) owner
)`;

/** Recheck the same authority Work used to admit this exact Purchase review. */
export async function hasExclusivePurchaseReviewAuthority(
  db: Pick<DrizzleTransaction, "execute">,
  purchaseId: string,
  partyId: string | null,
) {
  if (!partyId) return false;
  const purchase = sql`${purchaseId}::uuid`;
  const source = workAcceptedOrderOwnersFor(purchase);
  const result = await db.execute<{ allowed: boolean }>(sql`
    WITH ${sql.identifier(source.name)} AS (${source.sql})
    SELECT ${workPurchaseOwners(purchase, source.name)} = ARRAY[${partyId}::uuid] AS allowed
  `);
  return result.rows[0]?.allowed === true;
}
