import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq, inArray, isNull } from "drizzle-orm";

import { updateBankTransactions } from "~/domains/financial-transaction/server/repo/bank-mutations";
import { isTransferPairKind } from "~/domains/ledger-transfer/server/policy/transfer-kind";
import { dismissNeedsYouByDedupeKey } from "~/domains/needs-you/server/repo/needs-you";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerTransfer,
} from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

async function admitTransferLegs(
  db: Database,
  ids: readonly string[],
  actor: ActorContext,
  transfer: Pick<
    typeof ledgerTransfer.$inferSelect,
    "fromPartyId" | "toPartyId" | "amount"
  >,
  existingTransferId?: string,
) {
  if (!ids.length) return [];
  const q = repositoryQueries(db);
  const parsedIds = ids.map((id) => parseEntityId("financialTransaction", id));
  const rows = await q
    .select()
    .from(financialTransaction)
    .where(inArray(financialTransaction.id, parsedIds));
  if (rows.length !== new Set(ids).size || rows.some((row) => row.deletedAt))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer evidence must name live bank events.",
    );
  if (
    rows.some(
      (row) =>
        row.ledgerTransferId !== null &&
        row.ledgerTransferId !== existingTransferId,
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer evidence is already linked to another ledger transfer.",
    );
  const accounts = await q
    .select()
    .from(financialAccount)
    .where(
      inArray(
        financialAccount.id,
        rows.map((row) => row.accountId),
      ),
    );
  if (
    rows.some(
      (row) =>
        !["observed", "pending", "posted"].includes(row.status) ||
        (row.amount < 0n ? -row.amount : row.amount) !== transfer.amount,
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer evidence must have observed, pending, or posted status and match the transfer amount.",
    );
  if (
    rows.some((row) => {
      const account = accounts.find((value) => value.id === row.accountId);
      return (
        !account ||
        account.deletedAt ||
        account.ledgerPartyId !==
          (row.amount > 0n ? transfer.fromPartyId : transfer.toPartyId)
      );
    })
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Each evidence transaction account must map to its transfer endpoint party.",
    );
  if (rows.length === 2 && rows[0]!.amount > 0n === rows[1]!.amount > 0n)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Two-sided transfer evidence requires one positive and one negative transaction.",
    );
  if (rows.length === 2 && rows[0]!.accountId === rows[1]!.accountId)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Two-sided transfer evidence must use distinct financial accounts.",
    );
  const [slices, lines] = await Promise.all([
    q
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(
            financialTransactionAllocation.transactionId,
            rows.map((row) => row.id),
          ),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      ),
    q
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          inArray(
            expense.bookingTransactionCode,
            rows.map((row) => row.shortcode),
          ),
          isNull(expense.deletedAt),
        ),
      ),
  ]);
  if (slices.length || lines.length)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer evidence must be unallocated and have no live booked Expenses. Review recorded spending before using it as transfer evidence.",
    );
  const changed = rows.filter((row) => !isTransferPairKind(row.kind));
  if (changed.length) {
    await updateBankTransactions(
      db,
      changed.map((row) => ({
        id: row.id,
        values: { kind: "account_transfer" },
      })),
      actor,
    );
  }
  return rows;
}

export async function createTransferEvent(
  db: Database,
  values: Pick<
    typeof ledgerTransfer.$inferInsert,
    "fromPartyId" | "toPartyId" | "amount" | "date" | "notes"
  >,
  transactionIds: readonly string[],
  actor: ActorContext,
) {
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const legs = await admitTransferLegs(tx, transactionIds, actor, values);

    const created = await repositoryTransaction(tx, async (innerTx) =>
      insertPayloadWithIdentity(innerTx, ledgerTransfer, "ledgerTransfer", {
        shortcode: generateShortcode("ledgerTransfer"),
        fromPartyId: values.fromPartyId,
        toPartyId: values.toPartyId,
        amount: values.amount,
        date: values.date,
        notes: values.notes ?? null,
      }),
    );

    const now = new Date();
    if (legs.length > 0) {
      const legIds = legs.map((leg) => leg.id);
      await q
        .update(financialTransaction)
        .set({ ledgerTransferId: created.id, updatedAt: now })
        .where(inArray(financialTransaction.id, legIds));

      for (const leg of legs) {
        await logAuditEntry(tx, actor, {
          entityKind: "financialTransaction",
          entityId: leg.id,
          action: "update",
          changes: {
            ledgerTransferId: { from: leg.ledgerTransferId, to: created.id },
          },
        });
        await dismissNeedsYouByDedupeKey(tx, `duplicate:transfer:${leg.id}`);
      }
      if (legs.length === 2) {
        const pairKey = [legs[0]!.id, legs[1]!.id].sort().join("|");
        await dismissNeedsYouByDedupeKey(tx, `duplicate:transfer:${pairKey}`);
      }
    }

    await logAuditEntry(tx, actor, {
      entityKind: "ledgerTransfer",
      entityId: created.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          fromPartyId: created.fromPartyId,
          toPartyId: created.toPartyId,
          amount: created.amount.toString(),
          date: created.date,
          notes: created.notes,
        },
        ["fromPartyId", "toPartyId", "amount", "date", "notes"],
      ),
    });

    return created.id;
  });
}

export async function updateTransferEvent(
  db: Database,
  id: string,
  values: Partial<typeof ledgerTransfer.$inferInsert>,
  transactions: readonly string[] | undefined,
  actor: ActorContext,
) {
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const transferId = parseEntityId("ledgerTransfer", id);
    const [current] = await q
      .select()
      .from(ledgerTransfer)
      .where(and(eq(ledgerTransfer.id, transferId), notDeleted(ledgerTransfer)))
      .limit(1);
    if (!current) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Transfer is no longer live.",
      );
    }

    const admittedLegs =
      transactions !== undefined
        ? await admitTransferLegs(
            tx,
            transactions,
            actor,
            { ...current, ...values },
            current.id,
          )
        : undefined;

    const patchEntries = Object.entries(values).filter(
      ([, value]) => value !== undefined,
    );
    const now = new Date();
    if (patchEntries.length > 0) {
      // SAFETY: `patchEntries` comes directly from `Object.entries(values)` where `values` is `Partial<typeof ledgerTransfer.$inferInsert>`.
      const patch = Object.fromEntries(patchEntries) as Partial<
        typeof ledgerTransfer.$inferInsert
      >;
      const serializeForAudit = (val: unknown) =>
        typeof val === "bigint"
          ? val.toString()
          : val instanceof Date
            ? val.toISOString()
            : val;
      const currentEntries = new Map<string, unknown>(Object.entries(current));
      const beforeAudit: Record<string, unknown> = {};
      const afterAudit: Record<string, unknown> = {};
      const fields: string[] = [];
      for (const [field, value] of patchEntries) {
        fields.push(field);
        beforeAudit[field] = serializeForAudit(currentEntries.get(field));
        afterAudit[field] = serializeForAudit(value);
      }
      const changes = computeChanges(beforeAudit, afterAudit, fields);
      if (changes) {
        await q
          .update(ledgerTransfer)
          .set({ ...patch, updatedAt: now })
          .where(eq(ledgerTransfer.id, current.id));
        await logAuditEntry(tx, actor, {
          entityKind: "ledgerTransfer",
          entityId: current.id,
          action: "update",
          changes,
        });
      }
    }

    if (admittedLegs !== undefined) {
      const existingLegs = await q
        .select({
          id: financialTransaction.id,
          ledgerTransferId: financialTransaction.ledgerTransferId,
        })
        .from(financialTransaction)
        .where(
          and(
            eq(financialTransaction.ledgerTransferId, current.id),
            notDeleted(financialTransaction),
          ),
        );

      const nextSet = new Set(admittedLegs.map((leg) => leg.id));
      const existingSet = new Set(existingLegs.map((leg) => leg.id));

      const toUnlink = existingLegs.filter((leg) => !nextSet.has(leg.id));
      const toLink = admittedLegs.filter((leg) => !existingSet.has(leg.id));

      if (toUnlink.length > 0) {
        await q
          .update(financialTransaction)
          .set({ ledgerTransferId: null, updatedAt: now })
          .where(
            inArray(
              financialTransaction.id,
              toUnlink.map((leg) => leg.id),
            ),
          );
        for (const leg of toUnlink) {
          await logAuditEntry(tx, actor, {
            entityKind: "financialTransaction",
            entityId: leg.id,
            action: "update",
            changes: {
              ledgerTransferId: { from: current.id, to: null },
            },
          });
        }
      }

      if (toLink.length > 0) {
        await q
          .update(financialTransaction)
          .set({ ledgerTransferId: current.id, updatedAt: now })
          .where(
            inArray(
              financialTransaction.id,
              toLink.map((leg) => leg.id),
            ),
          );
        for (const leg of toLink) {
          await logAuditEntry(tx, actor, {
            entityKind: "financialTransaction",
            entityId: leg.id,
            action: "update",
            changes: {
              ledgerTransferId: { from: leg.ledgerTransferId, to: current.id },
            },
          });
          await dismissNeedsYouByDedupeKey(tx, `duplicate:transfer:${leg.id}`);
        }
      }
    }
  });
}
