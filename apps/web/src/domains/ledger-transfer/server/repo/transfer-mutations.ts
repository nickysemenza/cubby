import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq, inArray, or, sql } from "drizzle-orm";

import { updateBankTransactions } from "~/domains/financial-transaction/server/repo/bank-mutations";
import {
  moneyPatchSql,
  type MoneyPatch,
} from "~/domains/financial-transaction/server/repo/money-patches";
import { isTransferPairKind } from "~/domains/ledger-transfer/server/policy/transfer-kind";
import {
  dismissNeedsYouByDedupeKey,
  dismissNeedsYouByDedupeKeys,
} from "~/domains/needs-you/server/repo/needs-you";
import type { Database } from "~/server/db";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerTransfer,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { createAppError } from "~/server/errors/app-error";
import {
  type AuditEntryInput,
  computeChanges,
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

type TransferRow = typeof ledgerTransfer.$inferSelect;
type TransferValues = Partial<typeof ledgerTransfer.$inferInsert>;
type BankRow = typeof financialTransaction.$inferSelect;

export async function loadTransferLegs(
  db: Database,
  requested: readonly string[],
  owners: readonly string[],
  key: "id" | "shortcode" = "id",
) {
  if (!requested.length && !owners.length) return [];
  const rows = await repositoryQueries(db)
    .select({
      bank: financialTransaction,
      accountDeletedAt: financialAccount.deletedAt,
      accountPartyId: financialAccount.ledgerPartyId,
      hasAllocation: sql<boolean>`EXISTS (
        SELECT 1 FROM ${financialTransactionAllocation}
        WHERE ${financialTransactionAllocation.transactionId} = ${financialTransaction.id}
          AND ${notDeleted(financialTransactionAllocation)}
      )`,
      hasBooking: sql<boolean>`EXISTS (
        SELECT 1 FROM "Expense" booked_expense
        WHERE booked_expense."bookingTransactionCode" = ${financialTransaction.shortcode}
          AND ${notDeleted("booked_expense")}
      )`,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        notDeleted(financialTransaction),
        or(
          requested.length
            ? sql`${financialTransaction[key]} = ANY(${columnArrayParam(requested)})`
            : undefined,
          owners.length
            ? sql`${financialTransaction.ledgerTransferId} = ANY(${columnArrayParam(owners)})`
            : undefined,
        ),
      ),
    );
  return rows.map(({ bank, ...admission }) => ({ ...bank, ...admission }));
}

type TransferLeg = Awaited<ReturnType<typeof loadTransferLegs>>[number];

export function assertTransferLegs(
  rows: readonly TransferLeg[],
  count: number,
  transfer: Pick<TransferRow, "fromPartyId" | "toPartyId" | "amount">,
  existingTransferId?: string,
) {
  if (rows.length !== count)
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
    rows.some(
      (row) =>
        row.accountDeletedAt !== null ||
        row.accountPartyId !==
          (row.amount > 0n ? transfer.fromPartyId : transfer.toPartyId),
    )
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
  if (rows.some((row) => row.hasAllocation || row.hasBooking))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Transfer evidence must be unallocated and have no live booked Expenses. Review recorded spending before using it as transfer evidence.",
    );
}

async function classifyLegs(
  db: Database,
  legs: readonly BankRow[],
  actor: ActorContext,
) {
  await updateBankTransactions(
    db,
    legs
      .filter((row) => !isTransferPairKind(row.kind))
      .map((row) => ({
        id: row.id,
        values: { kind: "account_transfer" },
      })),
    actor,
  );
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
    const ids = transactionIds.map((id) =>
      parseEntityId("financialTransaction", id),
    );
    const legs = await loadTransferLegs(tx, ids, []);
    assertTransferLegs(legs, new Set(ids).size, values);
    await classifyLegs(tx, legs, actor);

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

type TransferEventEdit = {
  current: TransferRow;
  values: TransferValues;
  legs?: { existing: BankRow[]; admitted: TransferLeg[] };
};

const serializeForAudit = (value: unknown) =>
  typeof value === "bigint"
    ? value.toString()
    : value instanceof Date
      ? value.toISOString()
      : value;

/** Writes already admitted edits with independent leg sets under the money gate. */
export async function writeTransferEvents(
  db: Database,
  edits: readonly TransferEventEdit[],
  actor: ActorContext,
) {
  await classifyLegs(
    db,
    edits.flatMap(({ legs }) => legs?.admitted ?? []),
    actor,
  );
  const now = new Date();
  const transfers: MoneyPatch[] = [];
  const detach: MoneyPatch[] = [];
  const attach: MoneyPatch[] = [];
  const audits: AuditEntryInput[] = [];
  const detachedPairs: Array<{ subject: string; other: string }> = [];
  for (const { current, values, legs } of edits) {
    const entries = Object.entries(values).filter(
      ([, value]) => value !== undefined,
    );
    const previous = new Map(Object.entries(current));
    const before = Object.fromEntries(
      entries.map(([field]) => [field, serializeForAudit(previous.get(field))]),
    );
    const after = Object.fromEntries(
      entries.map(([field, value]) => [field, serializeForAudit(value)]),
    );
    const changes = computeChanges(before, after, Object.keys(after));
    if (changes) {
      transfers.push({
        id: current.id,
        values: { ...Object.fromEntries(entries), updatedAt: now },
      });
      audits.push({
        entityKind: "ledgerTransfer",
        entityId: current.id,
        action: "update",
        changes,
      });
    }
    if (!legs) continue;

    const next = new Set(legs.admitted.map((leg) => leg.id));
    const existing = new Set(legs.existing.map((leg) => leg.id));
    const detachedLegs: BankRow[] = [];
    for (const leg of legs.existing) {
      if (next.has(leg.id)) continue;
      detachedLegs.push(leg);
      detach.push({
        id: leg.id,
        values: { ledgerTransferId: null, updatedAt: now },
      });
      audits.push(attachmentAudit(leg, null));
    }
    // Remember when a leg is explicitly removed from a transfer so automatic
    // one-sided transfer completion does not silently re-attach it later.
    for (const removed of detachedLegs) {
      for (const kept of legs.admitted) {
        if (removed.id === kept.id) continue;
        if (removed.amount > 0n === kept.amount > 0n) continue;
        const [subject, other] = [
          `financialTransaction:${removed.id}`,
          `financialTransaction:${kept.id}`,
        ].sort();
        detachedPairs.push({ subject: subject!, other: other! });
      }
    }
    for (const leg of legs.admitted) {
      if (existing.has(leg.id)) continue;
      attach.push({
        id: leg.id,
        values: { ledgerTransferId: current.id, updatedAt: now },
      });
      audits.push(attachmentAudit(leg, current.id));
    }
  }

  const q = repositoryQueries(db);
  if (transfers.length)
    await q.execute(moneyPatchSql(ledgerTransfer, transfers));
  // Release occupied sign slots before filling them. The indexes are immediate.
  if (detach.length)
    await q.execute(moneyPatchSql(financialTransaction, detach));
  if (attach.length)
    await q.execute(moneyPatchSql(financialTransaction, attach));
  if (detachedPairs.length) {
    const actorKind: "system" | "agent" | "member" =
      actor.channel === "system"
        ? "system"
        : actor.agentId
          ? "agent"
          : "member";
    await q.insert(decision).values(
      detachedPairs.map(({ subject, other }) => ({
        channel: "identity" as const,
        subject,
        slot: other,
        field: other,
        kind: "distinct" as const,
        value: other,
        other,
        actorKind,
        actorId: actor.agentId ?? actor.userId ?? null,
      })),
    );
  }
  await logAuditEntries(db, actor, audits);
  if (attach.length)
    await dismissNeedsYouByDedupeKeys(
      db,
      attach.map(({ id }) => `duplicate:transfer:${id}`),
    );
}

function attachmentAudit(
  leg: BankRow,
  owner: TransferRow["id"] | null,
): AuditEntryInput {
  return {
    entityKind: "financialTransaction",
    entityId: leg.id,
    action: "update",
    changes: { ledgerTransferId: { from: leg.ledgerTransferId, to: owner } },
  };
}

export async function updateTransferEvent(
  db: Database,
  id: string,
  values: TransferValues,
  transactions: readonly string[] | undefined,
  actor: ActorContext,
) {
  return withMoneyLock(db, async (tx) => {
    const [current] = await repositoryQueries(tx)
      .select()
      .from(ledgerTransfer)
      .where(
        and(
          eq(ledgerTransfer.id, parseEntityId("ledgerTransfer", id)),
          notDeleted(ledgerTransfer),
        ),
      )
      .limit(1);
    if (!current)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Transfer is no longer live.",
      );

    let legs: TransferEventEdit["legs"];
    if (transactions !== undefined) {
      const ids = new Set(
        transactions.map((code) => parseEntityId("financialTransaction", code)),
      );
      const rows = await loadTransferLegs(tx, [...ids], [current.id]);
      const admitted = rows.filter((row) => ids.has(row.id));
      assertTransferLegs(
        admitted,
        ids.size,
        { ...current, ...values },
        current.id,
      );
      legs = {
        admitted,
        existing: rows.filter((row) => row.ledgerTransferId === current.id),
      };
    }
    await writeTransferEvents(tx, [{ current, values, legs }], actor);
  });
}
