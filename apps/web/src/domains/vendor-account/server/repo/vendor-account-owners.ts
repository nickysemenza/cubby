import { and, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendorAccount } from "~/server/db/schema";

type VendorAccountRow = typeof vendorAccount.$inferSelect;

/** Each live vendor account's owning ledger party, keyed by account id; null ids are skipped. */
export async function loadVendorAccountOwners(
  db: Database,
  ids: readonly (VendorAccountRow["id"] | null)[],
): Promise<Map<VendorAccountRow["id"], VendorAccountRow["ledgerPartyId"]>> {
  const unique = [
    ...new Set(ids.filter((id): id is VendorAccountRow["id"] => id !== null)),
  ];
  if (unique.length === 0) return new Map();
  const rows = await repositoryQueries(db)
    .select({
      id: vendorAccount.id,
      ledgerPartyId: vendorAccount.ledgerPartyId,
    })
    .from(vendorAccount)
    .where(and(inArray(vendorAccount.id, unique), notDeleted(vendorAccount)));
  return new Map(rows.map((row) => [row.id, row.ledgerPartyId]));
}
