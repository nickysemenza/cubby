import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { eq, inArray, sql } from "drizzle-orm";

import {
  moneyPatchSql,
  type MoneyPatch,
} from "~/domains/financial-transaction/server/repo/money-patches";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { textArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransaction,
  repositoryTryEnrollBeforeCommitValidation,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import { purchase } from "~/server/db/schema";
import {
  insertPayloadWithIdentity,
  type EntityPayloadValues,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { PURCHASE_ORDER_IDENTITY_CONSTRAINT } from "~/server/errors/db-errors";
import { liveAliasSql } from "~/server/lib/live-row";

export type PurchaseOrderIdentityTx =
  | RepositoryQueryInput
  | Pick<RepositoryQueryClient, "execute">;

export type PurchaseOrderIdentitySnapshot = {
  vendorId: string | null;
  orderId: string | null;
  deletedAt: Date | null;
};

type PurchaseOrderIdentityBaseline =
  | { kind: "insert" }
  | { kind: "update"; before: PurchaseOrderIdentitySnapshot | null };

export type PurchaseOrderIdentityValidationEntry = {
  purchaseId: string;
  baseline: PurchaseOrderIdentityBaseline;
};

const PURCHASE_ORDER_IDENTITY_VALIDATION_KEY = "purchase-vendor-order-identity";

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

function normalizeValidationEntries(
  targets: readonly (string | PurchaseOrderIdentityValidationEntry)[],
): PurchaseOrderIdentityValidationEntry[] {
  // Preserve every distinct pre-write `(vendorId, orderId)` transition per
  // Purchase so a round-trip update (`ABC -> XYZ -> ABC`) still carries the
  // `XYZ` prior snapshot and triggers validation, while formatting-only chains
  // (`ABC -> Order #abc`) carry only matching priors and skip validation cleanly.
  // Any unconditional event (insert, restore, or unknown `before`) supersedes
  // conditional update entries for that Purchase.
  const forcedIds = new Set<string>();
  const byKey = new Map<string, PurchaseOrderIdentityValidationEntry>();
  for (const target of targets) {
    const entry: PurchaseOrderIdentityValidationEntry =
      typeof target === "string"
        ? { purchaseId: target, baseline: { kind: "insert" } }
        : target;
    if (forcedIds.has(entry.purchaseId)) continue;
    const unchangedCandidate =
      entry.baseline.kind === "update" &&
      entry.baseline.before !== null &&
      entry.baseline.before.deletedAt === null &&
      entry.baseline.before.vendorId !== null &&
      entry.baseline.before.orderId !== null
        ? entry.baseline.before
        : null;
    if (unchangedCandidate === null) {
      forcedIds.add(entry.purchaseId);
      const prefix = `${entry.purchaseId}\0`;
      for (const existingKey of byKey.keys()) {
        if (existingKey.startsWith(prefix)) {
          byKey.delete(existingKey);
        }
      }
      byKey.set(entry.purchaseId, {
        purchaseId: entry.purchaseId,
        baseline: { kind: "insert" },
      });
      continue;
    }
    const dedupeKey = `${entry.purchaseId}\0${unchangedCandidate.vendorId}\0${unchangedCandidate.orderId}`;
    if (!byKey.has(dedupeKey)) {
      byKey.set(dedupeKey, entry);
    }
  }
  return [...byKey.values()];
}

type LivePurchaseIdentityTarget = {
  isolation: string;
  id: string;
  vendorId: string;
  printed: string;
};

/**
 * Immediate app-owned enforcement of the `"Purchase"` `(vendorId, normalizedOrderId)`
 * uniqueness invariant (Wave C2e-1 replacement for `Purchase_vendor_order_identity`).
 *
 * 1. Normalizes `orderId` via `normalizedOrderIdSql` (`NORMALIZED_ORDER_ID_SQL`,
 *    never calling `cubby_normalized_order_id(...)`) so ICU collation `"und-x-icu"`
 *    and regex rules match PostgreSQL byte-for-byte after C2e-2 drops the SQL function.
 * 2. Skips rows where `deletedAt IS NOT NULL`, `vendorId IS NULL`, normalized
 *    `orderId` is empty, OR `baseline` proves an already-live row kept the same
 *    `(vendorId, normalizedOrderId)` — BEFORE checking transaction isolation.
 * 3. Rejects non-`read committed` transactions with SQLSTATE `40001`.
 * 4. Acquires `pg_advisory_xact_lock(hashtextextended('vendor-order:' || vendorId || ':' || printed, 0))`
 *    in deterministic `(vendorId, printed)` order to serialize concurrent writers
 *    without deadlocking across multi-row batches.
 * 5. Reads a fresh `READ COMMITTED` snapshot in a subsequent statement and rejects
 *    any target with `EXISTS(matching live peer) AND NOT EXISTS(matching live peer
 *    with latest Member identity/distinct Decision)` — exact trigger parity.
 */
export async function assertPurchaseVendorOrderIdentity(
  tx: PurchaseOrderIdentityTx,
  targets: readonly (string | PurchaseOrderIdentityValidationEntry)[],
): Promise<void> {
  const entries = normalizeValidationEntries(targets);
  if (entries.length === 0) return;

  const client = executableOf(tx);
  const entryPayload = entries.map(({ purchaseId, baseline }) => {
    const unchangedCandidate =
      baseline.kind === "update" &&
      baseline.before !== null &&
      baseline.before.deletedAt === null &&
      baseline.before.vendorId !== null &&
      baseline.before.orderId !== null
        ? baseline.before
        : null;
    return {
      id: purchaseId,
      priorVendorId: unchangedCandidate?.vendorId ?? null,
      priorOrderId: unchangedCandidate?.orderId ?? null,
    };
  });

  const printedExpr = normalizedOrderIdSql(sql`p."orderId"`);
  const priorPrintedExpr = normalizedOrderIdSql(sql`e."priorOrderId"`);

  // Statement 1: inspect transaction isolation and filter to live rows whose
  // normalized (vendorId, orderId) actually changed (or were inserted/restored).
  const targetRes = await client.execute<LivePurchaseIdentityTarget>(sql`
    WITH entries("id", "priorVendorId", "priorOrderId") AS (
      SELECT e."id", e."priorVendorId", e."priorOrderId"
      FROM jsonb_to_recordset(${JSON.stringify(entryPayload)}::jsonb)
        AS e("id" uuid, "priorVendorId" uuid, "priorOrderId" text)
    )
    SELECT DISTINCT
      current_setting('transaction_isolation') AS "isolation",
      p."id"::text AS "id",
      p."vendorId"::text AS "vendorId",
      ${printedExpr} AS "printed"
    FROM entries e
    JOIN "Purchase" p ON p."id" = e."id"
    WHERE ${liveAliasSql("p")}
      AND p."vendorId" IS NOT NULL
      AND p."orderId" IS NOT NULL
      AND nullif(${printedExpr}, '') IS NOT NULL
      AND NOT (
        e."priorVendorId" IS NOT NULL
        AND e."priorOrderId" IS NOT NULL
        AND e."priorVendorId" = p."vendorId"
        AND ${priorPrintedExpr} = ${printedExpr}
      )
  `);

  const liveTargets = targetRes.rows;
  if (liveTargets.length === 0) return;

  if (liveTargets[0]!.isolation !== "read committed") {
    throw createPurchaseOrderIdentityIsolationError();
  }

  // Statement 2: acquire transaction-scoped advisory locks in deterministic
  // (vendorId, printed) order using the exact key hash shared with the legacy trigger.
  const lockPairs = new Map<string, { vendorId: string; printed: string }>();
  for (const row of liveTargets) {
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
  // acquisition so PostgreSQL takes a fresh READ COMMITTED snapshot. Matches
  // `cubby_guard_purchase_order_identity()`'s exact target-level
  // `EXISTS(matching peer) AND NOT EXISTS(authorized matching peer)` check.
  const targetPayload = liveTargets.map(({ id, vendorId, printed }) => ({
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
    WHERE EXISTS (
      SELECT 1
      FROM "Purchase" p
      WHERE p."vendorId" = t."vendorId"
        AND p."id" <> t."id"
        AND p."orderId" IS NOT NULL
        AND ${liveAliasSql("p")}
        AND md5(${peerPrintedExpr}) = md5(t."printed")
        AND ${peerPrintedExpr} = t."printed"
    )
    AND NOT EXISTS (
      SELECT 1
      FROM "Purchase" p
      JOIN LATERAL (
        SELECT d."kind", d."actorKind"
        FROM "Decision" d
        WHERE d."channel" = ${"identity"}
          AND d."subject" = least('purchase:' || p."id"::text, 'purchase:' || t."id"::text)
          AND d."slot" = greatest('purchase:' || p."id"::text, 'purchase:' || t."id"::text)
        ORDER BY d."at" DESC, d."id" DESC
        LIMIT 1
      ) choice
        ON choice."kind" = ${"distinct"}
       AND choice."actorKind" = ${"member"}
      WHERE p."vendorId" = t."vendorId"
        AND p."id" <> t."id"
        AND p."orderId" IS NOT NULL
        AND ${liveAliasSql("p")}
        AND md5(${peerPrintedExpr}) = md5(t."printed")
        AND ${peerPrintedExpr} = t."printed"
    )
    LIMIT 1
  `);

  if (conflictRes.rows.length > 0) {
    throw createPurchaseOrderIdentityViolationError();
  }
}

/**
 * Schedule vendor+order identity validation to run once in the `"validation"`
 * phase before the outermost enclosing `withTransaction` commits (preserving
 * `DEFERRABLE INITIALLY DEFERRED` semantics for multi-statement swaps,
 * savepoint rollbacks, and combined update+soft-delete sequences). Falls back
 * to immediate validation when invoked on a bare transaction outside `withTransaction`.
 */
export async function deferPurchaseVendorOrderIdentity(
  tx: PurchaseOrderIdentityTx,
  targets: readonly (string | PurchaseOrderIdentityValidationEntry)[],
): Promise<void> {
  const entries = normalizeValidationEntries(targets);
  if (entries.length === 0) return;
  const enrolled = repositoryTryEnrollBeforeCommitValidation(tx, {
    key: PURCHASE_ORDER_IDENTITY_VALIDATION_KEY,
    items: entries,
    flush: (commitTx, allItems) =>
      assertPurchaseVendorOrderIdentity(commitTx, allItems),
  });
  if (!enrolled) {
    await assertPurchaseVendorOrderIdentity(tx, entries);
  }
}

/* -------------------------------------------------------------------------- */
/* Owning guarded `"Purchase"` write helpers                                  */
/* -------------------------------------------------------------------------- */

function isRepositoryTransaction(
  client: RepositoryQueryClient,
): client is RepositoryQueryTransaction {
  return "rollback" in client;
}

/**
 * Ensure `"Purchase"` DML and order-identity validation execute inside one
 * transaction so advisory locks hold through commit and validation failures
 * roll back the write atomically. Existing transactions (including
 * transaction-bound `Database` handles) are joined directly with no extra
 * savepoint; pooled handles open a `repositoryTransaction`.
 */
function inPurchaseWriteTransaction<T>(
  db: RepositoryQueryInput,
  run: (tx: RepositoryQueryTransaction) => Promise<T>,
): Promise<T> {
  if ("rollback" in db) return run(db);
  const client = repositoryQueries(db);
  if (isRepositoryTransaction(client)) return run(client);
  return repositoryTransaction(db, run);
}

/** Insert a `"Purchase"` row with its `"Entity"` identity and schedule order-identity validation. */
export async function insertPurchaseWithIdentity(
  db: RepositoryQueryInput,
  values: EntityPayloadValues<typeof purchase>,
): Promise<typeof purchase.$inferSelect> {
  return inPurchaseWriteTransaction(db, async (tx) => {
    const created = await insertPayloadWithIdentity(
      tx,
      purchase,
      "purchase",
      values,
    );
    await deferPurchaseVendorOrderIdentity(tx, [
      { purchaseId: created.id, baseline: { kind: "insert" } },
    ]);
    return created;
  });
}

/**
 * Update a single `"Purchase"` row and schedule order-identity validation when
 * identity columns are touched. Captures the authoritative row-locked `OLD`
 * `(vendorId, orderId, deletedAt)` inside the transaction right before the
 * `UPDATE` (`FOR NO KEY UPDATE`) so an unlocked or stale caller snapshot can
 * never suppress conflict validation.
 */
export async function updatePurchaseRowWithOrderIdentity(
  db: RepositoryQueryInput,
  id: string,
  values: Partial<typeof purchase.$inferInsert>,
): Promise<typeof purchase.$inferSelect | undefined> {
  return inPurchaseWriteTransaction(db, async (tx) => {
    const purchaseId = parseEntityId("purchase", id);
    const touchesIdentity = purchasePatchTouchesOrderIdentity(values);
    const [lockedBefore] = touchesIdentity
      ? await tx
          .select({
            vendorId: purchase.vendorId,
            orderId: purchase.orderId,
            deletedAt: purchase.deletedAt,
          })
          .from(purchase)
          .where(eq(purchase.id, purchaseId))
          .for("no key update")
      : [];
    const [row] = await tx
      .update(purchase)
      .set(values)
      .where(eq(purchase.id, purchaseId))
      .returning();
    if (row && touchesIdentity) {
      await deferPurchaseVendorOrderIdentity(tx, [
        {
          purchaseId: id,
          baseline: { kind: "update", before: lockedBefore ?? null },
        },
      ]);
    }
    return row;
  });
}

/**
 * Batch-patch `"Purchase"` rows via `moneyPatchSql` and schedule order-identity
 * validation for identity-touching patches. Captures authoritative row-locked
 * `OLD` snapshots (`ORDER BY id FOR NO KEY UPDATE`) inside the transaction right
 * before the `UPDATE` so stale caller snapshots can never skip validation.
 */
export async function patchPurchaseRowsWithOrderIdentity(
  db: RepositoryQueryInput,
  patches: MoneyPatch[],
): Promise<void> {
  if (patches.length === 0) return;
  return inPurchaseWriteTransaction(db, async (tx) => {
    const identityIds = [
      ...new Set(
        patches
          .filter((patch) => purchasePatchTouchesOrderIdentity(patch.values))
          .map((patch) => parseEntityId("purchase", patch.id)),
      ),
    ].sort();
    const lockedBeforeById = new Map<string, PurchaseOrderIdentitySnapshot>();
    if (identityIds.length > 0) {
      const lockedRows = await tx
        .select({
          id: purchase.id,
          vendorId: purchase.vendorId,
          orderId: purchase.orderId,
          deletedAt: purchase.deletedAt,
        })
        .from(purchase)
        .where(inArray(purchase.id, identityIds))
        .orderBy(purchase.id)
        .for("no key update");
      for (const row of lockedRows) {
        lockedBeforeById.set(row.id, {
          vendorId: row.vendorId,
          orderId: row.orderId,
          deletedAt: row.deletedAt,
        });
      }
    }
    await tx.execute(moneyPatchSql(purchase, patches));
    if (identityIds.length > 0) {
      await deferPurchaseVendorOrderIdentity(
        tx,
        identityIds.map((purchaseId) => ({
          purchaseId,
          baseline: {
            kind: "update",
            before: lockedBeforeById.get(purchaseId) ?? null,
          },
        })),
      );
    }
  });
}

/** Restore soft-deleted `"Purchase"` rows (`deletedAt = NULL`) and schedule order-identity validation. */
export async function restorePurchasesWithOrderIdentity(
  db: RepositoryQueryInput,
  ids: readonly PurchaseId[],
  updatedAt: Date,
): Promise<void> {
  if (ids.length === 0) return;
  return inPurchaseWriteTransaction(db, async (tx) => {
    await tx
      .update(purchase)
      .set({ deletedAt: null, updatedAt })
      .where(inArray(purchase.id, [...ids]));
    await deferPurchaseVendorOrderIdentity(
      tx,
      ids.map((purchaseId) => ({
        purchaseId,
        baseline: { kind: "update", before: null },
      })),
    );
  });
}

/** Soft-delete `"Purchase"` rows (`deletedAt = at`). Soft-deletion cannot introduce a live duplicate. */
export async function softDeletePurchasesWithOrderIdentity(
  db: RepositoryQueryInput,
  ids: readonly PurchaseId[],
  deletedAt: Date,
): Promise<void> {
  if (ids.length === 0) return;
  return inPurchaseWriteTransaction(db, async (tx) => {
    await tx
      .update(purchase)
      .set({ deletedAt, updatedAt: deletedAt })
      .where(inArray(purchase.id, [...ids]));
  });
}
