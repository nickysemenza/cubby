import {
  financialAccountCardNumbers,
  financialAccountIdentity,
  financialAccountSourceAliases,
} from "@cubby/schemas/financial-account";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ProblemItem } from "@cubby/schemas/problems-raw-read";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { transactionImportRecord } from "~/server/db/retained-tables";

/** Finance JSON is evidence received from imports/MCP; one malformed legacy row
 * must produce a defect, never make the complete Problems scan unavailable. */
export async function findInvalidFinancialJson(
  db: Database,
): Promise<ProblemItem<"invalidFinancialJson">[]> {
  const result = await getDb(db).execute<{
    entity: "financialAccount" | "financialTransaction";
    id: string;
    identity?: unknown;
    sourceAliases?: unknown;
    cardNumbers?: unknown;
  }>(sql`
    SELECT ${"financialAccount"}::text AS entity, fa.shortcode AS id, fa.identity, fa."sourceAliases", fa."cardNumbers"
    FROM "FinancialAccount" fa WHERE ${notDeleted("fa")}
  `);
  // Settlement references are EntityExternalId rows now; only the account's
  // JSON columns can hold malformed JSON.
  const problems: ProblemItem<"invalidFinancialJson">[] = [];
  for (const row of result.rows) {
    const checks = [
      ["identity", financialAccountIdentity.safeParse(row.identity)],
      [
        "sourceAliases",
        financialAccountSourceAliases.safeParse(row.sourceAliases),
      ],
      ["cardNumbers", financialAccountCardNumbers.safeParse(row.cardNumbers)],
    ] as const;
    for (const [field, parsed] of checks)
      if (!parsed.success)
        problems.push({
          entity: "financialAccount",
          id: parseShortcodeFor("financialAccount", row.id),
          field,
          message: parsed.error.issues[0]?.message ?? "Invalid JSON",
        });
  }
  return problems;
}

export async function findDuplicateFinancialAccountSourceAliases(
  db: Database,
): Promise<ProblemItem<"duplicateFinancialAccountSourceAliases">[]> {
  const result = await getDb(db).execute<{
    source: string;
    externalAccountId: string;
    accountIds: string[];
  }>(sql`
    SELECT a->>'source' AS source, a->>'externalAccountId' AS "externalAccountId", array_agg(fa.shortcode) AS "accountIds"
    FROM "FinancialAccount" fa CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(fa."sourceAliases") = 'array' THEN fa."sourceAliases" ELSE '[]'::jsonb END) a
    WHERE ${notDeleted("fa")} AND a->>'externalAccountId' IS NOT NULL
    GROUP BY a->>'source', a->>'externalAccountId'
    HAVING count(*) > 1
  `);
  return result.rows.map((row) => ({
    ...row,
    accountIds: row.accountIds.map((id) =>
      parseShortcodeFor("financialAccount", id),
    ),
  }));
}

/**
 * Provider exports whose stored rows fall short of what the client declared —
 * a chunked ingest that stopped partway, which otherwise looks exactly like a
 * complete import that happened to be short.
 *
 * Deliberately the only statement-ledger detector: unmatched rows are the drift
 * worklist, not defects, and 15k of them here would make Problems unusable.
 */
export async function findIncompleteTransactionImports(
  db: Database,
): Promise<ProblemItem<"incompleteTransactionImports">[]> {
  const result = await getDb(db).execute<{
    source: string;
    label: string;
    fingerprint: string;
    rowCountDeclared: number;
    rowCountStored: number;
  }>(sql`
    SELECT si.source, si.label, si.fingerprint,
           si."rowCountDeclared" AS "rowCountDeclared",
           count(sr.id)::int AS "rowCountStored"
    FROM "TransactionImport" si
    LEFT JOIN ${transactionImportRecord} member ON member."importId" = si.id
    LEFT JOIN "SourceTransactionRecord" sr
      ON sr.id = member."statementRowId" AND ${notDeleted("sr")}
    WHERE ${notDeleted("si")} AND si."rowCountDeclared" IS NOT NULL
    GROUP BY si.id, si.source, si.label, si.fingerprint, si."rowCountDeclared"
    HAVING count(sr.id) < si."rowCountDeclared"
  `);
  return result.rows.map((row) => ({
    source: row.source,
    label: row.label,
    fingerprint: row.fingerprint,
    rowCountDeclared: Number(row.rowCountDeclared),
    rowCountStored: Number(row.rowCountStored),
  }));
}
