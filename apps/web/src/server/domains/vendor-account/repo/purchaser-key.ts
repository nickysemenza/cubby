import { sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendorAccount } from "~/server/db/retained-tables";
import { defineReadIndex } from "~/server/kernel/declare";

export const purchaserKey = (partyId: string, vendorId: string) =>
  `${partyId}:${vendorId}`;

export const standingPurchasers = defineReadIndex(vendorAccount, {
  name: "vendorAccount.standingPurchaser",
  sharedLookup: true,
  standing: true,
  values: (row) =>
    !row.deletedAt && row.standingMailPurchaser
      ? [purchaserKey(row.ledgerPartyId, row.vendorId)]
      : [],
  project: () => null,
  where: (
    values,
  ) => sql`${notDeleted(vendorAccount)} AND ${vendorAccount.standingMailPurchaser}
    AND (${vendorAccount.ledgerPartyId}::text || ':' || ${vendorAccount.vendorId}::text) = ANY(${textArrayParam(values)})`,
});
