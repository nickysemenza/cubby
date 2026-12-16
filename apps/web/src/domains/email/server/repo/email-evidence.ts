import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";

/** Immutable mail sources resolve through the current, live member party. */
export function mailOwnerUserIdSql(partyId: SQL): SQL {
  return sql`(SELECT owner."userId" FROM "LedgerParty" owner
    WHERE owner.id=${partyId} AND ${notDeleted("owner")})`;
}

export const emailStateColumns = [
  "classification",
  "classificationStage",
  "classificationReason",
  "classificationVersion",
] as const;
