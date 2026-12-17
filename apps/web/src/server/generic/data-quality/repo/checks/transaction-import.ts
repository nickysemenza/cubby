import { sql } from "drizzle-orm";

import { outer } from "~/server/db/helpers/related";
import { transactionImport } from "~/server/db/schema";
import { loadFinancialProblemHooks } from "~/server/entity-kernel/plugins";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const load = qualityCheck.records(
  "transactionImport",
  transactionImport,
  async () => {
    const { incompleteTransactionImportsSql } =
      await loadFinancialProblemHooks();
    return {
      declared: transactionImport.rowCountDeclared,
      incomplete: sql<boolean>`${outer(transactionImport.id)} IN (SELECT incomplete.id FROM (${incompleteTransactionImportsSql}) incomplete)`,
    };
  },
);
const TRANSACTION_IMPORT_QUALITY_RULES_VERSION = 1;
type ImportRow = Awaited<ReturnType<typeof load>>[number];
export const transactionImportChecks = defineStoredEntityChecks({
  entity: "transactionImport",
  table: transactionImport,
  rulesVersion: TRANSACTION_IMPORT_QUALITY_RULES_VERSION,
  load,
  checks: {
    transaction_import_coverage: qualityCheck.when(
      (r: ImportRow) => r.declared !== null,
      qualityCheck.observed<ImportRow>((r) => !r.incomplete),
    ),
  },
});
