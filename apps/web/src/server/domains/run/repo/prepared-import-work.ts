import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import { preparePurchaseImportOut } from "@cubby/schemas/purchase-import";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { PREPARED_IMPORT_WAIT } from "~/server/domains/run/repo/run-execution";
import { publishWorkGap } from "~/server/kernel/work-publication";

export const PREPARED_IMPORT_PRODUCTS =
  "A member or member session must supply Product resolutions for the affected import lines";

export function preparedImportReady(
  preparation: z.output<typeof preparePurchaseImportOut>,
) {
  return (
    preparation.orders.length > 0 &&
    preparation.orders.every((order) =>
      order.lines.every((line) => !line.requiresProductResolution),
    )
  );
}

export async function publishPreparedImport(
  db: Database,
  runId: RunId,
  preparation: z.output<typeof preparePurchaseImportOut> | null,
  since = new Date().toISOString(),
) {
  if (preparation) {
    const { rows } = await repositoryQueries(db).execute<{
      present: number;
    }>(sql`
      SELECT 1 AS present FROM "RunOperation" o
      WHERE o."runId" = ${runId}::uuid AND o.kind = 'commit_purchase_import' LIMIT 1
    `);
    if (rows.length) return;
  }
  const ready = preparation && preparedImportReady(preparation);
  return publishWorkGap(
    db,
    { kind: PREPARED_IMPORT_SCOPE, key: runId },
    preparation
      ? {
          kind: ready ? "decision" : "evidence",
          input: ready ? PREPARED_IMPORT_WAIT : PREPARED_IMPORT_PRODUCTS,
          actor: ready ? "agent" : "source:prepared Product evidence",
          workClass: ready ? "agent_work" : "evidence_wait",
          since,
          until: null,
          inputHash: null,
          actions: [],
        }
      : null,
  );
}

/** Pick up receipts from the active Run roster and retire projections of ended Runs. */
export async function repairPreparedImportWork(db: Database) {
  await repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    await q.execute(sql`
      DELETE FROM "ScopeState" s WHERE s."scopeKind" = ${PREPARED_IMPORT_SCOPE}
        AND s.rules = 'work-publication' AND NOT EXISTS (
          SELECT FROM "Run" r WHERE r.id = s."scopeKey"::uuid AND ${notDeleted("r")}
            AND r."retiredAt" IS NULL AND r.status IN (${"running"}, ${"paused"}, ${"paused_auth"})
        )
    `);
    const { rows } = await q.execute<{
      id: string;
      result: unknown;
      at: string;
    }>(sql`
      SELECT r.id, receipt.result, receipt.at FROM "Run" r
      JOIN LATERAL (
        SELECT o.result, to_char(o."completedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
        FROM "RunOperation" o WHERE o."runId"=r.id AND o.kind='prepare_purchase_import'
          AND o.state=${"completed"} AND o.result IS NOT NULL
        ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1
      ) receipt ON true
      WHERE r.purpose=${"file_import"} AND r.status=${"running"} AND r."retiredAt" IS NULL AND ${notDeleted("r")}
        AND NOT EXISTS (SELECT FROM "ScopeState" s WHERE s."scopeKind"=${PREPARED_IMPORT_SCOPE} AND s."scopeKey"=r.id::text
          AND (s."mergedIntoKey" IS NOT NULL OR s.gaps->0->>'workClass' IS DISTINCT FROM ${"evidence_wait"}
            OR s."firstGap" = ${PREPARED_IMPORT_PRODUCTS}))
        AND NOT EXISTS (SELECT FROM "RunOperation" o WHERE o."runId"=r.id AND o.kind='commit_purchase_import')
      ORDER BY r.id LIMIT 100 FOR NO KEY UPDATE OF r SKIP LOCKED
    `);
    for (const row of rows) {
      const preparation = preparePurchaseImportOut.safeParse(row.result);
      if (preparation.success)
        await publishPreparedImport(
          tx,
          runEntityId.parse(row.id),
          preparation.data,
          row.at,
        );
    }
  });
}
