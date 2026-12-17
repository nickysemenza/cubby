import { sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { transactionImportRecord } from "~/server/db/retained-tables";

/**
 * Provider exports whose stored rows fall short of what the client declared,
 * or coverage-window imports that never completed. Shared by quality, the
 * Problems detector and the Work source.
 *
 * A coverage retry mints a new fingerprint rather than resuming the stalled
 * attempt, so once a later live import completes the exact same
 * `(source, coverage)` window with every declared row stored, the earlier
 * unfinished attempt is superseded. It stays live as provenance for its
 * `TransactionImportRecord` members; it just stops being reported.
 *
 * The optional IDs scope the imports being checked before membership is
 * counted. A matching retry can be outside that set.
 */
export function buildIncompleteTransactionImportsSql(ids?: readonly string[]) {
  return sql`
  SELECT
    si.id, si.shortcode,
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
    ${ids === undefined ? sql.empty() : sql`AND si.id = ANY(${uuidArrayParam(ids)})`}
    AND NOT (
      si.coverage IS NOT NULL AND si."completedAt" IS NULL AND EXISTS (
        SELECT 1
        FROM "TransactionImport" newer
        WHERE newer.id <> si.id
          AND ${notDeleted("newer")}
          AND newer."completedAt" IS NOT NULL
          AND newer.source = si.source
          AND newer.coverage = si.coverage
          AND newer."createdAt" >= si."createdAt"
          AND (
            newer."rowCountDeclared" IS NULL
            OR (
              SELECT count(sr2.id)
              FROM ${transactionImportRecord} member2
              JOIN "SourceTransactionRecord" sr2
                ON sr2.id = member2."statementRowId" AND ${notDeleted("sr2")}
              WHERE member2."importId" = newer.id
            ) >= newer."rowCountDeclared"
          )
      )
    )
  GROUP BY si.id, si.source, si.label, si.fingerprint, si."rowCountDeclared", si.coverage, si."completedAt"
  HAVING count(sr.id) < si."rowCountDeclared"
    OR (si.coverage IS NOT NULL AND si."completedAt" IS NULL)
  `;
}

export const incompleteTransactionImportsSql =
  buildIncompleteTransactionImportsSql();
