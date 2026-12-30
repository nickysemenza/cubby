import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import { financialAccount, ledgerParty } from "~/server/db/retained-tables";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const LEDGER_PARTY_QUALITY_RULES_VERSION = 2;

export const ledgerPartyChecks = defineStoredEntityChecks({
  entity: "ledgerParty",
  table: ledgerParty,
  rulesVersion: LEDGER_PARTY_QUALITY_RULES_VERSION,
  load: loadLedgerPartyQualityRecords,
  facts: { hasFinancialAccount: "financial accounts recorded" },
  checks: {
    // Only household members are expected to map at least one account.
    ledger_party_financial_account: {
      when: { kind: "member" },
      pass: { hasFinancialAccount: true },
    },
  },
});

async function loadLedgerPartyQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      kind: ledgerParty.kind,
      hasFinancialAccount: related(
        financialAccount,
        (row) => sql`${row.ledgerPartyId} = ${outer(ledgerParty.id)}`,
      ).exists(),
    })
    .from(ledgerParty)
    .where(
      and(
        notDeleted(ledgerParty),
        sql`${ledgerParty.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
}
