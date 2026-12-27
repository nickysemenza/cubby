import { type Entity, entityRefKey } from "@cubby/schemas/entity";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { type SQL, sql } from "drizzle-orm";

import { soleCardAccessSql } from "~/domains/financial-account/server/repo/purchaser";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { purchasePurchasersSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  purchasePurchaserRecordSetSql,
  purchasePurchaserStoredOrLiveSetSql,
  purchaseSnapshotOrLiveSql,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { salePrincipalLinesSql } from "~/domains/shipment/server/repo/sales-evidence";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

type PartySql = SQL<LedgerPartyShortcode | null>;

const memberSql = (id: SQL): PartySql => sql`(
  SELECT rp_party.shortcode FROM "LedgerParty" rp_party
  WHERE rp_party.id = ${id} AND ${notDeleted("rp_party")}
    AND rp_party.kind = ${ledgerPartyKind.enum.member}
)`;

const purchasePartySql = (id: SQL): PartySql =>
  sql`(${purchaseSnapshotOrLiveSql(
    id,
    memberSql(sql`prs."effectivePurchaserId"`),
    sql`SELECT rp_purchaser.value FROM (${purchasePurchasersSql(
      sql`${purchaseRowSql(sql`rp_purchase`)} FROM "Purchase" rp_purchase WHERE rp_purchase.id = ${id}`,
    )}) rp_purchaser`,
  )})`;

/**
 * Whose a record is: the member's shortcode, or NULL when nothing says. `id`
 * is the record's id in the caller's scope.
 *
 * The "Mine" rule for purchases, calendar activity and alerts. The Shipments
 * list uses its purpose-aware Member field below.
 */
const recordParties = {
  /** The purchaser, never who it was for. */
  purchase: purchasePartySql,
  expense: (id) => sql`(
    SELECT ${purchasePartySql(sql`rp_expense."purchaseId"`)}
    FROM "Expense" rp_expense WHERE rp_expense.id = ${id}
  )`,
  shipment: (id) => sql`(
    SELECT ${purchasePartySql(sql`rp_shipment."purchaseId"`)}
    FROM "Shipment" rp_shipment WHERE rp_shipment.id = ${id}
  )`,
  /** The cardholder, when no authorized user could have made the charge. */
  financialTransaction: (id) => sql`(
    SELECT CASE WHEN ${soleCardAccessSql(
      sql`rp_account."authorizedUsers"`,
      sql`coalesce(rp_charge."transactionDate", rp_charge."postedDate")`,
    )} THEN ${memberSql(effectiveFieldSql("financialAccount", "primaryCardholderId", "rp_account"))} END
    FROM "FinancialTransaction" rp_charge
    JOIN "FinancialAccount" rp_account ON rp_account.id = rp_charge."accountId"
    WHERE rp_charge.id = ${id}
  )`,
  /** Whose inbox. */
  email: (id) => sql`(
    SELECT ${memberSql(sql`rp_email."ledgerPartyId"`)}
    FROM "Email" rp_email WHERE rp_email.id = ${id}
  )`,
  /** Whose Shop account. */
  shopOrder: (id) => sql`(
    SELECT ${memberSql(sql`rp_shop."ledgerPartyId"`)}
    FROM "ShopOrder" rp_shop WHERE rp_shop.id = ${id}
  )`,
  task: (id) => sql`(
    SELECT ${memberSql(sql`rp_task."assigneeId"`)}
    FROM "Task" rp_task WHERE rp_task.id = ${id}
  )`,
} satisfies Partial<Record<Entity, (id: SQL) => PartySql>>;

export type PartyEntity = keyof typeof recordParties;

export const partyEntities = Object.keys(recordParties) as PartyEntity[];

export const recordPartySql = (entity: PartyEntity, id: SQL): PartySql =>
  recordParties[entity](id);

/**
 * `(id, value)`: every charge's cardholder as `recordPartySql` reads it. The
 * holder is resolved once per account, not per charge.
 */
const cardholderSetSql = sql`
  WITH card AS MATERIALIZED (
    SELECT account.id, account."authorizedUsers", holder.shortcode
    FROM "FinancialAccount" account
    JOIN "LedgerParty" holder
      ON holder.id = ${effectiveFieldSql("financialAccount", "primaryCardholderId", "account")}
      AND ${notDeleted("holder")} AND holder.kind = ${ledgerPartyKind.enum.member}
  )
  SELECT charge.id, card.shortcode AS value
  FROM "FinancialTransaction" charge
  JOIN card ON card.id = charge."accountId"
  WHERE ${soleCardAccessSql(
    sql`card."authorizedUsers"`,
    sql`coalesce(charge."transactionDate", charge."postedDate")`,
  )}
`;

/** The rules above as one `(id, value)` read of every row, for a list to join. */
const recordPartySets = {
  purchase: purchasePurchaserStoredOrLiveSetSql,
  expense: purchasePurchaserRecordSetSql("Expense"),
  financialTransaction: cardholderSetSql,
} satisfies Partial<Record<PartyEntity, SQL>>;

/** A list's derived party field: per row, and as a set for filters and counts. */
export const recordPartyField = (
  entity: keyof typeof recordPartySets,
  id: SQL,
) => ({ value: recordPartySql(entity, id), set: recordPartySets[entity] });

const shipmentMemberAppliesSql = (outgoingSale: SQL) => sql`
  (package.purpose = ${shipmentPurpose.enum.incoming}
   OR (package.purpose = ${shipmentPurpose.enum.outgoing} AND ${outgoingSale}))
`;

/** Member in the Shipments list, including its filter and facet counts. */
export const shipmentListMemberField = (id: SQL) => ({
  value: sql<LedgerPartyShortcode | null>`(
    SELECT CASE WHEN ${shipmentMemberAppliesSql(
      sql`EXISTS (${salePrincipalLinesSql(sql`package."purchaseId"`)})`,
    )}
    THEN ${purchasePartySql(sql`package."purchaseId"`)} END
    FROM "Shipment" package
    JOIN "Purchase" linked ON linked.id = package."purchaseId"
      AND ${notDeleted("linked")}
    WHERE package.id = ${id}
  )`,
  set: sql`
    WITH sales AS MATERIALIZED (
      SELECT DISTINCT "purchaseId" FROM (${salePrincipalLinesSql()}) sale_items
    )
    SELECT package.id, purchaser.value
    FROM "Shipment" package
    JOIN "Purchase" linked ON linked.id = package."purchaseId" AND ${notDeleted("linked")}
    JOIN (${purchasePurchaserStoredOrLiveSetSql}) purchaser ON purchaser.id = linked.id
    LEFT JOIN sales ON sales."purchaseId" = linked.id
    WHERE ${shipmentMemberAppliesSql(sql`sales."purchaseId" IS NOT NULL`)}
  `,
});

/** Mine: `member`'s, or nobody's known. A login with no member sees every record. */
export const isMineSql = (
  entity: PartyEntity,
  id: SQL,
  member: LedgerPartyShortcode | null,
) => sql<boolean>`coalesce(${recordPartySql(entity, id)} = ${member}, true)`;

/** {@link isMineSql} over a party already read. */
export const isMine = (
  party: LedgerPartyShortcode | null | undefined,
  member: LedgerPartyShortcode | null,
) => member === null || party == null || party === member;

/** Each record's party by `entityRefKey`; an entity with no party is absent. */
export async function loadRecordParties(
  db: Database,
  refs: readonly { entityKind: Entity; entityId: string }[],
): Promise<Map<string, LedgerPartyShortcode | null>> {
  const result = new Map<string, LedgerPartyShortcode | null>();
  for (const entity of partyEntities) {
    const ids = [
      ...new Set(
        refs.flatMap((ref) =>
          ref.entityKind === entity ? [ref.entityId] : [],
        ),
      ),
    ];
    if (ids.length === 0) continue;
    const rows = await repositoryQueries(db).execute<{
      id: string;
      party: LedgerPartyShortcode | null;
    }>(sql`
      SELECT rp_ref.id::text AS id, ${recordPartySql(entity, sql`rp_ref.id`)} AS party
      FROM unnest(${uuidArrayParam(ids)}) AS rp_ref(id)`);
    for (const row of rows.rows)
      result.set(entityRefKey(entity, row.id), row.party);
  }
  return result;
}
