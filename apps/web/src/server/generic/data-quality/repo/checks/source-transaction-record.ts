import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import {
  sourceTransactionRecord as row,
  transactionImport,
  transactionImportRecord,
} from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

// Check the retained observation's own evidence, including historical versions.
// The current event's acceptance and ledger decisions belong to reconciliation.
const load = qualityCheck.records("sourceTransactionRecord", row, {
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
type Observation = Awaited<ReturnType<typeof load>>[number];
const observed = qualityCheck.observed<Observation>;
export const sourceTransactionRecordChecks = defineStoredEntityChecks({
  entity: "sourceTransactionRecord",
  table: row,
  rulesVersion: SOURCE_TRANSACTION_RECORD_QUALITY_RULES_VERSION,
  load,
  checks: {
    source_record_import: observed((r) => r.retained && r.original),
    source_record_event: observed((r) => r.root),
  },
});
