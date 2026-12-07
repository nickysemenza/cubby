import { PROBLEM_DECISION } from "@cubby/schemas/problems";
import { decisionExecutor } from "@cubby/schemas/work-queue";
import { sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { transactionImportRecord } from "~/server/db/retained-tables";
import { sourceObservationFacts } from "~/server/domains/transaction-import/repo/source-observation-state";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

const source: WorkSource = {
  id: "incompleteTransactionImports",
  family: "account",
  executor: decisionExecutor(PROBLEM_DECISION.incompleteTransactionImports),
  entity: null,
  link: { kind: "reason" },
  reasons: [
    {
      key: "incompleteTransactionImports",
      label: "Incomplete statement imports",
    },
  ],
  candidates: async (db, scope) => {
    if (scope.record) return null;
    const incomplete = sql`(
      SELECT
        si.id,
        si.source,
        si.label,
        si.fingerprint,
        si."rowCountDeclared" AS "rowCountDeclared",
        count(sr.id)::int AS "rowCountStored"
      FROM "TransactionImport" si
      LEFT JOIN ${transactionImportRecord} member ON member."importId" = si.id
      LEFT JOIN "SourceTransactionRecord" sr
        ON sr.id = member."statementRowId" AND ${notDeleted("sr")}
      WHERE ${notDeleted("si")} AND si."rowCountDeclared" IS NOT NULL
      GROUP BY si.id, si.source, si.label, si.fingerprint, si."rowCountDeclared", si.coverage, si."completedAt"
      HAVING count(sr.id) < si."rowCountDeclared"
        OR (si.coverage IS NOT NULL AND si."completedAt" IS NULL)
    ) incomplete`;
    const owners = sql`coalesce((
      SELECT array_agg(DISTINCT account."ledgerPartyId")
      FROM ${transactionImportRecord} member
      JOIN ${sourceObservationFacts} row
        ON row.id = member."statementRowId" AND ${notDeleted("row")}
      LEFT JOIN "FinancialAccount" account
        ON account.id = row."accountId" AND ${notDeleted("account")}
      WHERE member."importId" = incomplete.id
    ), ARRAY[NULL::uuid])`;
    return {
      query: selectWorkCandidates(db, source, {
        entity: null,
        id: null,
        key: sql`${"problem:incompleteTransactionImports:"}::text || incomplete.source || ':' || incomplete.fingerprint`,
        name: sql`incomplete.label`,
        owners,
        reason: sql`'Statement import retained ' || incomplete."rowCountStored"::text || ' of ' || incomplete."rowCountDeclared"::text || ' declared rows.'`,
        reasonKeys: [source.id],
      }).from(incomplete),
    };
  },
};

export const transactionImportWorkSources = [source];
