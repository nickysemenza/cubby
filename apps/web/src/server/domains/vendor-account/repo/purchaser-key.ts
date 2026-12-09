import { sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendorAccount } from "~/server/db/retained-tables";

export const purchaserKey = (partyId: string, vendorId: string) =>
  `${partyId}:${vendorId}`;

/**
 * Standing mail purchasers by `<party>:<vendor>`: a plain read-index shape the
 * retiring email reconciler still consumes until Commit 7 (ADR 0036).
 */
export const standingPurchasers = {
  table: vendorAccount,
  name: "vendorAccount.standingPurchaser",
  sharedLookup: true as const,
  standing: true as const,
  values(row: typeof vendorAccount.$inferSelect): string[] {
    return !row.deletedAt && row.standingMailPurchaser
      ? [purchaserKey(row.ledgerPartyId, row.vendorId)]
      : [];
  },
  project(): string | null {
    return null;
  },
  where: (
    values: readonly string[],
  ) => sql`${notDeleted(vendorAccount)} AND ${vendorAccount.standingMailPurchaser}
    AND (${vendorAccount.ledgerPartyId}::text || ':' || ${vendorAccount.vendorId}::text) = ANY(${textArrayParam(values)})`,
};
