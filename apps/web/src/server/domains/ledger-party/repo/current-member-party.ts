import type {
  LedgerPartyId,
  LedgerPartyShortcode,
  UserId,
} from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { sql } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";

export type CurrentParty = {
  id: LedgerPartyId;
  shortcode: LedgerPartyShortcode;
  name: string;
};

/** The live `member` ledger party the acting login is linked to, if any. */
export async function currentMemberLedgerParty(
  db: Database | DrizzleTransaction,
  actor: { userId: UserId },
): Promise<CurrentParty | null> {
  const result = await unwrapDb(db).execute<{
    id: string;
    shortcode: string;
    name: string;
  }>(sql`
    SELECT lp.id, lp.shortcode, lp.name
    FROM "LedgerParty" lp
    WHERE lp."userId" = ${actor.userId}
      AND lp.kind = ${ledgerPartyKind.enum.member}
      AND ${notDeleted("lp")}
    LIMIT 1
  `);
  const party = result.rows[0];
  return party
    ? {
        id: parseEntityId("ledgerParty", party.id),
        shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
        name: party.name,
      }
    : null;
}
