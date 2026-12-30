import { getTableName, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import {
  sweepMarker,
  tableDirtyCompute,
} from "~/server/db/derived-compute-names";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedReceiptOutcomeSchema,
} from "~/server/db/derived-write-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries as getDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-tables";

type ReceiptOutcome = z.infer<typeof derivedReceiptOutcomeSchema>;

export const receiptOutcomeSql = (outcome: ReceiptOutcome) =>
  sqlEnumConstant(derivedReceiptOutcomeSchema, outcome);

const countSql = (outcome: ReceiptOutcome) =>
  sql`count(*) FILTER (WHERE outcome = ${receiptOutcomeSql(outcome)})`;

/** The one table whose bulk edits leave receipts (`stableOwnerKinds`). */
const RECEIPT_COMPUTE = tableDirtyCompute("DataException");
const QUALITY_SUFFIX = ".dataQuality";
const broadId = sql`${DERIVED_BROAD_ENTITY_ID}::uuid`;
const payloadKinds = new Map(
  Object.entries(SHORTCODE_TABLE).map(([kind, table]) => [
    tableDirtyCompute(getTableName(table)),
    kind,
  ]),
);

/**
 * Settle the owners `page` selects as `("entityId", "observedSnapshot",
 * outcome)` in every receipt waiting on them, in the caller's transaction. A
 * receipt whose write that snapshot did not see stays pending: its rows still
 * owe a refresh. So does one from this very transaction, which the snapshot
 * cannot place before or after the read.
 *
 * Overlapping settlements lock targets in the same order. `shared` ranks
 * only the targets this statement deleted after acquiring those locks.
 */
export async function settleWriteReceipts(
  db: RepositoryQueryInput,
  page: SQL,
): Promise<void> {
  await getDb(db).execute(sql`
    WITH page AS MATERIALIZED (${page}), locked AS MATERIALIZED (
      SELECT t."entityId", t."receiptId", page.outcome
      FROM "DerivedWriteReceiptTarget" t
      JOIN page ON page."entityId" = t."entityId"
      JOIN "DerivedWriteReceipt" r ON r.id = t."receiptId"
      WHERE page.outcome IS NOT NULL
        AND pg_visible_in_snapshot(r.xid, page."observedSnapshot")
        AND r.xid IS DISTINCT FROM pg_current_xact_id_if_assigned()
      ORDER BY t."entityId", t."receiptId"
      FOR UPDATE OF t
    ), settled AS (
      DELETE FROM "DerivedWriteReceiptTarget" t USING locked
      WHERE t."entityId" = locked."entityId" AND t."receiptId" = locked."receiptId"
      RETURNING t."entityId", t."receiptId", locked.outcome
    ), ranked AS (
      SELECT "receiptId", outcome,
        row_number() OVER (PARTITION BY "entityId" ORDER BY "receiptId") > 1 AS shared
      FROM settled
    )
    INSERT INTO "DerivedWriteReceiptSettlement"
      ("receiptId", changed, unchanged, removed, superseded, shared)
    SELECT "receiptId", ${countSql("changed")}, ${countSql("unchanged")},
      ${countSql("removed")}, ${countSql("superseded")}, count(*) FILTER (WHERE shared)
    FROM ranked GROUP BY "receiptId"`);
}

/** Whether forgetting `compute`'s dirty rows can end what a receipt waits on. */
const dischargesReceipts = (compute: string): boolean =>
  compute === RECEIPT_COMPUTE ||
  (compute.startsWith(sweepMarker("")) && compute.endsWith(QUALITY_SUFFIX));

const ownerGone = sql`NOT EXISTS (
  SELECT FROM "Entity" live WHERE live.id = owner."entityId"
    AND live.kind = owner.kind AND ${notDeleted("live")} AND live."mergedIntoId" IS NULL
)`;

/**
 * Run `forget` (a DELETE from `DerivedDirtyTarget` aliased as `d`) in the
 * caller's transaction to find owners whose last refresh may have finished.
 * ID work looks up only the owners named by the deleted rows. A broad sweep
 * covers its kind, and a broad exception write covers all receipt owners.
 * A payload tombstone can also end the wait if a sweep skipped the owner,
 * then the owner briefly returned before its sweep marker was cleared.
 */
export async function forgetDirtyRows(
  db: RepositoryQueryInput,
  computes: readonly string[],
  forget: SQL,
  lifecycleComputes: readonly string[] = [],
): Promise<void> {
  const lifecycle = Object.fromEntries(
    lifecycleComputes.flatMap((compute) => {
      const kind = payloadKinds.get(compute);
      return kind ? [[compute, kind]] : [];
    }),
  );
  if (!computes.some(dischargesReceipts) && !Object.keys(lifecycle).length) {
    await getDb(db).execute(forget);
    return;
  }
  const { rows: candidates } = await getDb(db).execute<{
    entityId: string;
    kind: string;
  }>(sql`
    WITH forgotten AS (${forget} RETURNING d.compute, d."entityId", d.previous, d.op, d.columns),
    relevant AS MATERIALIZED (
      SELECT f.*, CASE
        WHEN f.compute LIKE ${sweepMarker(`%${QUALITY_SUFFIX}`)}
          THEN split_part(split_part(f.compute, ':', 2), '.', 1)
        WHEN f.op = ${"delete"} OR f.columns IS NULL OR 'deletedAt' = ANY(f.columns)
          THEN ${JSON.stringify(lifecycle)}::jsonb ->> f.compute
      END AS kind
      FROM forgotten f
      WHERE EXISTS (SELECT FROM "DerivedWriteReceiptTarget")
    ), ids AS (
      SELECT "entityId" AS id FROM relevant
      WHERE kind IS NOT NULL AND "entityId" <> ${broadId}
      UNION
      SELECT e."entityId" FROM relevant f JOIN "DataException" e ON e.id = f."entityId"
      WHERE f.compute = ${RECEIPT_COMPUTE}
      UNION
      SELECT prior.id::uuid FROM relevant f
      CROSS JOIN LATERAL jsonb_array_elements_text(f.previous -> 'entityId') AS prior(id)
      WHERE f.compute = ${RECEIPT_COMPUTE} AND f."entityId" <> ${broadId}
    ), owners AS (
      SELECT t."entityId", t.kind FROM ids JOIN "DerivedWriteReceiptTarget" t ON t."entityId" = ids.id
      UNION
      SELECT t."entityId", t.kind FROM relevant f JOIN "DerivedWriteReceiptTarget" t ON t.kind = f.kind
      WHERE f."entityId" = ${broadId}
      UNION
      SELECT t."entityId", t.kind FROM "DerivedWriteReceiptTarget" t
      WHERE EXISTS (
        SELECT FROM relevant WHERE compute = ${RECEIPT_COMPUTE} AND "entityId" = ${broadId}
      )
    ) SELECT "entityId", kind FROM owners`);
  if (!candidates.length) return;

  // Serialize finishers before checking liveness. A candidate can be deleted
  // again while this transaction still owns its cleared marker. The last
  // finisher reads a fresh snapshot and sees the other finisher's commit.
  await getDb(db).execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('cubby:derived-receipts'))`,
  );
  // Wait for a competing publication. If it rolls back, this finisher must
  // settle the targets itself. A restore after removal becomes its own edit.
  await settleWriteReceipts(
    db,
    sql`SELECT owner."entityId", pg_current_snapshot() AS "observedSnapshot", ${receiptOutcomeSql("removed")} AS outcome
      FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb) AS owner("entityId" uuid, kind text)
      WHERE ${ownerGone} AND NOT EXISTS (
        SELECT FROM "DerivedDirtyTarget" d WHERE d.compute = ${RECEIPT_COMPUTE}
          AND d."entityId" = ${broadId}
      ) AND NOT EXISTS (
        SELECT FROM "DataException" e JOIN "DerivedDirtyTarget" d
          ON d.compute = ${RECEIPT_COMPUTE} AND d."entityId" = e.id
        WHERE e."entityId" = owner."entityId"
      ) AND NOT EXISTS (
        SELECT FROM "DerivedDirtyTarget" d WHERE d.compute = ${RECEIPT_COMPUTE}
          AND (d.previous -> 'entityId') ? owner."entityId"::text
      ) AND NOT EXISTS (
        SELECT FROM "DerivedDirtyTarget" d
        WHERE d.compute = ${sweepMarker("")} || owner.kind || ${QUALITY_SUFFIX}
          AND d."entityId" IN (owner."entityId", ${broadId})
      )`,
  );
}
