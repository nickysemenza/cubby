import { PROBLEM_DECISION } from "@cubby/schemas/problems";
import { decisionExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";

import { incompleteTransactionImportsSql } from "~/domains/transaction-import/server/repo/incomplete-imports";
import { sourceObservationFacts } from "~/domains/transaction-import/server/repo/source-observation-state";
import { notDeleted } from "~/server/db/helpers/predicates";
import { transactionImportRecord } from "~/server/db/retained-tables";
import { recordScope } from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

/** Unknown, mixed or retired accounts must never imply household visibility. */
export function statementWorkOwners(
  entity: "transactionImport" | "sourceTransactionRecord",
  id: SQL,
) {
  const rows =
    entity === "transactionImport"
      ? sql`${transactionImportRecord} member JOIN ${sourceObservationFacts} row ON row.id=member."statementRowId" AND ${notDeleted("row")}`
      : sql`${sourceObservationFacts} row`;
  return sql`coalesce((
    SELECT array_agg(DISTINCT account."ledgerPartyId") FROM ${rows}
    LEFT JOIN "FinancialAccount" account ON account.id=row."accountId" AND ${notDeleted("account")}
    WHERE ${entity === "transactionImport" ? sql`member."importId"` : sql`row.id`}=${id}
  ),ARRAY[NULL::uuid])`;
}

const source: WorkSource = {
  id: "incompleteTransactionImports",
  family: "account",
  executor: decisionExecutor(PROBLEM_DECISION.incompleteTransactionImports),
  entity: "transactionImport",
  link: { kind: "record" },
  carriesGaps: true,
  reasons: [
    {
      key: "incompleteTransactionImports",
      label: "Incomplete statement imports",
    },
    {
      key: "transaction_import_coverage",
      check: "transaction_import_coverage",
      label: "Statement coverage",
    },
  ],
  candidates: async (db, scope) => {
    const incomplete = sql`(${incompleteTransactionImportsSql}) incomplete`;
    const owners = statementWorkOwners("transactionImport", sql`incomplete.id`);
    return {
      query: selectWorkCandidates(db, source, {
        entity: "transactionImport",
        id: sql`incomplete.shortcode`,
        key: sql`${"problem:incompleteTransactionImports:"}::text || incomplete.source || ':' || incomplete.fingerprint`,
        name: sql`incomplete.label`,
        owners,
        reason: sql`'Statement import retained ' || incomplete."rowCountStored"::text || ' of ' || incomplete."rowCountDeclared"::text || ' declared rows.'`,
        reasonKeys: [source.id, "transaction_import_coverage"],
      })
        .from(incomplete)
        .where(recordScope(scope, sql`incomplete.shortcode`)),
    };
  },
};

export const transactionImportWorkSources = [source];
