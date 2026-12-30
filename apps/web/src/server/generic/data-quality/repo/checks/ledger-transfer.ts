import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import {
  financialTransaction,
  ledgerTransfer,
} from "~/server/db/retained-tables";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const LEDGER_TRANSFER_QUALITY_RULES_VERSION = 3;

export const ledgerTransferChecks = defineStoredEntityChecks({
  entity: "ledgerTransfer",
  table: ledgerTransfer,
  rulesVersion: LEDGER_TRANSFER_QUALITY_RULES_VERSION,
  load: loadLedgerTransferQualityRecords,
  facts: { hasTransaction: "transactions recorded" },
  checks: {
    ledger_transfer_transaction: { pass: { hasTransaction: true } },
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
      hasTransaction: related(
        financialTransaction,
        (row) => sql`${row.ledgerTransferId} = ${outer(ledgerTransfer.id)}`,
      )
        .where(
          (row) =>
            sql`${row.status} <> ${financialTransactionStatus.enum.void}`,
        )
        .exists(),
    })
    .from(ledgerTransfer)
    .where(
      and(
        notDeleted(ledgerTransfer),
        sql`${ledgerTransfer.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
}
