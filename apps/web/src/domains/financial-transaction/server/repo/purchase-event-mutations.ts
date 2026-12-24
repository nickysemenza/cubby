import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { type ExpenseId, parseEntityId } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/values/shortcode";
import {
  and,
  eq,
  getTableColumns,
  isNull,
  sql,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { allocationSetViolation } from "~/domains/financial-transaction/server/policy/allocation-set";
import type {
  purchaseEventTables,
  PurchaseEventTable,
} from "~/domains/financial-transaction/server/repo/purchase-event-records";
import { purchaseEventTables as purchaseEventTablesImported } from "~/domains/financial-transaction/server/repo/purchase-event-records";
import {
  deferPurchaseVendorOrderIdentity,
  insertPurchaseWithIdentity,
  patchPurchaseRowsWithOrderIdentity,
  purchasePatchTouchesOrderIdentity,
  updatePurchaseRowWithOrderIdentity,
  type PurchaseOrderIdentitySnapshot,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import { assignmentKind } from "~/server/ai/fields/repo/plan";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  isTransaction,
  unwrapDb,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock, withMoneyScope } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntry,
  logAuditEntries,
  type AuditEntryInput,
} from "~/server/generic/audit-log/repo/audit-log";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { jsonSnapshot } from "~/server/lib/canonical-json";

import {
  distinctRuns,
  insertMoneyAssignments,
  moneyPatchSql,
  type MoneyPatch,
} from "./money-patches";
import {
  beforeExpenseRemoval,
  enqueueSpendingPredictions,
  refreshPriorExpenseMatches,
} from "./spending-predictions";

type Table<K extends PurchaseEventTable> =
  (typeof purchaseEventTables)[K]["table"];
type SavedMap = {
  purchase: InferSelectModel<Table<"purchase">> & {
    shortcode: import("@cubby/schemas/values/shortcode").ShortcodeFor<"purchase">;
  };
  expense: InferSelectModel<Table<"expense">> & {
    shortcode: import("@cubby/schemas/values/shortcode").ShortcodeFor<"expense">;
  };
  ExpenseAttribution: InferSelectModel<Table<"ExpenseAttribution">>;
  FinancialTransactionAllocation: InferSelectModel<
    Table<"FinancialTransactionAllocation">
  >;
};
type Saved<K extends PurchaseEventTable> = SavedMap[K];

const serializeAuditValue = (value: unknown) =>
  typeof value === "bigint"
    ? value.toString()
    : value instanceof Date
      ? value.toISOString()
      : value;

export function purchaseEventAuditDiff(
  before: Record<string, unknown>,
  patchEntries: readonly (readonly [string, unknown])[],
) {
  const beforeAudit: Record<string, unknown> = {};
  const afterAudit: Record<string, unknown> = {};
  const fields: string[] = [];
  for (const [field, value] of patchEntries) {
    fields.push(field);
    beforeAudit[field] = serializeAuditValue(before[field]);
    afterAudit[field] = serializeAuditValue(value);
  }
  return computeChanges(beforeAudit, afterAudit, fields);
}

// Reconciliation inserts directly so each line can cite its own source
// decisions. Project the same business fields as the money writer, plus
// immutable origin links that cannot be changed by an ordinary edit.
export function createdMoneyChanges<K extends "purchase" | "expense">(
  entity: K,
  row: InferSelectModel<Table<K>>,
) {
  const { columns } = purchaseEventTablesImported[entity].target;
  const origin = entity === "expense" ? "offsetsExpenseId" : "runId";
  return purchaseEventAuditDiff(
    {},
    Object.entries(row).filter(
      ([field, value]) =>
        value != null && (field === origin || columns.includes(field)),
    ),
  );
}

/** Verifies `allocationSetViolation` for all affected transactions before mutating allocations. */
async function assertAllocationConservation(
  tx: Database,
  transactionIds: readonly string[],
  computeNextForTransaction: (
    transactionId: string,
    currentLive: (typeof financialTransactionAllocation.$inferSelect)[],
  ) => Array<{ purchaseId: string; amountMinor: bigint }>,
): Promise<void> {
  const uniqueIds = [...new Set(transactionIds)].map((id) =>
    parseEntityId("financialTransaction", id),
  );
  if (uniqueIds.length === 0) return;
  const q = repositoryQueries(tx);
  const [txRows, liveAllocs] = await Promise.all([
    q
      .select({
        id: financialTransaction.id,
        amount: financialTransaction.amount,
        kind: financialTransaction.kind,
      })
      .from(financialTransaction)
      .where(
        and(
          sql`${financialTransaction.id} = ANY(${textArrayParam(uniqueIds)}::uuid[])`,
          notDeleted(financialTransaction),
        ),
      ),
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          sql`${financialTransactionAllocation.transactionId} = ANY(${textArrayParam(uniqueIds)}::uuid[])`,
          isNull(financialTransactionAllocation.deletedAt),
        ),
      ),
  ]);

  const txById = new Map(txRows.map((row) => [row.id, row]));
  for (const txId of uniqueIds) {
    const parentTx = txById.get(txId);
    if (!parentTx) continue;
    const current = liveAllocs.filter((row) => row.transactionId === txId);
    const next = computeNextForTransaction(txId, current);
    if (next.length === 0) continue;
    const violation = allocationSetViolation({
      transactionAmountMinor: parentTx.amount,
      kind: parentTx.kind,
      next,
    });
    if (violation) {
      throw createAppError("CONSTRAINT_VIOLATION", violation);
    }
  }
}

/**
 * Directly inserts `Purchase`, `Expense`, `FinancialTransactionAllocation`, or
 * `ExpenseAttribution` rows under `withMoneyLock` (ADR 0036), preserving
 * `allocationSetViolation` and `AuditLog` without kernel ceremony.
 */
export async function createPurchaseEventRecords<K extends PurchaseEventTable>(
  db: Database | DrizzleTransaction,
  entity: K,
  inputs: readonly Omit<InferInsertModel<Table<K>>, "id" | "shortcode">[],
  actor: ActorContext = systemActor(),
  options: {
    basis?: "manual" | "decision";
    supplemental?: boolean;
    supersedesExpense?: ExpenseId;
    skipConservationCheck?: boolean;
    scopes?: readonly string[];
  } = {},
): Promise<Saved<K>[]> {
  if (!inputs.length) return [];
  if (options.supersedesExpense && entity !== "expense")
    throw new Error("Only Expenses can replace an Expense");
  if (options.supplemental && entity !== "expense")
    throw new Error("Only Expenses can supplement source itemization");

  const source = isTransaction(db) ? databaseForTransaction(db) : db;
  return withPurchaseEventLock(source, options, async (tx) => {
    const q = repositoryQueries(tx);

    if (entity === "purchase") {
      const saved: Saved<"purchase">[] = [];
      // SAFETY: narrowed by `entity === "purchase"`.
      const purchaseInputs = inputs as readonly Omit<
        typeof purchase.$inferInsert,
        "id" | "shortcode"
      >[];
      for (const raw of purchaseInputs) {
        const created = await repositoryTransaction(tx, async (innerTx) =>
          insertPurchaseWithIdentity(innerTx, {
            ...raw,
          }),
        );
        const entries = Object.entries(raw).filter(([, v]) => v !== undefined);
        await logAuditEntry(tx, actor, {
          entityKind: "purchase",
          entityId: created.id,
          action: "create",
          changes: purchaseEventAuditDiff({}, entries),
        });
        await enqueueSpendingPredictions(tx, "purchase", created);
        saved.push({
          ...created,
          shortcode: parseShortcodeFor("purchase", created.shortcode),
        });
      }
      // SAFETY: narrowed by `entity === "purchase"`.
      return saved as Saved<K>[];
    }

    if (entity === "expense") {
      const saved: Saved<"expense">[] = [];
      // SAFETY: narrowed by `entity === "expense"`.
      const expenseInputs = inputs as readonly Omit<
        typeof expense.$inferInsert,
        "id" | "shortcode"
      >[];
      for (const raw of expenseInputs) {
        const created = await repositoryTransaction(tx, async (innerTx) =>
          insertPayloadWithIdentity(innerTx, expense, "expense", {
            ...raw,
          }),
        );
        const entries = Object.entries(raw).filter(([, v]) => v !== undefined);
        await logAuditEntry(tx, actor, {
          entityKind: "expense",
          entityId: created.id,
          action: "create",
          changes: {
            ...purchaseEventAuditDiff({}, entries),
            ...(options.supersedesExpense
              ? {
                  supersedesExpense: {
                    from: options.supersedesExpense,
                    to: created.id,
                  },
                }
              : {}),
          },
        });
        await enqueueSpendingPredictions(
          tx,
          "expense",
          created,
          created.spendingCategoryId != null,
        );
        saved.push({
          ...created,
          shortcode: parseShortcodeFor("expense", created.shortcode),
        });
      }
      // SAFETY: narrowed by `entity === "expense"`.
      return saved as Saved<K>[];
    }

    if (entity === "FinancialTransactionAllocation") {
      // SAFETY: narrowed by `entity === "FinancialTransactionAllocation"`.
      const rows = inputs as readonly Omit<
        typeof financialTransactionAllocation.$inferInsert,
        "id"
      >[];
      if (!options.skipConservationCheck) {
        await assertAllocationConservation(
          tx,
          rows.map((r) => r.transactionId),
          (txId, currentLive) => [
            ...currentLive.map((a) => ({
              purchaseId: a.purchaseId,
              amountMinor: a.amountMinor,
            })),
            ...rows
              .filter((r) => r.transactionId === txId && !r.deletedAt)
              .map((r) => ({
                purchaseId: r.purchaseId,
                amountMinor: r.amountMinor,
              })),
          ],
        );
      }
      const inserted = await q
        .insert(financialTransactionAllocation)
        .values([...rows])
        .returning();
      for (const row of inserted)
        await enqueueSpendingPredictions(tx, entity, row);
      // SAFETY: narrowed by `entity === "FinancialTransactionAllocation"`.
      return inserted as Saved<K>[];
    }

    // SAFETY: narrowed by exhaustive table union (`ExpenseAttribution`).
    const rows = inputs as readonly Omit<
      typeof expenseAttribution.$inferInsert,
      "id"
    >[];
    const inserted = await q
      .insert(expenseAttribution)
      .values([...rows])
      .returning();
    // SAFETY: narrowed by exhaustive table union (`ExpenseAttribution`).
    return inserted as Saved<K>[];
  });
}

type PurchaseEventWriteOptions<
  K extends PurchaseEventTable = PurchaseEventTable,
> = {
  /** Undo a verified fill without pinning the field to an explicit blank. */
  releaseOrderId?: boolean;
  /** Restore reviewed costs without pinning them. A separate release in the
   * same transaction would tie the set timestamp and leave the winner to UUID order. */
  releaseExpenseCosts?: boolean;
  skipConservationCheck?: boolean;
  /**
   * Money scope keys naming every record the write touches. Without them the
   * write takes exclusive `cubby:money`.
   */
  scopes?: readonly string[];
  /**
   * Already-loaded live rows read under the same money lock, avoiding a
   * duplicate `SELECT *` before patching.
   */
  beforeRows?: readonly InferSelectModel<Table<K>>[];
};

const withPurchaseEventLock = <T>(
  db: Database,
  { scopes }: Pick<PurchaseEventWriteOptions, "scopes">,
  fn: (tx: Database) => Promise<T>,
) => (scopes?.length ? withMoneyScope(db, scopes, fn) : withMoneyLock(db, fn));

function assertValidMoneyPatchValues(
  columns: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, unknown>>,
) {
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(columns, key))
      throw new Error(`Unknown money column ${key}`);
    if (
      (typeof value === "number" && !Number.isFinite(value)) ||
      (value instanceof Date && !Number.isFinite(value.getTime()))
    )
      throw new RangeError(`Invalid money column value for ${key}`);
  }
}

async function updateSinglePurchaseEventRow<K extends PurchaseEventTable>(
  tx: Database,
  q: ReturnType<typeof repositoryQueries>,
  entity: K,
  id: string,
  values: Record<string, unknown>,
): Promise<InferSelectModel<Table<K>> | undefined> {
  if (entity === "purchase") {
    const row = await updatePurchaseRowWithOrderIdentity(tx, id, values);
    // SAFETY: `entity === "purchase"` narrows the returned row to `InferSelectModel<Table<K>>`.
    return row as InferSelectModel<Table<K>> | undefined;
  }
  if (entity === "expense") {
    // SAFETY: `entity === "expense"` narrows `values` to `Expense` insert columns and returns an `Expense` row.
    const [row] = await q
      .update(expense)
      .set(values as Partial<typeof expense.$inferInsert>)
      .where(eq(expense.id, parseEntityId("expense", id)))
      .returning();
    return row as InferSelectModel<Table<K>> | undefined;
  }
  if (entity === "FinancialTransactionAllocation") {
    // SAFETY: `entity === "FinancialTransactionAllocation"` narrows `values` and return type to allocation rows.
    const [row] = await q
      .update(financialTransactionAllocation)
      .set(
        values as Partial<typeof financialTransactionAllocation.$inferInsert>,
      )
      .where(sql`${financialTransactionAllocation.id} = ${id}::uuid`)
      .returning();
    return row as InferSelectModel<Table<K>> | undefined;
  }
  // SAFETY: exhaustive union leaves `ExpenseAttribution`.
  const [row] = await q
    .update(expenseAttribution)
    .set(values as Partial<typeof expenseAttribution.$inferInsert>)
    .where(sql`${expenseAttribution.id} = ${id}::uuid`)
    .returning();
  return row as InferSelectModel<Table<K>> | undefined;
}

/**
 * Directly updates `Purchase`, `Expense`, `FinancialTransactionAllocation`, or
 * `ExpenseAttribution` rows under `withMoneyLock` (or `options.scopes`),
 * recording `Decision` overrides and `AuditLog` entries and checking allocation
 * conservation. Returns the post-write rows in `changes` order.
 */
export async function updatePurchaseEventRecordsReturning<
  K extends PurchaseEventTable,
>(
  db: Database,
  entity: K,
  changes: readonly {
    id: string;
    values: Partial<InferInsertModel<Table<K>>>;
  }[],
  actor: ActorContext,
  options: PurchaseEventWriteOptions<K> = {},
): Promise<InferSelectModel<Table<K>>[]> {
  if (!changes.length) return [];
  return withPurchaseEventLock(db, options, async (tx) => {
    const q = repositoryQueries(tx);
    const { table, target } = purchaseEventTablesImported[entity];
    const columns = getTableColumns(table);
    const ids = changes.map((c) => c.id);
    const preloaded = options.beforeRows
      ? new Map(options.beforeRows.map((row) => [row.id, row]))
      : undefined;
    const hasAllPreloaded =
      preloaded !== undefined && ids.every((id) => preloaded.has(id));
    // SAFETY: `table` is selected by `entity: K`, so selected rows decode as `InferSelectModel<Table<K>>`.
    const existingRows = hasAllPreloaded
      ? [...preloaded.values()]
      : ((await q
          .select()
          .from(table)
          .where(
            sql`${table.id} = ANY(${textArrayParam(ids)}::uuid[])`,
          )) as InferSelectModel<Table<K>>[]);
    const rowById = new Map(existingRows.map((row) => [row.id, row]));

    for (const id of ids) {
      if (!rowById.has(id)) {
        throw createAppError(
          "REFERENCED_RECORD_MISSING",
          `The ${target.name} is no longer live.`,
        );
      }
    }

    if (
      entity === "FinancialTransactionAllocation" &&
      !options.skipConservationCheck
    ) {
      // SAFETY: narrowed by `entity === "FinancialTransactionAllocation"`.
      const allocChanges = changes as readonly {
        id: string;
        values: Partial<typeof financialTransactionAllocation.$inferInsert>;
      }[];
      // SAFETY: narrowed by `entity === "FinancialTransactionAllocation"`.
      const existingAllocs =
        existingRows as (typeof financialTransactionAllocation.$inferSelect)[];
      const existingAllocById = new Map(
        existingAllocs.map((row) => [row.id, row]),
      );
      const txIds = [
        ...existingAllocs.map((a) => a.transactionId),
        ...allocChanges.flatMap((c) =>
          c.values.transactionId ? [c.values.transactionId] : [],
        ),
      ];
      await assertAllocationConservation(tx, txIds, (txId, currentLive) => {
        const nextMap = new Map<
          string,
          { purchaseId: string; amountMinor: bigint; deleted: boolean }
        >(
          currentLive.map((a) => [
            a.id,
            {
              purchaseId: a.purchaseId,
              amountMinor: a.amountMinor,
              deleted: false,
            },
          ]),
        );
        for (const c of allocChanges) {
          const prev = existingAllocById.get(c.id);
          if (!prev) continue;
          const nextTxId = c.values.transactionId ?? prev.transactionId;
          if (nextTxId !== txId) {
            nextMap.delete(c.id);
            continue;
          }
          nextMap.set(c.id, {
            purchaseId: c.values.purchaseId ?? prev.purchaseId,
            amountMinor: c.values.amountMinor ?? prev.amountMinor,
            deleted:
              c.values.deletedAt !== undefined
                ? c.values.deletedAt !== null
                : prev.deletedAt !== null,
          });
        }
        return [...nextMap.values()]
          .filter((a) => !a.deleted)
          .map((a) => ({
            purchaseId: a.purchaseId,
            amountMinor: a.amountMinor,
          }));
      });
    }

    const actorKind =
      actor.channel === "system" || actor.runId ? "system" : "member";
    const now = new Date();
    const subjectEntity = target.entity ?? target.name;
    const hasUpdatedAt = "updatedAt" in columns;

    for (const run of distinctRuns(changes)) {
      const assignments: (typeof decision.$inferInsert)[] = [];
      const patches: MoneyPatch[] = [];
      const movedCorrections = new Set<string>();
      const audits: AuditEntryInput[] = [];

      for (const change of run) {
        const beforeRow = rowById.get(change.id)!;
        const before = Object.fromEntries(Object.entries(beforeRow));
        const definedEntries = Object.entries(change.values).filter(
          ([, value]) => value !== undefined,
        );
        if (definedEntries.length === 0) continue;

        for (const [field, value] of definedEntries) {
          if (!target.columns.includes(field)) continue;
          const release =
            (value === null &&
              target.entity &&
              assignmentKind(target.entity, field, "none") === "release") ||
            (options.releaseOrderId &&
              entity === "purchase" &&
              field === "orderId" &&
              value === null) ||
            (options.releaseExpenseCosts &&
              entity === "expense" &&
              field === "cost");
          assignments.push({
            channel: "assignment",
            subject: `${subjectEntity}:${change.id}`,
            slot: field,
            field,
            kind: release ? "release" : value !== null ? "set" : "none",
            value: release
              ? null
              : jsonSnapshot.parse(serializeAuditValue(value)),
            actorKind,
            actorId: actor.userId,
          });
        }

        const diff = purchaseEventAuditDiff(before, definedEntries);
        if (!diff) continue;

        if (
          entity === "expense" &&
          before.spendingCategoryId != null &&
          [
            "productId",
            "purchaseId",
            "name",
            "cost",
            "lineKind",
            "future",
            "economicRole",
            "bookingTransactionCode",
            "offsetsExpenseId",
            "deletedAt",
          ].some((key) => key in diff)
        )
          movedCorrections.add(change.id);
        if ("vendorId" in diff || "purchaseId" in diff)
          await enqueueSpendingPredictions(tx, entity, beforeRow);
        const values = Object.fromEntries(definedEntries);
        if (hasUpdatedAt && values.updatedAt === undefined)
          values.updatedAt = now;
        patches.push({ id: change.id, values });
        if (entity === "purchase" || entity === "expense") {
          audits.push({
            entityKind: entity,
            entityId: change.id,
            action: "update",
            changes: diff,
          });
        }

        // SAFETY: `beforeRow` is `InferSelectModel<Table<K>>` and `values` are partial column updates on the same table.
        rowById.set(change.id, {
          ...beforeRow,
          ...values,
        });
      }
      await refreshPriorExpenseMatches(tx, [...movedCorrections]);
      await insertMoneyAssignments(tx, assignments);
      // The seller guard is an UPDATE OF vendorId trigger. Other patches
      // must not cause it to run for a purchase that kept its seller.
      const groups =
        entity === "purchase"
          ? Object.values(
              groupBy(patches, (p) =>
                "vendorId" in p.values ? "seller" : "other",
              ),
            )
          : [patches];
      for (const group of groups) {
        if (!group?.length) continue;
        if (group.length === 1) {
          const single = group[0]!;
          assertValidMoneyPatchValues(columns, single.values);
          const updated = await updateSinglePurchaseEventRow(
            tx,
            q,
            entity,
            single.id,
            single.values,
          );
          if (updated) rowById.set(single.id, updated);
        } else if (entity === "purchase") {
          await patchPurchaseRowsWithOrderIdentity(tx, group);
        } else {
          await q.execute(moneyPatchSql(table, group));
        }
      }
      for (const patch of patches)
        await enqueueSpendingPredictions(
          tx,
          entity,
          rowById.get(patch.id)!,
          "spendingCategoryId" in patch.values ||
            movedCorrections.has(patch.id),
        );
      await logAuditEntries(tx, actor, audits);
    }
    return ids.map((id) => rowById.get(id)!);
  });
}

/**
 * Directly updates `Purchase`, `Expense`, `FinancialTransactionAllocation`, or
 * `ExpenseAttribution` rows under `withMoneyLock` (or `options.scopes`),
 * recording `Decision` overrides and `AuditLog` entries and checking allocation
 * conservation.
 */
export async function updatePurchaseEventRecords<K extends PurchaseEventTable>(
  db: Database,
  entity: K,
  changes: readonly {
    id: string;
    values: Partial<InferInsertModel<Table<K>>>;
  }[],
  actor: ActorContext,
  options: PurchaseEventWriteOptions<K> = {},
): Promise<void> {
  await updatePurchaseEventRecordsReturning(
    db,
    entity,
    changes,
    actor,
    options,
  );
}

/**
 * Directly evaluates predicate updates on money tables under `withMoneyLock`,
 * or under `options.scopes` when the predicate names only those records.
 */
export async function updatePurchaseEventWhere<K extends PurchaseEventTable>(
  db: Database | DrizzleTransaction,
  entity: K,
  values: Partial<{
    [P in keyof InferInsertModel<Table<K>>]:
      | InferInsertModel<Table<K>>[P]
      | SQL;
  }>,
  where: SQL | undefined,
  actor: ActorContext = systemActor(),
  options: PurchaseEventWriteOptions<K> = {},
): Promise<InferSelectModel<Table<K>>[]> {
  const source = isTransaction(db) ? databaseForTransaction(db) : db;
  return withPurchaseEventLock(source, options, async (tx) => {
    const { table, target } = purchaseEventTablesImported[entity];
    const columns = getTableColumns(table);
    const columnFor = (field: string) => {
      const column = Object.entries(columns).find(
        ([name]) => name === field,
      )?.[1];
      if (!column) throw new Error(`Unknown ${target.name} column ${field}`);
      return column;
    };
    const entries = Object.entries(values).filter(
      ([, value]) => value !== undefined,
    );
    const selected = {
      id: table.id,
      ...Object.fromEntries(
        entries
          .filter(([field]) => target.columns.includes(field))
          .map(([field, value]) => {
            const column = columnFor(field);
            return [
              field,
              sql`CAST(${value} AS ${sql.raw(column.getSQLType())})`
                .mapWith(column)
                .as(field),
            ];
          }),
      ),
    };
    const rows = await repositoryQueries(tx)
      .select(selected)
      .from(table)
      .where(where);
    if (!rows.length) return [];

    const authored = entries.filter(
      ([field]) => !target.columns.includes(field),
    );
    const authoredTouchesPurchaseIdentity =
      entity === "purchase" &&
      authored.length > 0 &&
      purchasePatchTouchesOrderIdentity(Object.fromEntries(authored));

    await updatePurchaseEventRecords(
      tx,
      entity,
      rows.map((row) => ({
        id: row.id,
        // SAFETY: selected expressions have the insert column names supplied above.
        values: Object.fromEntries(
          Object.entries(row).filter(([field]) => field !== "id"),
        ) as Partial<InferInsertModel<Table<K>>>,
      })),
      actor,
      options,
    );

    if (authored.length) {
      const purchaseBeforeAuthored = authoredTouchesPurchaseIdentity
        ? new Map<string, PurchaseOrderIdentitySnapshot>(
            (
              await repositoryQueries(tx)
                .select({
                  id: purchase.id,
                  vendorId: purchase.vendorId,
                  orderId: purchase.orderId,
                  deletedAt: purchase.deletedAt,
                })
                .from(purchase)
                .where(
                  sql`${purchase.id} = ANY(${textArrayParam(rows.map((row) => row.id))}::uuid[])`,
                )
                .orderBy(purchase.id)
                .for("no key update")
            ).map((row) => [
              row.id,
              {
                vendorId: row.vendorId,
                orderId: row.orderId,
                deletedAt: row.deletedAt,
              },
            ]),
          )
        : undefined;
      await unwrapDb(tx).execute(
        sql`UPDATE ${table} SET ${sql.join(
          authored.map(
            ([field, value]) =>
              sql`${sql.identifier(columnFor(field).name)} = ${value}`,
          ),
          sql`, `,
        )} WHERE ${table.id} = ANY(${textArrayParam(rows.map((row) => row.id))}::uuid[])`,
      );
      if (authoredTouchesPurchaseIdentity) {
        await deferPurchaseVendorOrderIdentity(
          tx,
          rows.map((row) => ({
            purchaseId: row.id,
            baseline: {
              kind: "update",
              before: purchaseBeforeAuthored?.get(row.id) ?? null,
            },
          })),
        );
      }
    }

    // SAFETY: these are the table's typed rows, with its column decoding intact.
    return (await repositoryQueries(tx)
      .select()
      .from(table)
      .where(
        sql`${table.id} = ANY(${textArrayParam(rows.map((row) => row.id))}::uuid[])`,
      )) as InferSelectModel<Table<K>>[];
  });
}

export async function createPurchaseEventRecord<K extends PurchaseEventTable>(
  db: Database | DrizzleTransaction,
  entity: K,
  values: Omit<InferInsertModel<Table<K>>, "id" | "shortcode">,
  actor: ActorContext = systemActor(),
  options: {
    basis?: "manual" | "decision";
    supplemental?: boolean;
    supersedesExpense?: ExpenseId;
  } = {},
): Promise<Saved<K>> {
  const [row] = await createPurchaseEventRecords(
    db,
    entity,
    [values],
    actor,
    options,
  );
  return row!;
}

export async function insertPurchaseEventRows<K extends PurchaseEventTable>(
  db: Database | DrizzleTransaction,
  entity: K,
  values:
    | Omit<InferInsertModel<Table<K>>, "id" | "shortcode">
    | readonly Omit<InferInsertModel<Table<K>>, "id" | "shortcode">[],
  actor: ActorContext = systemActor(),
  options: { scopes?: readonly string[] } = {},
): Promise<Saved<K>[]> {
  // SAFETY: Array.isArray does not narrow a readonly array in a generic union.
  const rows = (Array.isArray(values) ? values : [values]) as readonly Omit<
    InferInsertModel<Table<K>>,
    "id" | "shortcode"
  >[];
  return createPurchaseEventRecords(db, entity, rows, actor, {
    skipConservationCheck: true,
    scopes: options.scopes,
  });
}

/** Soft-deletes removed rows and records a rejection `Decision` so future automation will not resurrect them. */
export async function rejectPurchaseEventWhere<K extends PurchaseEventTable>(
  db: Database | DrizzleTransaction,
  entity: K,
  where: SQL | undefined,
  actor: ActorContext = systemActor(),
  options: { scopes?: readonly string[] } = {},
): Promise<void> {
  const database = isTransaction(db) ? databaseForTransaction(db) : db;
  return withPurchaseEventLock(database, options, async (tx) => {
    const { table, target } = purchaseEventTablesImported[entity];
    const q = repositoryQueries(tx);
    const rows = await q
      .select({
        id: table.id,
        deletedAt: table.deletedAt,
        ...("purchaseId" in table ? { purchaseId: table.purchaseId } : {}),
      })
      .from(table)
      .where(where);
    if (rows.length === 0) return;

    const newlyRemovedIds = rows
      .filter((row) => row.deletedAt === null)
      .map((row) => row.id);
    if (newlyRemovedIds.length > 0) {
      if (entity !== "expense")
        for (const row of rows)
          if (!row.deletedAt)
            await enqueueSpendingPredictions(tx, entity, {
              ...row,
              removed: true,
            });
      if (entity === "expense") {
        await deleteByPolicy(tx, {
          entity: "expense",
          beforeDelete: beforeExpenseRemoval,
          ids: newlyRemovedIds.map((id) => parseEntityId("expense", id)),
          actor,
        });
      } else if (entity === "purchase") {
        throw new Error(
          "rejectPurchaseEventWhere expects already-removed Purchase rows; call removePurchases first.",
        );
      } else {
        const now = new Date();
        await q
          .update(table)
          .set({ deletedAt: now })
          .where(
            sql`${table.id} = ANY(${textArrayParam(newlyRemovedIds)}::uuid[])`,
          );
      }
    }

    const subjectEntity = target.entity ?? target.name;
    const actorKind: "system" | "member" =
      actor.channel === "system" || actor.runId ? "system" : "member";
    await q.insert(decision).values(
      rows.map((row) => ({
        channel: "rejection" as const,
        subject: `${subjectEntity}:${row.id}`,
        slot: "",
        field: null,
        kind: "reject" as const,
        value: null,
        actorKind,
        actorId: actor.userId,
      })),
    );
  });
}
