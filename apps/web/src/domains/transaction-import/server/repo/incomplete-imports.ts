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
  const ctes =
    ids === undefined
      ? sql`
  WITH stored_counts AS MATERIALIZED (
    SELECT member."importId" AS import_id, count(*)::int AS stored_count
    FROM ${transactionImportRecord} member
    JOIN "SourceTransactionRecord" sr
      ON sr.id = member."statementRowId" AND ${notDeleted("sr")}
    GROUP BY member."importId"
  )`
      : sql`
  WITH target_imports AS MATERIALIZED (
    SELECT si.id, si.source, si.coverage, si."completedAt", si."createdAt"
    FROM "TransactionImport" si
    WHERE ${notDeleted("si")}
      AND si."rowCountDeclared" IS NOT NULL
      AND si.id = ANY(${uuidArrayParam(ids)})
  ),
  relevant_import_ids AS MATERIALIZED (
    SELECT t.id AS import_id
    FROM target_imports t
    UNION
    SELECT newer.id AS import_id
    FROM target_imports t
    JOIN "TransactionImport" newer
      ON newer.id <> t.id
     AND ${notDeleted("newer")}
     AND newer."completedAt" IS NOT NULL
     AND newer.source = t.source
     AND newer.coverage = t.coverage
     AND newer."createdAt" >= t."createdAt"
     AND newer."rowCountDeclared" IS NOT NULL
    WHERE t.coverage IS NOT NULL AND t."completedAt" IS NULL
  ),
  stored_counts AS MATERIALIZED (
    SELECT member."importId" AS import_id, count(*)::int AS stored_count
    FROM ${transactionImportRecord} member
    JOIN relevant_import_ids rel ON rel.import_id = member."importId"
    JOIN "SourceTransactionRecord" sr
      ON sr.id = member."statementRowId" AND ${notDeleted("sr")}
    GROUP BY member."importId"
  )`;

  const baseFrom =
    ids === undefined
      ? sql`"TransactionImport" si`
      : sql`target_imports ti
  JOIN "TransactionImport" si ON si.id = ti.id`;
  const baseWhere =
    ids === undefined
      ? sql`${notDeleted("si")} AND si."rowCountDeclared" IS NOT NULL AND`
      : sql.empty();

  return sql`${ctes}
  SELECT
    si.id, si.shortcode,
    si.source,
    si.label,
    si.fingerprint,
    si."rowCountDeclared" AS "rowCountDeclared",
    coalesce(sc.stored_count, 0)::int AS "rowCountStored"
  FROM ${baseFrom}
  LEFT JOIN stored_counts sc ON sc.import_id = si.id
  WHERE ${baseWhere} (
      coalesce(sc.stored_count, 0) < si."rowCountDeclared"
      OR (si.coverage IS NOT NULL AND si."completedAt" IS NULL)
    )
    AND NOT (
      si.coverage IS NOT NULL AND si."completedAt" IS NULL AND EXISTS (
        SELECT 1
        FROM "TransactionImport" newer
        LEFT JOIN stored_counts sc2 ON sc2.import_id = newer.id
        WHERE newer.id <> si.id
          AND ${notDeleted("newer")}
          AND newer."completedAt" IS NOT NULL
          AND newer.source = si.source
          AND newer.coverage = si.coverage
          AND newer."createdAt" >= si."createdAt"
          AND (
            newer."rowCountDeclared" IS NULL
            OR coalesce(sc2.stored_count, 0) >= newer."rowCountDeclared"
          )
      )
    )
  `;
}

export const incompleteTransactionImportsSql =
  buildIncompleteTransactionImportsSql();
