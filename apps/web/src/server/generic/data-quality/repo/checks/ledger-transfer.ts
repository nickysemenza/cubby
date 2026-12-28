import { and, eq, ne, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  financialTransaction,
  ledgerTransfer,
} from "~/server/db/retained-tables";
import { filled } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const LEDGER_TRANSFER_QUALITY_RULES_VERSION = 3;

export const ledgerTransferChecks = defineStoredEntityChecks({
  entity: "ledgerTransfer",
  table: ledgerTransfer,
  rulesVersion: LEDGER_TRANSFER_QUALITY_RULES_VERSION,
  load: loadLedgerTransferQualityRecords,
  checks: {
    ledger_transfer_transaction: { pass: { transactions: filled } },
  },
});

async function loadLedgerTransferQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: ledgerTransfer.id,
      shortcode: ledgerTransfer.shortcode,
      transactions: sql<string[]>`coalesce(
        array_agg(${financialTransaction.id}) FILTER (WHERE ${financialTransaction.id} IS NOT NULL),
        ARRAY[]::uuid[]
      )`,
    })
    .from(ledgerTransfer)
    .leftJoin(
      financialTransaction,
      and(
        eq(financialTransaction.ledgerTransferId, ledgerTransfer.id),
        notDeleted(financialTransaction),
        ne(financialTransaction.status, "void"),
      ),
    )
    .where(
      and(
        notDeleted(ledgerTransfer),
        sql`${ledgerTransfer.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    )
    .groupBy(ledgerTransfer.id, ledgerTransfer.shortcode);
}
