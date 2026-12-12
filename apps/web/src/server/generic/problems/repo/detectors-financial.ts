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
import { loadFinancialProblemHooks } from "~/server/entity-kernel/plugins";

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

/**
 * Provider exports whose stored rows fall short of what the client declared —
 * a chunked ingest that stopped partway, which otherwise looks exactly like a
 * complete import that happened to be short — plus unfinished coverage windows
 * no later completed import has superseded.
 *
 * Deliberately the only statement-ledger detector: unmatched rows are the drift
 * worklist, not defects, and 15k of them here would make Problems unusable.
 */
export async function findIncompleteTransactionImports(
  db: Database,
): Promise<ProblemItem<"incompleteTransactionImports">[]> {
  const { incompleteTransactionImportsSql } = await loadFinancialProblemHooks();
  const result = await getDb(db).execute<{
    source: string;
    label: string;
    fingerprint: string;
    rowCountDeclared: number;
    rowCountStored: number;
  }>(incompleteTransactionImportsSql);
  return result.rows.map((row) => ({
    source: row.source,
    label: row.label,
    fingerprint: row.fingerprint,
    rowCountDeclared: Number(row.rowCountDeclared),
    rowCountStored: Number(row.rowCountStored),
  }));
}
