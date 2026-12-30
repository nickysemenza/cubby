import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";

export const loadHouseholdMemberShortcodes = async (
  db: Database,
): Promise<string[]> => {
  const rows = await getDb(db)
    .select({ shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(and(notDeleted(ledgerParty), eq(ledgerParty.kind, "member")));
  return rows.map((row) => row.shortcode);
};
