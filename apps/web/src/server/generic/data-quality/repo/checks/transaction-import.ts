import { sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { outer } from "~/server/db/helpers/related";
import { transactionImport } from "~/server/db/schema";
import { loadFinancialProblemHooks } from "~/server/entity-kernel/plugins";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const load = (db: Database | DrizzleTransaction, ids: readonly string[]) =>
  qualityRecords("transactionImport", transactionImport, async () => {
    const { buildIncompleteTransactionImportsSql } =
      await loadFinancialProblemHooks();
    const incomplete = buildIncompleteTransactionImportsSql(ids);
    return {
      declared: transactionImport.rowCountDeclared,
      incomplete: sql<boolean>`${outer(transactionImport.id)} IN (SELECT incomplete.id FROM (${incomplete}) incomplete)`,
    };
  })(db, ids);
const TRANSACTION_IMPORT_QUALITY_RULES_VERSION = 1;
export const transactionImportChecks = defineStoredEntityChecks({
  entity: "transactionImport",
  table: transactionImport,
  rulesVersion: TRANSACTION_IMPORT_QUALITY_RULES_VERSION,
  load,
  facts: { declared: "declared coverage", incomplete: "missing rows" },
  checks: {
    transaction_import_coverage: {
      when: { declared: present },
      pass: { incomplete: false },
    },
  },
});
