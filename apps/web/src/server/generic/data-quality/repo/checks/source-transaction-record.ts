import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import {
  sourceTransactionRecord as row,
  transactionImport,
  transactionImportRecord,
} from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

// Check the retained observation's own evidence, including historical versions.
// The current event's acceptance and ledger decisions belong to reconciliation.
const load = qualityRecords("sourceTransactionRecord", row, {
  original: related(
    transactionImport,
    (b) =>
      sql`${b.id}=${outer(row.batchId)} AND ${b.source}=${outer(row.source)}`,
  ).exists(),
  retained: sql<boolean>`EXISTS(SELECT FROM ${transactionImportRecord} m WHERE m."importId"=${outer(row.batchId)} AND m."statementRowId"=${outer(row.id)})`,
  root: related(
    row,
    (r) => sql`${r.id}=${outer(row.eventId)} AND ${r.eventId}=${r.id}`,
  ).exists(),
});
const SOURCE_TRANSACTION_RECORD_QUALITY_RULES_VERSION = 1;
export const sourceTransactionRecordChecks = defineStoredEntityChecks({
  entity: "sourceTransactionRecord",
  table: row,
  rulesVersion: SOURCE_TRANSACTION_RECORD_QUALITY_RULES_VERSION,
  load,
  facts: {
    retained: "import retained",
    original: "has original record",
    root: "has source event",
  },
  checks: {
    source_record_import: { pass: { retained: true, original: true } },
    source_record_event: { pass: { root: true } },
  },
});
