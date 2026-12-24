import { financialTransactionKind } from "@cubby/schemas/financial-transaction";
import type {
  LedgerPartyShortcode,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { type SQL, sql } from "drizzle-orm";

import { soleCardAccessSql } from "~/domains/financial-account/server/repo/purchaser";
import {
  purchaseMailMembersSql,
  purchaseMembersSql,
  purchaseRowSql,
  settlementPartyConflictSql,
  settlementTransactionSql,
} from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries as unwrapDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

/**
 * `(id, value)`: the effective purchaser shortcode of each purchase in
 * `purchases` (a `purchaseRowSql`-shaped relation), or NULL. Precedence: the
 * explicit override; unknown when a settlement_party_conflict exists (a
 * disagreement between the paying account and the order's member, not
 * attribution for either); the one member who alone could use every paying
 * card on both the order and charge dates; the one member its Vendor Account
 * and Email evidence name. Inherited attribution is never persisted.
 *
 * One definition for the column and the filter: over one correlated row it
 * reads that purchase's edges through their indexes; over every Purchase it
 * resolves each source in one pass, so a filter costs the same for a member
 * on nearly every order as for one on a few.
 */
export const purchasePurchasersSql = (purchases: SQL) => sql`
  WITH purchase AS MATERIALIZED (${purchases}),
  mail AS MATERIALIZED (${purchaseMailMembersSql(sql`SELECT * FROM purchase`)}),
  settled AS (
    SELECT allocation."purchaseId", (${minorToDollarsSql(sql`allocation."amountMinor"`, "numeric")}) AS amount, purchase.date,
      ft.kind,
      coalesce(ft."transactionDate", ft."postedDate") AS charge_date,
      account."deletedAt" AS account_deleted_at,
      account."authorizedUsers",
      holder.shortcode AS holder,
      ${settlementPartyConflictSql(sql.raw("account"), sql.raw("ft"), sql`order_member.member`)} AS conflict
    FROM purchase
    JOIN "FinancialTransactionAllocation" allocation
      ON allocation."purchaseId" = purchase.id AND ${notDeleted("allocation")}
    JOIN "FinancialTransaction" ft
      ON ft.id = allocation."transactionId" AND ${settlementTransactionSql(sql.raw("ft"))}
    JOIN "FinancialAccount" account ON account.id = ft."accountId"
    JOIN (${purchaseMembersSql(sql`SELECT * FROM purchase`, sql`SELECT * FROM mail`)}) order_member
      ON order_member.id = purchase.id
    LEFT JOIN "LedgerParty" holder ON holder.id = ${effectiveFieldSql("financialAccount", "primaryCardholderId", "account")}
      AND ${notDeleted("holder")} AND holder.kind = ${ledgerPartyKind.enum.member}
  ), paying AS (
    -- A selling cost withheld from an income deposit was not paid with a card.
    -- A paying card is a live account with a positive allocation; its holder
    -- alone uses it when no authorized user's period covers either date.
    -- Shared charge-date access cannot identify a shopper from an earlier sole-use order date.
    SELECT settled.*, settled.holder IS NOT NULL AND
      ${soleCardAccessSql(sql`settled."authorizedUsers"`, sql`settled.date`)} AND
      ${soleCardAccessSql(sql`settled."authorizedUsers"`, sql`settled.charge_date`)} AS sole
    FROM settled
    WHERE settled.amount > 0 AND settled.account_deleted_at IS NULL
      AND settled.kind <> ${financialTransactionKind.enum.income}
  ), cards AS (
    SELECT "purchaseId",
      bool_and(sole) AS sole,
      count(DISTINCT holder) FILTER (WHERE sole) AS holders,
      min(holder) FILTER (WHERE sole) AS holder
    FROM paying GROUP BY "purchaseId"
  ), evidence AS (
    SELECT "purchaseId", CASE WHEN count(*) = 1 THEN min(shortcode) END AS shortcode
    FROM (
      SELECT purchase.id AS "purchaseId", party.shortcode
      FROM purchase
      JOIN "VendorAccount" account ON account.id = purchase."vendorAccountId" AND ${notDeleted("account")}
      JOIN "LedgerParty" party ON party.id = account."ledgerPartyId"
        AND ${notDeleted("party")} AND party.kind = ${ledgerPartyKind.enum.member}
      UNION
      SELECT "purchaseId", shortcode FROM mail
    ) party
    GROUP BY "purchaseId"
  )
  SELECT purchase.id, CASE
    WHEN purchase."purchaserOverrideId" IS NOT NULL THEN override_party.shortcode
    WHEN EXISTS (SELECT 1 FROM settled WHERE settled."purchaseId" = purchase.id AND settled.conflict) THEN NULL
    WHEN cards.sole AND cards.holders = 1 THEN cards.holder
    ELSE evidence.shortcode
  END AS value
  FROM purchase
  LEFT JOIN "LedgerParty" override_party
    ON override_party.id = purchase."purchaserOverrideId" AND ${notDeleted("override_party")}
    AND override_party.kind = ${ledgerPartyKind.enum.member}
  LEFT JOIN cards ON cards."purchaseId" = purchase.id
  LEFT JOIN evidence ON evidence."purchaseId" = purchase.id
`;

/** Correlated to Purchase. */
export const purchasePurchaserSql = sql<LedgerPartyShortcode | null>`(
  SELECT purchaser.value FROM (${purchasePurchasersSql(purchaseRowSql(sql`"Purchase"`))}) purchaser
)`;

/** `("id", "value")` for every Purchase with an effective purchaser, as `purchasePurchaserSql` reads it. */
export const purchasePurchaserSetSql = sql`
  SELECT purchaser.id, purchaser.value
  FROM (${purchasePurchasersSql(sql`${purchaseRowSql(sql`"Purchase"`)} FROM "Purchase"`)}) purchaser
  WHERE purchaser.value IS NOT NULL
`;

const PURCHASER_LOOKUP_CHUNK_SIZE = 2000;

/**
 * `purchasePurchaserSql` for many purchases at once: one set-based
 * `purchasePurchasersSql` pass per chunk instead of the chain per row. Like
 * the correlated form it reads each given purchase as it is, deleted or not;
 * callers choose the ids.
 */
export async function loadPurchasePurchasers(
  db: RepositoryQueryInput,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, LedgerPartyShortcode | null>> {
  const uniqueIds = [...new Set(purchaseIds)];
  const result = new Map<PurchaseId, LedgerPartyShortcode | null>();
  if (uniqueIds.length === 0) return result;
  const client = unwrapDb(db);
  for (let i = 0; i < uniqueIds.length; i += PURCHASER_LOOKUP_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + PURCHASER_LOOKUP_CHUNK_SIZE);
    const selection = sql`
      ${purchaseRowSql(sql`p`)}
      FROM "Purchase" p
      WHERE p.id = ANY(${uuidArrayParam(chunk)})
    `;
    const resolved = await client.execute<{
      id: PurchaseId;
      value: LedgerPartyShortcode | null;
    }>(purchasePurchasersSql(selection));
    for (const row of resolved.rows) {
      result.set(row.id, row.value);
    }
  }
  return result;
}
