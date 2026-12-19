import { sql } from "drizzle-orm";

import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { PURCHASE_ORDER_IDENTITY_CONSTRAINT } from "~/server/errors/db-errors";
import { liveAliasSql } from "~/server/lib/live-row";

export type PurchaseOrderIdentityTx =
  | RepositoryQueryInput
  | Pick<RepositoryQueryClient, "execute">;

function executableOf(
  tx: PurchaseOrderIdentityTx,
): Pick<RepositoryQueryClient, "execute"> {
  return "execute" in tx ? tx : repositoryQueries(tx);
}

/**
 * Error thrown when a `"Purchase"` write attempts to enforce order identity
 * outside PostgreSQL `READ COMMITTED` isolation. Matches `ERRCODE = 'serialization_failure'`
 * (`40001`) from `cubby_guard_purchase_order_identity()`.
 */
export function createPurchaseOrderIdentityIsolationError(): Error & {
  code: "40001";
  severity: "ERROR";
} {
  return Object.assign(
    new Error("Order identity writes require read committed"),
    {
      name: "PurchaseOrderIdentityIsolationError",
      code: "40001" as const,
      severity: "ERROR" as const,
    },
  );
}

/**
 * Error thrown when two live `"Purchase"` rows share a `(vendorId, normalized orderId)`
 * without an active Member `identity` `distinct` `Decision`. Matches
 * `ERRCODE = 'unique_violation'`, `CONSTRAINT = 'Purchase_vendor_order_identity'`
 * so `isUniqueViolation(err, "Purchase_vendor_order_identity")`,
 * `isIntegrityViolation(err)`, and `translateDatabaseError(err)` handle it
 * identically to the legacy PostgreSQL constraint trigger.
 */
export function createPurchaseOrderIdentityViolationError(): Error & {
  code: "23505";
  constraint: typeof PURCHASE_ORDER_IDENTITY_CONSTRAINT;
  severity: "ERROR";
} {
  return Object.assign(
    new Error("This Vendor and printed order ID already have a Purchase"),
    {
      name: "PurchaseOrderIdentityViolationError",
      code: "23505",
      constraint: PURCHASE_ORDER_IDENTITY_CONSTRAINT,
      severity: "ERROR",
    } as const,
  );
}

/**
 * True when a `"Purchase"` column patch can create or reveal a live
 * `(vendorId, normalized orderId)` identity (changing `vendorId`, setting a
 * non-null `orderId`, or restoring a soft-deleted row via `deletedAt`).
 */
export function purchasePatchTouchesOrderIdentity(
  values: Readonly<Record<string, unknown>>,
): boolean {
  if ("vendorId" in values && values.vendorId !== undefined) return true;
  if (
    "orderId" in values &&
    values.orderId !== undefined &&
    values.orderId !== null
  ) {
    return true;
  }
  if (
    "deletedAt" in values &&
    values.deletedAt !== undefined &&
    !(values.deletedAt instanceof Date)
  ) {
    return true;
  }
  return false;
}

type LivePurchaseIdentityTarget = {
  isolation: string;
  id: string;
  vendorId: string;
  printed: string;
};

/**
 * App-owned enforcement of the `"Purchase"` `(vendorId, normalizedOrderId)`
 * uniqueness invariant (Wave C2e-1 replacement for `Purchase_vendor_order_identity`).
 *
 * Must run inside the same transaction after inserting, restoring, or updating
 * `vendorId`/`orderId` on `"Purchase"` rows:
 * 1. Normalizes `orderId` via `normalizedOrderIdSql` (`NORMALIZED_ORDER_ID_SQL`,
 *    never calling `cubby_normalized_order_id(...)`) so ICU collation `"und-x-icu"`
 *    and regex rules match PostgreSQL byte-for-byte after C2e-2 drops the SQL function.
 * 2. Skips rows where `deletedAt IS NOT NULL`, `vendorId IS NULL`, or normalized
 *    `orderId` is empty.
 * 3. Rejects non-`read committed` transactions with SQLSTATE `40001`.
 * 4. Acquires `pg_advisory_xact_lock(hashtextextended('vendor-order:' || vendorId || ':' || printed, 0))`
 *    in deterministic `(vendorId, printed)` order to serialize concurrent writers
 *    without deadlocking across multi-row batches.
 * 5. Reads a fresh `READ COMMITTED` snapshot in a subsequent statement and rejects
 *    any colliding live peer not covered by a latest Member `identity`/`distinct` `Decision`.
 */
export async function assertPurchaseVendorOrderIdentity(
  tx: PurchaseOrderIdentityTx,
  purchaseIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(purchaseIds)];
  if (uniqueIds.length === 0) return;

  const client = executableOf(tx);
  const printedExpr = normalizedOrderIdSql(sql`p."orderId"`);

  // Statement 1: inspect transaction isolation and live targets with a non-empty normalized order key.
  const targetRes = await client.execute<LivePurchaseIdentityTarget>(sql`
    SELECT
      current_setting('transaction_isolation') AS "isolation",
      p."id"::text AS "id",
      p."vendorId"::text AS "vendorId",
      ${printedExpr} AS "printed"
    FROM "Purchase" p
    WHERE p."id" = ANY(${uuidArrayParam(uniqueIds)})
      AND ${liveAliasSql("p")}
      AND p."vendorId" IS NOT NULL
      AND p."orderId" IS NOT NULL
      AND nullif(${printedExpr}, '') IS NOT NULL
  `);

  const targets = targetRes.rows;
  if (targets.length === 0) return;

  if (targets[0]!.isolation !== "read committed") {
    throw createPurchaseOrderIdentityIsolationError();
  }

  // Statement 2: acquire transaction-scoped advisory locks in deterministic
  // (vendorId, printed) order using the exact key hash shared with the legacy trigger.
  const lockPairs = new Map<string, { vendorId: string; printed: string }>();
  for (const row of targets) {
    const key = `vendor-order:${row.vendorId}:${row.printed}`;
    if (!lockPairs.has(key)) {
      lockPairs.set(key, { vendorId: row.vendorId, printed: row.printed });
    }
  }
  const sortedLockKeys = [...lockPairs.values()]
    .sort((a, b) =>
      a.vendorId < b.vendorId
        ? -1
        : a.vendorId > b.vendorId
          ? 1
          : a.printed < b.printed
            ? -1
            : a.printed > b.printed
              ? 1
              : 0,
    )
    .map(({ vendorId, printed }) => `vendor-order:${vendorId}:${printed}`);

  await client.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(locks.key, 0))
    FROM (
      SELECT key, ord
      FROM unnest(${textArrayParam(sortedLockKeys)}) WITH ORDINALITY AS keys(key, ord)
      ORDER BY ord
    ) locks
  `);

  // Statement 3: run the peer conflict scan in a separate statement after lock
  // acquisition so PostgreSQL takes a fresh READ COMMITTED snapshot that sees
  // any sibling transaction committed while we waited on the advisory lock.
  const targetPayload = targets.map(({ id, vendorId, printed }) => ({
    id,
    vendorId,
    printed,
  }));
  const peerPrintedExpr = normalizedOrderIdSql(sql`p."orderId"`);
  const conflictRes = await client.execute<{ conflict: number }>(sql`
    WITH targets("id", "vendorId", "printed") AS (
      SELECT t."id", t."vendorId", t."printed"
      FROM jsonb_to_recordset(${JSON.stringify(targetPayload)}::jsonb)
        AS t("id" uuid, "vendorId" uuid, "printed" text)
    )
    SELECT 1 AS "conflict"
    FROM targets t
    JOIN "Purchase" p
      ON p."vendorId" = t."vendorId"
     AND p."id" <> t."id"
     AND p."orderId" IS NOT NULL
     AND ${liveAliasSql("p")}
     AND md5(${peerPrintedExpr}) = md5(t."printed")
     AND ${peerPrintedExpr} = t."printed"
    WHERE NOT EXISTS (
      SELECT 1
      FROM (
        SELECT d."kind", d."actorKind"
        FROM "Decision" d
        WHERE d."channel" = ${"identity"}
          AND d."subject" = least('purchase:' || p."id"::text, 'purchase:' || t."id"::text)
          AND d."slot" = greatest('purchase:' || p."id"::text, 'purchase:' || t."id"::text)
        ORDER BY d."at" DESC, d."id" DESC
        LIMIT 1
      ) choice
      WHERE choice."kind" = ${"distinct"}
        AND choice."actorKind" = ${"member"}
    )
    LIMIT 1
  `);

  if (conflictRes.rows.length > 0) {
    throw createPurchaseOrderIdentityViolationError();
  }
}
