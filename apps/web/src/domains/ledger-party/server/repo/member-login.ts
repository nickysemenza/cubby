import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, asc, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";

export type MemberLoginUser = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  ledgerParty: {
    shortcode: LedgerPartyShortcode;
    name: string;
  } | null;
};

export type MemberLoginParty = {
  shortcode: LedgerPartyShortcode;
  name: string;
  userId: string | null;
};

/** The small trusted-household roster used to make auth ownership visible. */
export async function listMemberLogins(db: Database): Promise<{
  users: MemberLoginUser[];
  parties: MemberLoginParty[];
}> {
  const [users, parties] = await Promise.all([
    getDb(db)
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
      })
      .from(user)
      .orderBy(asc(user.email)),
    getDb(db)
      .select({
        shortcode: ledgerParty.shortcode,
        name: ledgerParty.name,
        userId: ledgerParty.userId,
      })
      .from(ledgerParty)
      .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)))
      .orderBy(asc(ledgerParty.name)),
  ]);
  const partyByUser = new Map<string, (typeof parties)[number]>(
    parties.flatMap((party) =>
      party.userId ? [[party.userId, party] as const] : [],
    ),
  );
  return {
    users: users.map((authUser) => {
      const party = partyByUser.get(authUser.id);
      return {
        ...authUser,
        ledgerParty: party
          ? {
              shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
              name: party.name,
            }
          : null,
      };
    }),
    parties: parties.map((party) => ({
      ...party,
      shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
    })),
  };
}
