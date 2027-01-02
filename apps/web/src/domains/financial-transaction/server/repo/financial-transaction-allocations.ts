import type { ActorContext } from "@cubby/schemas/context";
import {
  financialTransactionKind,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  type FinancialAccountId,
  type FinancialTransactionId,
  type PurchaseId,
  type PurchaseShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { allocationSetViolation } from "~/domains/financial-transaction/server/policy/allocation-set";
import {
  createPurchaseEventRecords,
  rejectPurchaseEventWhere,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  refuseSettlementConflictsFor,
  transactionsSettlementConflicts,
} from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import {
  loadMerchantConfirmationContext,
  resolveAllocationConfirmsMerchant,
} from "~/domains/purchase-money/server/repo/merchant-confirmation-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  type AuditEntryInput,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { refreshPaidPurchases } from "./spending-predictions";

export async function refuseNewSettlementConflicts(
  tx: DrizzleTransaction,
  entries: readonly {
    transactionId: FinancialTransactionId;
    shortcode?: string;
    heldPurchaseIds: readonly PurchaseId[];
    nextPurchaseIds: readonly PurchaseId[];
    chargeChanged: boolean;
    prior: {
      accountId: FinancialAccountId;
      kind: FinancialTransactionKind;
      transactionDate: string | null;
    };
  }[],
): Promise<void> {
  const existing = await transactionsSettlementConflicts(
    tx,
    entries.map(({ transactionId, heldPurchaseIds, prior }) => ({
      transactionId,
      purchaseIds: [...heldPurchaseIds],
      prior,
    })),
  );
  const checks = entries.map(
    ({
      transactionId,
      shortcode,
      heldPurchaseIds,
      nextPurchaseIds,
      chargeChanged,
    }) => ({
      transactionId,
      purchaseIds: chargeChanged
        ? [...nextPurchaseIds]
        : nextPurchaseIds.filter(
            (purchaseId) => !heldPurchaseIds.includes(purchaseId),
          ),
      existing: existing.get(transactionId),
      shortcode,
    }),
  );
  await refuseSettlementConflictsFor(tx, checks);
}

/**
 * How much of one settlement transaction settled one Purchase.
 *
 * The invariant every path here upholds: a live transaction has EITHER zero live
 * allocations (unlinked evidence) OR live allocations that sum to its own amount
 * to the cent. Only income can include offsetting allocations. This is enforced
 * here rather than by a
 * constraint because a row-level CHECK cannot see sibling rows, and because
 * `drizzle-kit push` cannot diff a CHECK edit anyway.
 * The bank reconciler publishes a Work gap for a stored split with a defect.
 */

export type AllocationInput = {
  purchaseId: PurchaseId;
  amount: number;
  confirmsMerchant?: boolean;
};

type AllocationMinorInput = {
  purchaseId: PurchaseId;
  amountMinor: bigint;
  confirmsMerchant?: boolean;
};

type AnyAllocationInput = AllocationInput | AllocationMinorInput;

const allocationInputMinor = (row: AnyAllocationInput): bigint =>
  "amountMinor" in row ? row.amountMinor : moneyToMinor(row.amount);

type AllocationRow = {
  purchaseId: PurchaseId;
  purchaseShortcode: PurchaseShortcode;
  amount: number;
  amountMinor?: bigint;
  confirmsMerchant: boolean;
};

/** Allocations per transaction, for the audit diff and the quality-target union. */
export type AllocationSnapshot = Map<FinancialTransactionId, AllocationRow[]>;

/** One slice in a stable, readable audit payload: `"PUR-TSTA:-10.00"`. */
const allocationAuditSlice = (row: AllocationRow | undefined) =>
  // oxlint-disable-next-line cubby/no-raw-to-fixed -- stable machine audit diff payload
  row && `${row.purchaseShortcode}:${row.amount.toFixed(2)}`;

type StoredAllocationRow = AllocationRow & {
  id: string;
  amountMinor: bigint;
};

type StoredAllocations = Map<FinancialTransactionId, StoredAllocationRow[]>;

export async function readAllocations(
  tx: DrizzleTransaction,
  transactionIds: readonly FinancialTransactionId[],
): Promise<StoredAllocations> {
  const snapshot: StoredAllocations = new Map();
  if (transactionIds.length === 0) return snapshot;
  const rows = await tx
    .select({
      id: financialTransactionAllocation.id,
      transactionId: financialTransactionAllocation.transactionId,
      purchaseId: financialTransactionAllocation.purchaseId,
      purchaseShortcode: purchase.shortcode,
      amountMinor: financialTransactionAllocation.amountMinor,
      confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      purchase,
      eq(purchase.id, financialTransactionAllocation.purchaseId),
    )
    .where(
      and(
        inArray(financialTransactionAllocation.transactionId, [
          ...transactionIds,
        ]),
        notDeleted(financialTransactionAllocation),
      ),
    );
  for (const row of rows) {
    const list = snapshot.get(row.transactionId) ?? [];
    list.push({
      id: row.id,
      purchaseId: row.purchaseId,
      purchaseShortcode: parseShortcodeFor("purchase", row.purchaseShortcode),
      amount: minorToMoney(row.amountMinor),
      amountMinor: row.amountMinor,
      confirmsMerchant: row.confirmsMerchant,
    });
    snapshot.set(row.transactionId, list);
  }
  return snapshot;
}

/** Read the Purchase and Expense published by a settlement reconciliation. */
export async function readSettlementBooking(
  db: Database,
  transactionId: FinancialTransactionId,
  bookingCode?: (typeof expense.$inferSelect)["bookingTransactionCode"],
) {
  const [row] = await repositoryQueries(db)
    .select({ purchaseId: purchase.shortcode, expenseId: expense.shortcode })
    .from(financialTransactionAllocation)
    .innerJoin(
      purchase,
      eq(purchase.id, financialTransactionAllocation.purchaseId),
    )
    .leftJoin(
      expense,
      and(
        eq(expense.purchaseId, purchase.id),
        bookingCode
          ? eq(expense.bookingTransactionCode, bookingCode)
          : undefined,
        notDeleted(expense),
      ),
    )
    .where(
      and(
        eq(financialTransactionAllocation.transactionId, transactionId),
        notDeleted(financialTransactionAllocation),
        notDeleted(purchase),
      ),
    );
  return row;
}

/**
 * The four follow-ups every allocation change owes, in one place.
 *
 * Callers mutate allocation rows however their operation requires — a whole-set
 * replace, a purchase delete dropping them, a merge summing them — then hand the
 * before-snapshot here. Routing all of them through one function is deliberate:
 * these are exactly the removal-path obligations that get missed when each caller
 * re-implements them, and the repo's own guidance is to make such a cascade
 * structural rather than guarded.
 *
 * Returns the transactions whose allocations actually moved, so the caller can
 * refresh their embeddings after commit — a transaction's embedding text carries
 * the vendor and order id resolved through its purchase, so a moved allocation
 * changes it.
 */
export async function applyAllocationChanges(
  tx: DrizzleTransaction,
  opts: {
    transactionIds: readonly FinancialTransactionId[];
    before: AllocationSnapshot;
    actor: ActorContext;
  },
): Promise<{
  changedTransactionIds: FinancialTransactionId[];
  affectedPurchaseIds: PurchaseId[];
}> {
  const ids = uniq([...opts.transactionIds]);
  if (ids.length === 0)
    return { changedTransactionIds: [], affectedPurchaseIds: [] };

  const after = await readAllocations(tx, ids);
  const { changedTransactionIds, audits } = allocationChangeAudits(
    ids,
    opts.before,
    after,
  );
  await logAuditEntries(tx, opts.actor, audits);

  const affectedPurchaseIds = uniq(
    ids.flatMap((id) => [
      ...(opts.before.get(id) ?? []).map((row) => row.purchaseId),
      ...(after.get(id) ?? []).map((row) => row.purchaseId),
    ]),
  );
  if (affectedPurchaseIds.length > 0) {
    await touchUpdatedAt(tx, purchase, affectedPurchaseIds);
    await refreshPaidPurchases(tx, affectedPurchaseIds);
  }

  return { changedTransactionIds, affectedPurchaseIds };
}

/**
 * The allocation audit each changed transaction owes, naming only the members
 * that moved: `allocations` lists removed and changed slices as `from` and
 * added and changed slices as `to`, and `merchantConfirmations` lists the
 * Purchases whose confirmation flipped. Untouched members stay out of the
 * entry, so its size follows the edit rather than the split.
 */
export function allocationChangeAudits(
  ids: readonly FinancialTransactionId[],
  before: AllocationSnapshot,
  after: AllocationSnapshot,
) {
  const changedTransactionIds: FinancialTransactionId[] = [];
  const audits: AuditEntryInput[] = [];
  for (const id of ids) {
    const prior = new Map(
      (before.get(id) ?? []).map((row) => [row.purchaseId, row]),
    );
    const next = new Map(
      (after.get(id) ?? []).map((row) => [row.purchaseId, row]),
    );
    const members = uniq([...prior.keys(), ...next.keys()]);
    const moved = members.filter(
      (member) =>
        allocationAuditSlice(prior.get(member)) !==
        allocationAuditSlice(next.get(member)),
    );
    const confirmed = (row: AllocationRow | undefined) =>
      row?.confirmsMerchant === true;
    const flipped = members.filter(
      (member) => confirmed(prior.get(member)) !== confirmed(next.get(member)),
    );
    if (moved.length === 0 && flipped.length === 0) continue;
    const confirmedCodes = (rows: Map<PurchaseId, AllocationRow>) =>
      flipped
        .flatMap((member) => {
          const row = rows.get(member);
          return row && confirmed(row) ? [row.purchaseShortcode] : [];
        })
        .sort();
    changedTransactionIds.push(id);
    audits.push({
      entityKind: "financialTransaction",
      entityId: id,
      action: "update",
      changes: {
        ...(moved.length
          ? {
              allocations: {
                from: moved
                  .flatMap(
                    (member) => allocationAuditSlice(prior.get(member)) ?? [],
                  )
                  .sort(),
                to: moved
                  .flatMap(
                    (member) => allocationAuditSlice(next.get(member)) ?? [],
                  )
                  .sort(),
              },
            }
          : {}),
        ...(flipped.length
          ? {
              merchantConfirmations: {
                from: confirmedCodes(prior),
                to: confirmedCodes(next),
              },
            }
          : {}),
      },
    });
  }
  return { changedTransactionIds, audits };
}

/**
 * Validate a proposed allocation set against its transaction. Shared by the
 * replace path, `commitSettlementAllocations`, and `updateFinancialTransaction`'s
 * amount-change branch. Accepts exact minor units (`bigint`) or dollar inputs.
 */
export function assertAllocationSetValid(
  value: (
    | { transactionAmount: number; transactionAmountMinor?: never }
    | { transactionAmountMinor: bigint; transactionAmount?: never }
  ) & {
    kind: FinancialTransactionKind;
    next: readonly AnyAllocationInput[];
  },
): void {
  const transactionAmountMinor =
    value.transactionAmountMinor !== undefined
      ? value.transactionAmountMinor
      : moneyToMinor(value.transactionAmount);
  const violation = allocationSetViolation({
    transactionAmountMinor,
    kind: value.kind,
    next: value.next.map((row) => ({
      purchaseId: row.purchaseId,
      amountMinor: allocationInputMinor(row),
    })),
  });
  if (violation) throw createAppError("CONSTRAINT_VIOLATION", violation);
}

/** Lock live Purchases in deterministic ID order under FOR SHARE. */
async function lockLivePurchasesForShare(
  tx: DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, { vendorId: string | null }>> {
  const wanted = uniq([...purchaseIds]);
  if (wanted.length === 0) return new Map();
  const live = await tx
    .select({ id: purchase.id, vendorId: purchase.vendorId })
    .from(purchase)
    .where(and(inArray(purchase.id, wanted), notDeleted(purchase)))
    .orderBy(purchase.id)
    .for("share");
  return new Map(live.map((row) => [row.id, { vendorId: row.vendorId }]));
}

/** Run an allocation owner operation inside exclusive `cubby:money` lock. */
async function withExclusiveMoneyTx<T>(
  dbOrTx: Database | DrizzleTransaction,
  fn: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> {
  const source = isTransaction(dbOrTx)
    ? databaseForTransaction(dbOrTx)
    : dbOrTx;
  return withMoneyLock(source, async (lockedDb) => {
    const tx = boundTransaction(lockedDb);
    if (!tx) {
      throw new Error("Expected an open transaction inside withMoneyLock");
    }
    return fn(tx);
  });
}

type LockedFinancialTransaction = {
  id: FinancialTransactionId;
  shortcode: string;
  amount: bigint;
  kind: string;
  accountId: FinancialAccountId;
  transactionDate: string | null;
  postedDate: string | null;
  merchant: string | null;
  rawDescription: string | null;
};

/** Lock live FinancialTransactions in deterministic ID order under FOR UPDATE. */
async function lockLiveTransactionsForUpdate(
  tx: DrizzleTransaction,
  transactionIds: readonly FinancialTransactionId[],
): Promise<Map<FinancialTransactionId, LockedFinancialTransaction>> {
  const uniqueIds = uniq([...transactionIds]);
  if (uniqueIds.length === 0) return new Map();
  const lockedTransactions = await tx
    .select({
      id: financialTransaction.id,
      shortcode: financialTransaction.shortcode,
      amount: financialTransaction.amount,
      kind: financialTransaction.kind,
      accountId: financialTransaction.accountId,
      transactionDate: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
    })
    .from(financialTransaction)
    .where(
      and(
        inArray(financialTransaction.id, uniqueIds),
        notDeleted(financialTransaction),
      ),
    )
    .orderBy(financialTransaction.id)
    .for("update");
  if (lockedTransactions.length !== uniqueIds.length) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The financial transaction is no longer live.",
    );
  }
  return new Map(lockedTransactions.map((row) => [row.id, row]));
}

/**
 * Assert every Purchase in a proposed set is still live, under FOR SHARE.
 *
 * Shared, and share-locked rather than plainly read, because purchase delete
 * takes FOR UPDATE on these rows — an unlocked check could let an allocation be
 * written against a purchase mid-delete.
 */
export async function assertPurchasesLive(
  tx: DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<void> {
  const wanted = uniq([...purchaseIds]);
  if (wanted.length === 0) return;
  const live = await lockLivePurchasesForShare(tx, wanted);
  if (live.size !== wanted.length)
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      "One or more Purchases in this allocation set no longer exist.",
    );
}

type PersistedAllocation = {
  id: string;
  purchaseId: PurchaseId;
  amountMinor: bigint;
  confirmsMerchant: boolean;
};

/** Diff allocation slices in a batch, retaining unchanged identities and timestamps. */
export async function writeAllocationSets(
  tx: DrizzleTransaction,
  sets: readonly {
    transactionId: FinancialTransactionId;
    next: readonly AnyAllocationInput[];
  }[],
  before: StoredAllocations,
  actor: ActorContext,
): Promise<Map<FinancialTransactionId, PersistedAllocation[]>> {
  const inserts: (typeof financialTransactionAllocation.$inferInsert)[] = [];
  const retire: string[] = [];
  const changes: {
    id: string;
    values: {
      amountMinor: bigint;
      confirmsMerchant: boolean;
      updatedAt: Date;
    };
  }[] = [];
  const keptByKey = new Map<string, PersistedAllocation>();
  const sliceKey = (
    transactionId: FinancialTransactionId,
    purchaseId: PurchaseId,
  ) => `${transactionId}:${purchaseId}`;

  for (const { transactionId, next } of sets) {
    const existing = before.get(transactionId) ?? [];
    const nextByPurchase = new Map(next.map((row) => [row.purchaseId, row]));
    const removed = existing.filter(
      (row) => !nextByPurchase.has(row.purchaseId),
    );

    retire.push(...removed.map((row) => row.id));
    const existingByPurchase = new Map(
      existing.map((row) => [row.purchaseId, row]),
    );
    for (const row of next) {
      const prior = existingByPurchase.get(row.purchaseId);
      const nextMinor = allocationInputMinor(row);
      const confirmsMerchant = allocationConfirmsMerchant(prior, row, actor);
      if (!prior) {
        inserts.push({
          transactionId,
          purchaseId: row.purchaseId,
          amountMinor: nextMinor,
          confirmsMerchant,
        });
        continue;
      }
      keptByKey.set(sliceKey(transactionId, row.purchaseId), {
        id: prior.id,
        purchaseId: row.purchaseId,
        amountMinor: nextMinor,
        confirmsMerchant,
      });
      if (
        prior.amountMinor !== nextMinor ||
        prior.confirmsMerchant !== confirmsMerchant
      )
        changes.push({
          id: prior.id,
          values: {
            amountMinor: nextMinor,
            confirmsMerchant,
            updatedAt: new Date(),
          },
        });
    }
  }
  if (retire.length)
    await rejectPurchaseEventWhere(
      tx,
      "FinancialTransactionAllocation",
      and(
        sql`${financialTransactionAllocation.id} = ANY(${uuidArrayParam(retire)})`,
        notDeleted(financialTransactionAllocation),
      ),
      actor,
    );
  // Each complete next set was validated before any slice was changed.
  if (changes.length)
    await updatePurchaseEventRecords(
      databaseForTransaction(tx),
      "FinancialTransactionAllocation",
      changes,
      actor,
      { skipConservationCheck: true },
    );
  const insertedByKey = new Map<string, PersistedAllocation>();
  if (inserts.length) {
    const inserted = await createPurchaseEventRecords(
      tx,
      "FinancialTransactionAllocation",
      inserts,
      actor,
    );
    for (const row of inserted) {
      insertedByKey.set(sliceKey(row.transactionId, row.purchaseId), {
        id: row.id,
        purchaseId: row.purchaseId,
        amountMinor: row.amountMinor,
        confirmsMerchant: row.confirmsMerchant,
      });
    }
  }

  const persisted = new Map<FinancialTransactionId, PersistedAllocation[]>();
  for (const { transactionId, next } of sets) {
    persisted.set(
      transactionId,
      next.map((row) => {
        const key = sliceKey(transactionId, row.purchaseId);
        const saved = keptByKey.get(key) ?? insertedByKey.get(key);
        if (!saved) {
          throw new Error(
            `Expected persisted allocation for ${transactionId} -> ${row.purchaseId}`,
          );
        }
        return saved;
      }),
    );
  }
  return persisted;
}

type SettlementAllocationSetInput = {
  transactionId: FinancialTransactionId;
  next: readonly AllocationMinorInput[];
  /**
   * Optional prior transaction attributes when the transaction row itself
   * changed in the same write, so pre-existing conflicts compare against the
   * prior charge state.
   */
  priorCharge?: {
    accountId: FinancialAccountId;
    kind: FinancialTransactionKind;
    transactionDate: string | null;
  };
  /**
   * Whether the caller changed the transaction's account, kind, or dates
   * alongside this allocation write, requiring held Purchases to be re-checked
   * for newly introduced conflicts.
   */
  chargeChanged?: boolean;
};

type CommitSettlementAllocationsOptions = {
  /**
   * - `"policy"` (default): evaluate every slice through
   *   `resolveAllocationConfirmsMerchant` so automated/unreviewed callers
   *   cannot mint `confirmsMerchant: true` on conflicting, ambiguous, or
   *   unmatched merchant text.
   * - `"explicit"`: honor explicit reviewed `confirmsMerchant` values (falling
   *   back to `allocationConfirmsMerchant` only when omitted), keeping explicit
   *   member review authority distinct from automated inference.
   */
  merchantConfirmation?: "policy" | "explicit";
  /** Skip `refuseSettlementConflictsFor` when conflicts were explicitly acknowledged. */
  acknowledgeSettlementConflicts?: boolean;
  /**
   * Optional pre-write guard invoked AFTER locking Purchases (`FOR SHARE`) and
   * FinancialTransactions (`FOR UPDATE`) and reading fresh live allocations.
   */
  assertBefore?: (before: StoredAllocations) => void;
};

type CommitSettlementAllocationsResult = {
  allocationsByTransaction: Map<FinancialTransactionId, PersistedAllocation[]>;
  changedTransactionIds: FinancialTransactionId[];
  affectedPurchaseIds: PurchaseId[];
};

/**
 * Shared complete-set settlement allocation writer.
 *
 * Acquires or joins exclusive `cubby:money` (`withMoneyLock`) BEFORE taking
 * row locks, then enforces Purchase-before-transaction lock ordering
 * (`FOR SHARE` on target and currently referenced Purchases, then `FOR UPDATE`
 * on target transactions), exact minor-unit (`bigint`) conservation via
 * `assertAllocationSetValid`, party/tender conflict checks via
 * `refuseSettlementConflictsFor`, centralized merchant-confirmation policy vs
 * explicit reviewed authority, identity-preserving writes via
 * `writeAllocationSets`, normalized `financialTransaction` audit +
 * `Purchase.updatedAt` via `applyAllocationChanges`, and post-commit foreign FX
 * snapping via `snapForeignPurchasesFxAfterCommit`.
 */
export async function commitSettlementAllocations(
  dbOrTx: Database | DrizzleTransaction,
  sets: readonly SettlementAllocationSetInput[],
  actor: ActorContext,
  options: CommitSettlementAllocationsOptions = {},
): Promise<CommitSettlementAllocationsResult> {
  if (sets.length === 0) {
    return {
      allocationsByTransaction: new Map(),
      changedTransactionIds: [],
      affectedPurchaseIds: [],
    };
  }

  const txIds = sets.map((set) => set.transactionId);
  if (new Set(txIds).size !== txIds.length) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Each transaction may appear at most once in a settlement allocation batch.",
    );
  }

  const run = async (
    tx: DrizzleTransaction,
  ): Promise<CommitSettlementAllocationsResult> => {
    const initialBefore = await readAllocations(tx, txIds);
    const nextPurchaseIds = uniq(
      sets.flatMap((set) => set.next.map((row) => row.purchaseId)),
    );
    const allPurchaseIds = uniq([
      ...[...initialBefore.values()].flat().map((row) => row.purchaseId),
      ...nextPurchaseIds,
    ]);

    // LOCK ORDER: Purchase rows first (FOR SHARE), THEN FinancialTransaction rows (FOR UPDATE).
    const livePurchases = await lockLivePurchasesForShare(tx, allPurchaseIds);
    for (const purchaseId of nextPurchaseIds) {
      if (!livePurchases.has(purchaseId)) {
        throw createAppError(
          "PURCHASE_NOT_FOUND",
          "One or more Purchases in this allocation set no longer exist.",
        );
      }
    }

    const ftById = await lockLiveTransactionsForUpdate(tx, txIds);

    // Reload allocations after acquiring transaction row locks so pre-write
    // guards, conflict diffs, and audit snapshots reflect exact live state.
    const before = await readAllocations(tx, txIds);
    options.assertBefore?.(before);

    for (const { transactionId, next } of sets) {
      const ftRow = ftById.get(transactionId)!;
      assertAllocationSetValid({
        transactionAmountMinor: ftRow.amount,
        kind: financialTransactionKind.parse(ftRow.kind),
        next,
      });
    }

    if (!options.acknowledgeSettlementConflicts) {
      await refuseNewSettlementConflicts(
        tx,
        sets.map(({ transactionId, next, priorCharge, chargeChanged }) => {
          const ftRow = ftById.get(transactionId)!;
          return {
            transactionId,
            shortcode: ftRow.shortcode,
            heldPurchaseIds: (before.get(transactionId) ?? []).map(
              (row) => row.purchaseId,
            ),
            nextPurchaseIds: next.map((row) => row.purchaseId),
            chargeChanged: Boolean(chargeChanged),
            prior: priorCharge ?? {
              accountId: ftRow.accountId,
              kind: financialTransactionKind.parse(ftRow.kind),
              transactionDate: ftRow.transactionDate ?? ftRow.postedDate,
            },
          };
        }),
      );
    }

    const mode = options.merchantConfirmation ?? "policy";
    const resolvedSets: {
      transactionId: FinancialTransactionId;
      next: AllocationMinorInput[];
    }[] = [];

    if (mode === "policy") {
      const hasSlices = sets.some((set) => set.next.length > 0);
      const context = hasSlices
        ? await loadMerchantConfirmationContext(tx)
        : undefined;
      for (const { transactionId, next } of sets) {
        const ftRow = ftById.get(transactionId)!;
        const resolvedNext = await Promise.all(
          next.map(async (row) => {
            const confirmsMerchant = await resolveAllocationConfirmsMerchant(
              tx,
              {
                merchant: ftRow.merchant,
                rawDescription: ftRow.rawDescription,
                targetVendorId:
                  livePurchases.get(row.purchaseId)?.vendorId ?? null,
                requested: row.confirmsMerchant,
                context,
              },
            );
            return { ...row, confirmsMerchant };
          }),
        );
        resolvedSets.push({ transactionId, next: resolvedNext });
      }
    } else {
      for (const { transactionId, next } of sets) {
        resolvedSets.push({ transactionId, next: [...next] });
      }
    }

    const allocationsByTransaction = await writeAllocationSets(
      tx,
      resolvedSets,
      before,
      actor,
    );
    const { changedTransactionIds, affectedPurchaseIds } =
      await applyAllocationChanges(tx, {
        transactionIds: txIds,
        before,
        actor,
      });
    await snapForeignPurchasesFxAfterCommit(tx, affectedPurchaseIds);

    return {
      allocationsByTransaction,
      changedTransactionIds,
      affectedPurchaseIds,
    };
  };

  // Acquire or join exclusive `cubby:money` BEFORE taking Purchase/transaction
  // row locks so standalone callers cannot invert lock order with nested
  // `purchase-event-mutations` money-locked writes.
  return withExclusiveMoneyTx(dbOrTx, run);
}

type FoldPurchaseSettlementAllocationsResult = {
  changedTransactionIds: FinancialTransactionId[];
  affectedPurchaseIds: PurchaseId[];
};

/**
 * Move all live settlement allocations from `fromPurchaseId` onto `toPurchaseId`
 * (e.g. during a Purchase merge/fold), preserving allocation `id`s when
 * repointing and preserving survivor `id`s when summing colliding slices.
 * Offsetting slices that sum to zero (e.g. net income payouts) retire together.
 */
export async function foldPurchaseSettlementAllocations(
  dbOrTx: Database | DrizzleTransaction,
  input: {
    fromPurchaseId: PurchaseId;
    toPurchaseId: PurchaseId;
  },
  actor: ActorContext,
): Promise<FoldPurchaseSettlementAllocationsResult> {
  const { fromPurchaseId, toPurchaseId } = input;
  if (fromPurchaseId === toPurchaseId) {
    return { changedTransactionIds: [], affectedPurchaseIds: [] };
  }

  return withExclusiveMoneyTx(dbOrTx, async (tx) => {
    const initialTxIds = await transactionIdsAllocatedTo(tx, [fromPurchaseId]);
    if (initialTxIds.length === 0) {
      return { changedTransactionIds: [], affectedPurchaseIds: [] };
    }

    const initialBefore = await readAllocations(tx, initialTxIds);
    const allPurchaseIds = uniq([
      fromPurchaseId,
      toPurchaseId,
      ...[...initialBefore.values()].flat().map((row) => row.purchaseId),
    ]);

    // LOCK ORDER: Purchase rows first (FOR SHARE), THEN FinancialTransaction rows (FOR UPDATE).
    const livePurchases = await lockLivePurchasesForShare(tx, allPurchaseIds);
    if (!livePurchases.has(toPurchaseId)) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        "One or more Purchases in this allocation set no longer exist.",
      );
    }
    const ftById = await lockLiveTransactionsForUpdate(tx, initialTxIds);

    const before = await readAllocations(tx, initialTxIds);
    const retireIds: string[] = [];
    const updates: {
      id: string;
      values: Partial<typeof financialTransactionAllocation.$inferInsert>;
    }[] = [];
    const now = new Date();

    for (const txId of initialTxIds) {
      const liveRows = before.get(txId) ?? [];
      const moving = liveRows.find((row) => row.purchaseId === fromPurchaseId);
      if (!moving) continue;

      const collision = liveRows.find((row) => row.purchaseId === toPurchaseId);
      const nextSlices: AllocationMinorInput[] = liveRows
        .filter(
          (row) =>
            row.purchaseId !== fromPurchaseId &&
            row.purchaseId !== toPurchaseId,
        )
        .map((row) => ({
          purchaseId: row.purchaseId,
          amountMinor: row.amountMinor,
          confirmsMerchant: row.confirmsMerchant,
        }));

      if (collision) {
        const summedMinor = collision.amountMinor + moving.amountMinor;
        // A net income payout can have two slices that cancel when folded.
        if (summedMinor === 0n) {
          retireIds.push(moving.id, collision.id);
        } else {
          const confirmsMerchant =
            collision.confirmsMerchant || moving.confirmsMerchant;
          retireIds.push(moving.id);
          updates.push({
            id: collision.id,
            values: {
              amountMinor: summedMinor,
              confirmsMerchant,
              updatedAt: now,
            },
          });
          nextSlices.push({
            purchaseId: toPurchaseId,
            amountMinor: summedMinor,
            confirmsMerchant,
          });
        }
      } else {
        updates.push({
          id: moving.id,
          values: { purchaseId: toPurchaseId, updatedAt: now },
        });
        nextSlices.push({
          purchaseId: toPurchaseId,
          amountMinor: moving.amountMinor,
          confirmsMerchant: moving.confirmsMerchant,
        });
      }

      const ftRow = ftById.get(txId)!;
      assertAllocationSetValid({
        transactionAmountMinor: ftRow.amount,
        kind: financialTransactionKind.parse(ftRow.kind),
        next: nextSlices,
      });
    }

    if (retireIds.length > 0) {
      await rejectPurchaseEventWhere(
        tx,
        "FinancialTransactionAllocation",
        and(
          sql`${financialTransactionAllocation.id} = ANY(${uuidArrayParam(retireIds)})`,
          notDeleted(financialTransactionAllocation),
        ),
        actor,
      );
    }
    if (updates.length > 0) {
      await updatePurchaseEventRecords(
        databaseForTransaction(tx),
        "FinancialTransactionAllocation",
        updates,
        actor,
        { skipConservationCheck: true },
      );
    }

    const { changedTransactionIds, affectedPurchaseIds } =
      await applyAllocationChanges(tx, {
        transactionIds: initialTxIds,
        before,
        actor,
      });
    await snapForeignPurchasesFxAfterCommit(tx, affectedPurchaseIds);
    return { changedTransactionIds, affectedPurchaseIds };
  });
}

type ClearTransactionSettlementAllocationsResult = {
  clearedAllocationIds: string[];
  changedTransactionIds: FinancialTransactionId[];
  affectedPurchaseIds: PurchaseId[];
};

/**
 * Soft-delete all live settlement allocations across `transactionIds`, leaving
 * each transaction unallocated (empty set, valid under `assertAllocationSetValid`).
 * Used when removing a Purchase so split transactions drop their whole set
 * atomically with symmetric audit logs, `Purchase.updatedAt`, and FX snap.
 */
export async function clearTransactionSettlementAllocations(
  dbOrTx: Database | DrizzleTransaction,
  transactionIds: readonly FinancialTransactionId[],
  actor: ActorContext,
): Promise<ClearTransactionSettlementAllocationsResult> {
  const uniqueTxIds = uniq([...transactionIds]);
  if (uniqueTxIds.length === 0) {
    return {
      clearedAllocationIds: [],
      changedTransactionIds: [],
      affectedPurchaseIds: [],
    };
  }

  return withExclusiveMoneyTx(dbOrTx, async (tx) => {
    const initialBefore = await readAllocations(tx, uniqueTxIds);
    const allPurchaseIds = uniq(
      [...initialBefore.values()].flat().map((row) => row.purchaseId),
    );

    // LOCK ORDER: Purchase rows first (FOR SHARE), THEN FinancialTransaction rows (FOR UPDATE).
    await lockLivePurchasesForShare(tx, allPurchaseIds);
    const lockedTxs = await tx
      .select({
        id: financialTransaction.id,
        amount: financialTransaction.amount,
        kind: financialTransaction.kind,
      })
      .from(financialTransaction)
      .where(inArray(financialTransaction.id, uniqueTxIds))
      .orderBy(financialTransaction.id)
      .for("update");

    const before = await readAllocations(tx, uniqueTxIds);
    const clearedAllocationIds = [...before.values()]
      .flat()
      .map((row) => row.id);
    if (clearedAllocationIds.length === 0) {
      return {
        clearedAllocationIds: [],
        changedTransactionIds: [],
        affectedPurchaseIds: [],
      };
    }

    for (const ftRow of lockedTxs) financialTransactionKind.parse(ftRow.kind);

    const now = new Date();
    await tx
      .update(financialTransactionAllocation)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          sql`${financialTransactionAllocation.id} = ANY(${uuidArrayParam(clearedAllocationIds)})`,
          notDeleted(financialTransactionAllocation),
        ),
      );

    const { changedTransactionIds, affectedPurchaseIds } =
      await applyAllocationChanges(tx, {
        transactionIds: uniqueTxIds,
        before,
        actor,
      });
    await snapForeignPurchasesFxAfterCommit(tx, affectedPurchaseIds);
    return {
      clearedAllocationIds,
      changedTransactionIds,
      affectedPurchaseIds,
    };
  });
}

type RepointTransactionAllocationsResult = {
  movedAllocationIds: string[];
  changedTransactionIds: FinancialTransactionId[];
  affectedPurchaseIds: PurchaseId[];
};

/**
 * Repoint all live settlement allocations from `fromTransactionId` onto
 * `toTransactionId` in place (preserving allocation `id`s), e.g. when merging
 * twin FinancialTransactions.
 */
export async function repointTransactionAllocations(
  dbOrTx: Database | DrizzleTransaction,
  input: {
    fromTransactionId: FinancialTransactionId;
    toTransactionId: FinancialTransactionId;
  },
  actor: ActorContext,
): Promise<RepointTransactionAllocationsResult> {
  const { fromTransactionId, toTransactionId } = input;
  if (fromTransactionId === toTransactionId) {
    return {
      movedAllocationIds: [],
      changedTransactionIds: [],
      affectedPurchaseIds: [],
    };
  }

  return withExclusiveMoneyTx(dbOrTx, async (tx) => {
    const txIds = [fromTransactionId, toTransactionId];
    const initialBefore = await readAllocations(tx, txIds);
    const fromPurchaseIds = uniq(
      (initialBefore.get(fromTransactionId) ?? []).map((row) => row.purchaseId),
    );
    const allPurchaseIds = uniq(
      [...initialBefore.values()].flat().map((row) => row.purchaseId),
    );

    // LOCK ORDER: Purchase rows first (FOR SHARE), THEN FinancialTransaction rows (FOR UPDATE).
    const livePurchases = await lockLivePurchasesForShare(tx, allPurchaseIds);
    for (const purchaseId of fromPurchaseIds) {
      if (!livePurchases.has(purchaseId)) {
        throw createAppError(
          "PURCHASE_NOT_FOUND",
          "One or more Purchases in this allocation set no longer exist.",
        );
      }
    }
    const ftById = await lockLiveTransactionsForUpdate(tx, txIds);

    const before = await readAllocations(tx, txIds);
    const fromRows = before.get(fromTransactionId) ?? [];
    const toRows = before.get(toTransactionId) ?? [];
    if (fromRows.length === 0) {
      return {
        movedAllocationIds: [],
        changedTransactionIds: [],
        affectedPurchaseIds: [],
      };
    }

    const toPurchaseIds = new Set(toRows.map((row) => row.purchaseId));
    if (fromRows.some((row) => toPurchaseIds.has(row.purchaseId))) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Cannot repoint allocations onto a transaction already allocated to the same Purchase.",
      );
    }

    const fromTx = ftById.get(fromTransactionId)!;
    const toTx = ftById.get(toTransactionId)!;
    assertAllocationSetValid({
      transactionAmountMinor: fromTx.amount,
      kind: financialTransactionKind.parse(fromTx.kind),
      next: [],
    });
    assertAllocationSetValid({
      transactionAmountMinor: toTx.amount,
      kind: financialTransactionKind.parse(toTx.kind),
      next: [...toRows, ...fromRows].map((row) => ({
        purchaseId: row.purchaseId,
        amountMinor: row.amountMinor,
        confirmsMerchant: row.confirmsMerchant,
      })),
    });

    const now = new Date();
    await updatePurchaseEventRecords(
      databaseForTransaction(tx),
      "FinancialTransactionAllocation",
      fromRows.map((row) => ({
        id: row.id,
        values: { transactionId: toTransactionId, updatedAt: now },
      })),
      actor,
      { skipConservationCheck: true },
    );

    const { changedTransactionIds, affectedPurchaseIds } =
      await applyAllocationChanges(tx, {
        transactionIds: txIds,
        before,
        actor,
      });
    await snapForeignPurchasesFxAfterCommit(tx, affectedPurchaseIds);
    return {
      movedAllocationIds: fromRows.map((row) => row.id),
      changedTransactionIds,
      affectedPurchaseIds,
    };
  });
}

type RestoreSettlementAllocationUpdate = {
  allocationId: string;
  purchaseId?: PurchaseId;
  confirmsMerchant?: boolean;
};

type RestoreSettlementAllocationsInput = {
  updates?: readonly RestoreSettlementAllocationUpdate[];
  /**
   * Hard-delete allocation IDs minted during a fold that is being undone, so
   * no `deletedAt` tombstone falsely marks them as member-removed settlements.
   */
  removeAllocationIds?: readonly string[];
};

type RestoreSettlementAllocationsResult = {
  changedTransactionIds: FinancialTransactionId[];
  affectedPurchaseIds: PurchaseId[];
};

/**
 * Identity-preserving owner mutation for updating existing allocations by ID
 * (`purchaseId` and/or `confirmsMerchant`) and/or removing fold-created
 * allocations during undo.
 *
 * Acquires exclusive `withMoneyLock`, locks touched Purchases (`FOR SHARE`)
 * before touched FinancialTransactions (`FOR UPDATE`), validates exact `bigint`
 * minor-unit conservation on every touched transaction, preserves allocation
 * `id`s, emits symmetric `AuditLog` + `Purchase.updatedAt` touches, and
 * schedules post-commit foreign FX snaps.
 */
export async function restoreSettlementAllocations(
  dbOrTx: Database | DrizzleTransaction,
  input: RestoreSettlementAllocationsInput,
  actor: ActorContext,
): Promise<RestoreSettlementAllocationsResult> {
  const updates = input.updates ?? [];
  const removeAllocationIds = uniq([...(input.removeAllocationIds ?? [])]);
  if (updates.length === 0 && removeAllocationIds.length === 0) {
    return { changedTransactionIds: [], affectedPurchaseIds: [] };
  }

  const updateIds = updates.map((u) => u.allocationId);
  if (new Set(updateIds).size !== updateIds.length) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Each allocation may appear at most once in a restore batch.",
    );
  }
  const removeSet = new Set(removeAllocationIds);
  if (updateIds.some((id) => removeSet.has(id))) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "An allocation cannot be both updated and removed in the same restore batch.",
    );
  }

  return withExclusiveMoneyTx(dbOrTx, async (tx) => {
    const allAllocIds = uniq([...updateIds, ...removeAllocationIds]);
    const referencedRows = await tx
      .select({
        id: financialTransactionAllocation.id,
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: financialTransactionAllocation.purchaseId,
        deletedAt: financialTransactionAllocation.deletedAt,
      })
      .from(financialTransactionAllocation)
      .where(
        sql`${financialTransactionAllocation.id} = ANY(${uuidArrayParam(allAllocIds)})`,
      );
    const refById = new Map(referencedRows.map((row) => [row.id, row]));
    for (const update of updates) {
      const row = refById.get(update.allocationId);
      if (!row || row.deletedAt !== null) {
        throw createAppError(
          "REFERENCED_RECORD_MISSING",
          "The FinancialTransactionAllocation is no longer live.",
        );
      }
    }

    const touchedTxIds = uniq(referencedRows.map((row) => row.transactionId));
    if (touchedTxIds.length === 0) {
      return { changedTransactionIds: [], affectedPurchaseIds: [] };
    }

    const initialBefore = await readAllocations(tx, touchedTxIds);
    const targetPurchaseIds = uniq(
      updates.flatMap((u) => (u.purchaseId ? [u.purchaseId] : [])),
    );
    const allPurchaseIds = uniq([
      ...[...initialBefore.values()].flat().map((row) => row.purchaseId),
      ...targetPurchaseIds,
    ]);

    // LOCK ORDER: Purchase rows first (FOR SHARE), THEN FinancialTransaction rows (FOR UPDATE).
    const livePurchases = await lockLivePurchasesForShare(tx, allPurchaseIds);
    for (const purchaseId of targetPurchaseIds) {
      if (!livePurchases.has(purchaseId)) {
        throw createAppError(
          "PURCHASE_NOT_FOUND",
          "One or more Purchases in this allocation set no longer exist.",
        );
      }
    }
    const ftById = await lockLiveTransactionsForUpdate(tx, touchedTxIds);

    const before = await readAllocations(tx, touchedTxIds);
    const updateById = new Map(updates.map((u) => [u.allocationId, u]));
    const now = new Date();
    const patchChanges: {
      id: string;
      values: Partial<typeof financialTransactionAllocation.$inferInsert>;
    }[] = [];

    for (const txId of touchedTxIds) {
      const liveRows = before.get(txId) ?? [];
      const nextSlices: AllocationMinorInput[] = [];
      for (const row of liveRows) {
        if (removeSet.has(row.id)) continue;
        const upd = updateById.get(row.id);
        const nextPurchaseId = upd?.purchaseId ?? row.purchaseId;
        const nextConfirmsMerchant =
          upd?.confirmsMerchant ?? row.confirmsMerchant;
        nextSlices.push({
          purchaseId: nextPurchaseId,
          amountMinor: row.amountMinor,
          confirmsMerchant: nextConfirmsMerchant,
        });
        if (
          upd &&
          (nextPurchaseId !== row.purchaseId ||
            nextConfirmsMerchant !== row.confirmsMerchant)
        ) {
          patchChanges.push({
            id: row.id,
            values: {
              ...(upd.purchaseId !== undefined
                ? { purchaseId: upd.purchaseId }
                : {}),
              ...(upd.confirmsMerchant !== undefined
                ? { confirmsMerchant: upd.confirmsMerchant }
                : {}),
              updatedAt: now,
            },
          });
        }
      }

      const ftRow = ftById.get(txId)!;
      assertAllocationSetValid({
        transactionAmountMinor: ftRow.amount,
        kind: financialTransactionKind.parse(ftRow.kind),
        next: nextSlices,
      });
    }

    if (removeAllocationIds.length > 0) {
      await tx
        .delete(financialTransactionAllocation)
        .where(
          sql`${financialTransactionAllocation.id} = ANY(${uuidArrayParam(removeAllocationIds)})`,
        );
    }
    if (patchChanges.length > 0) {
      await updatePurchaseEventRecords(
        databaseForTransaction(tx),
        "FinancialTransactionAllocation",
        patchChanges,
        actor,
        { skipConservationCheck: true },
      );
    }

    const { changedTransactionIds, affectedPurchaseIds } =
      await applyAllocationChanges(tx, {
        transactionIds: touchedTxIds,
        before,
        actor,
      });
    await snapForeignPurchasesFxAfterCommit(tx, affectedPurchaseIds);
    return { changedTransactionIds, affectedPurchaseIds };
  });
}

/**
 * Explicit `row.confirmsMerchant` (including `false` from centralized
 * merchant-confirmation policy) is authoritative. Only when omitted
 * (`undefined`) does automation preserve prior independent confirmation
 * without creating it by default.
 */
export function allocationConfirmsMerchant(
  prior: { confirmsMerchant: boolean } | undefined,
  row: { confirmsMerchant?: boolean },
  actor: ActorContext,
) {
  if (row.confirmsMerchant !== undefined) return row.confirmsMerchant;
  const memberDecision = actor.channel !== "system" && actor.runId === null;
  return prior?.confirmsMerchant || memberDecision;
}

/** Resolve caller-supplied `PUR-` codes to ids, preserving order. */
export async function resolveAllocationInputs(
  db: Database | DrizzleTransaction,
  rows: readonly {
    purchaseId: PurchaseShortcode;
    amount: number;
    confirmsMerchant?: boolean;
  }[],
): Promise<AllocationInput[]> {
  if (rows.length === 0) return [];
  const ids = await resolveAllOrThrow(
    db,
    "purchase",
    rows.map((row) => row.purchaseId),
  );
  // resolveAllOrThrow throws naming every missing code, so the pairing is total.
  return rows.map((row, index) => ({
    purchaseId: ids[index]!,
    amount: row.amount,
    confirmsMerchant: row.confirmsMerchant,
  }));
}

/** Live allocation count per transaction — the "is this split?" question. */
export async function countLiveAllocations(
  tx: DrizzleTransaction,
  transactionIds: readonly FinancialTransactionId[],
): Promise<Map<FinancialTransactionId, number>> {
  if (!transactionIds.length) return new Map();
  const rows = await tx
    .select({
      transactionId: financialTransactionAllocation.transactionId,
      count: sql<number>`count(*)::int`,
    })
    .from(financialTransactionAllocation)
    .where(
      and(
        inArray(financialTransactionAllocation.transactionId, [
          ...transactionIds,
        ]),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .groupBy(financialTransactionAllocation.transactionId);
  return new Map(rows.map((row) => [row.transactionId, Number(row.count)]));
}

/** Transactions holding a live allocation against any of these purchases. */
export async function transactionIdsAllocatedTo(
  tx: DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<FinancialTransactionId[]> {
  if (purchaseIds.length === 0) return [];
  const rows = await tx
    .selectDistinct({
      transactionId: financialTransactionAllocation.transactionId,
    })
    .from(financialTransactionAllocation)
    .where(
      and(
        inArray(financialTransactionAllocation.purchaseId, [...purchaseIds]),
        notDeleted(financialTransactionAllocation),
      ),
    );
  return rows.map((row) => row.transactionId);
}

/**
 * The single Purchase a transaction's search/embedding subtitle should name,
 * picked deterministically from its live allocations.
 *
 * A correlated scalar rather than a joined subquery so it drops into an existing
 * leftJoin without a subquery alias. Lowest purchase id wins; for the ordinary
 * single-allocation transaction that is simply "its purchase".
 */
export const solePurchaseForTransaction = sql`(
  SELECT spa."purchaseId" FROM "FinancialTransactionAllocation" spa
  WHERE spa."transactionId" = "FinancialTransaction"."id"
    AND ${notDeleted("spa")}
  ORDER BY spa."purchaseId"
  LIMIT 1
)`;
