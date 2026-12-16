import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

export type PurchaseOwnerMatchMode = "allowUnowned" | "requireKnownOwner";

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
  const effectiveOwner = sql`coalesce(${input.purchaserOverrideId}, ${input.accountPartyId})`;
  if (input.mode === "requireKnownOwner") {
    return sql`(${effectiveOwner} = ${input.partyId})`;
  }
  return sql`(${effectiveOwner} IS NULL OR ${effectiveOwner} = ${input.partyId})`;
}
