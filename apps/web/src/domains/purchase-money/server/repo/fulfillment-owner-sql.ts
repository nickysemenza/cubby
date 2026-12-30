import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";

export type PurchaseOwnerMatchMode = "allowUnowned" | "requireKnownOwner";

/**
 * Canonical SQL expression for a Purchase's effective owner
 * (`COALESCE(purchase.purchaserOverrideId, vendorAccount.ledgerPartyId)`).
 * Null means household / unowned.
 */
export function effectivePurchaseOwnerSql(input: {
  purchaserOverrideId: SQL | AnyPgColumn;
  accountPartyId: SQL | AnyPgColumn;
}): SQL {
  return sql`coalesce(${input.purchaserOverrideId}, ${input.accountPartyId})`;
}

/**
 * Canonical SQL predicate checking whether a Purchase's effective owner
 * (`COALESCE(purchase.purchaserOverrideId, vendorAccount.ledgerPartyId)`)
 * matches a target household member `LedgerParty`.
 *
 * - `"allowUnowned"` (default): passes when the Purchase has no owner or its
 *   effective owner equals `partyId`.
 * - `"requireKnownOwner"`: passes only when the Purchase has positive owner
 *   evidence equal to `partyId` (used for heuristic vendor/date/total matches).
 */
export function purchaseOwnerMatchesPartySql(input: {
  purchaserOverrideId: SQL | AnyPgColumn;
  accountPartyId: SQL | AnyPgColumn;
  partyId: SQL | AnyPgColumn;
  mode?: PurchaseOwnerMatchMode;
}): SQL {
  const effectiveOwner = effectivePurchaseOwnerSql(input);
  if (input.mode === "requireKnownOwner") {
    return sql`(${effectiveOwner} = ${input.partyId})`;
  }
  return sql`(${effectiveOwner} IS NULL OR ${effectiveOwner} = ${input.partyId})`;
}

/** A delivery notice may settle on a parcel without claiming another buyer's order. */
export function otherMemberPurchaseSql(
  purchaseId: SQL | AnyPgColumn,
  partyId: string | SQL,
) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM "Purchase" held
    LEFT JOIN "VendorAccount" account ON account.id = held."vendorAccountId" AND ${notDeleted("account")}
    WHERE held.id = ${purchaseId} AND ${notDeleted("held")}
      AND NOT ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`held."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`${partyId}::uuid`,
      })}
  )`;
}
