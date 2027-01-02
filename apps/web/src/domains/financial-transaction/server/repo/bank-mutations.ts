import type { ActorContext } from "@cubby/schemas/context";
import type { FinancialTransactionCreateInput } from "@cubby/schemas/financial-transaction";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { syncBankEventKindDecision } from "~/domains/financial-transaction/server/repo/transaction-kind-guard";
import { dismissNeedsYouByDedupeKeys } from "~/domains/needs-you/server/repo/needs-you";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  sourceTransactionRecord,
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
import { recordChange } from "~/server/generic/changes/repo/change";
import { jsonSnapshot } from "~/server/lib/canonical-json";

import {
  distinctRuns,
  insertMoneyAssignments,
  moneyPatchSql,
  type MoneyPatch,
} from "./money-patches";

const BANK_TRANSACTION_COLUMNS = [
  "accountId",
  "kind",
  "status",
  "amount",
  "transactionDate",
  "postedDate",
  "merchant",
  "rawDescription",
  "sourceCategory",
  "notes",
  "spendingCategoryId",
  "itemizationExpectation",
] as const;

type BankTransactionColumn = (typeof BANK_TRANSACTION_COLUMNS)[number];

const isBankTransactionColumn = (
  field: string,
): field is BankTransactionColumn =>
  BANK_TRANSACTION_COLUMNS.some((column) => column === field);

const serializeAuditValue = (value: unknown) =>
  typeof value === "bigint"
    ? value.toString()
    : value instanceof Date
      ? value.toISOString()
      : value;

type Create = {
  data: Omit<FinancialTransactionCreateInput, "accountId">;
  accountId: typeof financialAccount.$inferSelect.id;
};
type Change = {
  id: string;
  values: Partial<typeof financialTransaction.$inferInsert>;
};

async function insertDirectBankTransaction(
  tx: Database,
  accountId: typeof financialAccount.$inferSelect.id,
  data: Create["data"],
  actor: ActorContext,
) {
  const amount = moneyToMinor(data.amount);
  const created = await repositoryTransaction(tx, async (innerTx) =>
    insertPayloadWithIdentity(
      innerTx,
      financialTransaction,
      "financialTransaction",
      {
        accountId,
        kind: data.kind,
        status: data.status,
        amount,
        transactionDate: data.transactionDate ?? null,
        postedDate: data.postedDate ?? null,
        merchant: data.merchant ?? null,
        rawDescription: data.rawDescription ?? null,
        sourceCategory: data.sourceCategory ?? null,
        notes: data.notes ?? null,
        itemizationExpectation: data.itemizationExpectation ?? null,
      },
    ),
  );

  await logAuditEntry(tx, actor, {
    entityKind: "financialTransaction",
    entityId: created.id,
    action: "create",
    changes: computeChanges(
      {},
      {
        accountId: created.accountId,
        kind: created.kind,
        status: created.status,
        amount: created.amount.toString(),
        transactionDate: created.transactionDate,
        postedDate: created.postedDate,
        merchant: created.merchant,
        rawDescription: created.rawDescription,
        sourceCategory: created.sourceCategory,
        notes: created.notes,
        itemizationExpectation: created.itemizationExpectation,
      },
      [
        "accountId",
        "kind",
        "status",
        "amount",
        "transactionDate",
        "postedDate",
        "merchant",
        "rawDescription",
        "sourceCategory",
        "notes",
        "itemizationExpectation",
      ],
    ),
  });

  return created;
}

async function linkFallbackDirectTransactionToOccurrence(
  tx: Database,
  account: typeof financialAccount.$inferSelect,
  occurrence: typeof sourceTransactionRecord.$inferSelect,
  data: Create["data"],
  actor: ActorContext,
): Promise<typeof financialTransaction.$inferSelect> {
  const q = repositoryQueries(tx);
  const txRow = await insertDirectBankTransaction(tx, account.id, data, actor);
  const now = new Date();
  const [linked] = await q
    .update(sourceTransactionRecord)
    .set({
      acceptedTransactionId: txRow.id,
      accountId: account.id,
      version: sql`${sourceTransactionRecord.version} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(sourceTransactionRecord.id, occurrence.eventId),
        isNull(sourceTransactionRecord.acceptedTransactionId),
      ),
    )
    .returning({ id: sourceTransactionRecord.id });
  if (!linked) {
    throw createAppError(
      "FINANCIAL_TRANSACTION_SOURCE_REF_CONFLICT",
      "The source transaction record is already linked to a financial transaction.",
    );
  }
  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "sourceTransactionRecord",
      entityId: occurrence.eventId,
      action: "update",
      changes: {
        acceptedTransactionId: { from: null, to: txRow.id },
        ...(occurrence.accountId !== account.id
          ? {
              accountId: {
                from: occurrence.accountId,
                to: account.id,
              },
            }
          : {}),
      },
    }),
    recordChange(tx, {
      kind: "source",
      categories: ["financialTransaction"],
    }),
  ]);
  return txRow;
}

async function createBankTransactionFromOccurrence(
  tx: Database,
  account: typeof financialAccount.$inferSelect,
  occurrence: typeof sourceTransactionRecord.$inferSelect,
  data: Create["data"],
  actor: ActorContext,
): Promise<typeof financialTransaction.$inferSelect> {
  const q = repositoryQueries(tx);
  const assignmentValues: Record<string, unknown> = {
    accountId: account.id,
    kind: data.kind,
    status: data.status,
    amount: moneyToMinor(data.amount).toString(),
    transactionDate: data.transactionDate ?? null,
    postedDate: data.postedDate ?? null,
    merchant: data.merchant ?? null,
    rawDescription: data.rawDescription ?? null,
    sourceCategory: data.sourceCategory ?? null,
    notes: data.notes ?? null,
  };
  const actorKind =
    actor.channel === "system" || actor.runId ? "system" : "member";
  await insertMoneyAssignments(
    tx,
    Object.entries(assignmentValues).map(([field, value]) => ({
      channel: "assignment",
      subject: `bank:${occurrence.eventId}`,
      slot: field,
      field,
      kind: value === null ? "none" : "set",
      value: jsonSnapshot.parse(value),
      actorKind,
      actorId: actor.userId,
    })),
  );

  const outcome = await reconcileBankTransaction(
    tx,
    occurrence.currentObservationId ?? occurrence.id,
    {
      actor,
      kindHint: data.kind,
      itemizationExpectation: data.itemizationExpectation,
      skipDownstream: true,
    },
  );

  if (
    outcome.kind === "created" ||
    outcome.kind === "updated" ||
    outcome.kind === "attached"
  ) {
    const [txRow] = await q
      .select()
      .from(financialTransaction)
      .where(
        eq(
          financialTransaction.id,
          parseEntityId("financialTransaction", outcome.transactionId),
        ),
      )
      .limit(1);
    if (txRow) {
      if (outcome.kind === "attached") {
        await syncBankEventKindDecision(
          tx,
          [occurrence.eventId],
          txRow.kind,
          actor,
        );
      }
      return txRow;
    }
  }

  return linkFallbackDirectTransactionToOccurrence(
    tx,
    account,
    occurrence,
    data,
    actor,
  );
}

/**
 * Directly creates `FinancialTransaction` rows under `withMoneyLock` (ADR 0036).
 * When source refs name an existing `SourceTransactionRecord`, records member
 * decisions and invokes `reconcileBankTransaction` (falling back to direct
 * creation + linking if the occurrence is not yet ready for auto-booking).
 */
export async function createBankTransactions(
  db: Database,
  inputs: readonly Create[],
  actor: ActorContext,
) {
  if (!inputs.length) return [];
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const sourceShortcodes = inputs.flatMap((item) =>
      item.data.sourceRefs.map((ref) => ref.externalId),
    );
    const [accounts, occurrences] = await Promise.all([
      q
        .select()
        .from(financialAccount)
        .where(
          inArray(
            financialAccount.id,
            inputs.map((item) => item.accountId),
          ),
        ),
      sourceShortcodes.length > 0
        ? q
            .select()
            .from(sourceTransactionRecord)
            .where(
              and(
                inArray(sourceTransactionRecord.shortcode, sourceShortcodes),
                eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
              ),
            )
        : Promise.resolve([]),
    ]);

    const results: (typeof financialTransaction.$inferSelect)[] = [];
    for (const { data, accountId } of inputs) {
      const account = accounts.find((row) => row.id === accountId);
      if (!account || account.deletedAt) {
        throw createAppError(
          "REFERENCED_RECORD_MISSING",
          "The financial account is no longer live.",
        );
      }
      const occurrence = occurrences.find((row) =>
        data.sourceRefs.some(
          (ref) =>
            ref.source === row.source && ref.externalId === row.shortcode,
        ),
      );
      results.push(
        occurrence
          ? await createBankTransactionFromOccurrence(
              tx,
              account,
              occurrence,
              data,
              actor,
            )
          : await insertDirectBankTransaction(tx, account.id, data, actor),
      );
    }

    return results;
  });
}

/**
 * Directly updates `FinancialTransaction` columns under `withMoneyLock`,
 * recording `Decision` overrides and `AuditLog` entries without kernel machinery.
 */
export async function updateBankTransactions(
  db: Database,
  changes: readonly Change[],
  actor: ActorContext,
): Promise<void> {
  if (!changes.length) return;
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const ids = changes.map((change) =>
      parseEntityId("financialTransaction", change.id),
    );
    const existingRows = await q
      .select()
      .from(financialTransaction)
      .where(
        and(
          sql`${financialTransaction.id} = ANY(${textArrayParam(ids)}::uuid[])`,
          notDeleted(financialTransaction),
        ),
      );
    const rowById = new Map(existingRows.map((row) => [row.id, row]));

    for (const id of ids) {
      if (!rowById.has(id)) {
        throw createAppError(
          "REFERENCED_RECORD_MISSING",
          "The financial transaction is no longer live.",
        );
      }
    }

    const actorKind =
      actor.channel === "system" || actor.runId ? "system" : "member";
    const now = new Date();

    for (const run of distinctRuns(changes)) {
      const assignments: (typeof decision.$inferInsert)[] = [];
      const patches: MoneyPatch[] = [];
      const audits: AuditEntryInput[] = [];
      const dismiss: string[] = [];
      for (const change of run) {
        const id = parseEntityId("financialTransaction", change.id);
        const before = rowById.get(id)!;
        const definedEntries = Object.entries(change.values).filter(
          ([, value]) => value !== undefined,
        );
        if (definedEntries.length === 0) continue;

        // SAFETY: `definedEntries` comes from `Object.entries(change.values)` (`Partial<typeof financialTransaction.$inferInsert>`).
        const patch = Object.fromEntries(definedEntries) as Partial<
          typeof financialTransaction.$inferInsert
        >;
        if (
          before.proofTier === "assumed" &&
          actorKind === "member" &&
          patch.kind !== undefined &&
          patch.proofTier === undefined
        ) {
          patch.proofTier = "member_pinned";
        }
        const patchEntries = Object.entries(patch);

        for (const [field, value] of definedEntries) {
          if (!isBankTransactionColumn(field)) continue;
          assignments.push({
            channel: "assignment",
            subject: `financialTransaction:${id}`,
            slot: field,
            field,
            kind: value === null ? "none" : "set",
            value: jsonSnapshot.parse(serializeAuditValue(value)),
            actorKind,
            actorId: actor.userId,
          });
        }

        const beforeEntries = new Map<string, unknown>(Object.entries(before));
        const beforeAudit: Record<string, unknown> = {};
        const afterAudit: Record<string, unknown> = {};
        const auditFields: string[] = [];
        for (const [field, value] of patchEntries) {
          auditFields.push(field);
          beforeAudit[field] = serializeAuditValue(beforeEntries.get(field));
          afterAudit[field] = serializeAuditValue(value);
        }
        const diff = computeChanges(beforeAudit, afterAudit, auditFields);
        if (!diff) continue;

        patches.push({ id, values: { ...patch, updatedAt: now } });
        audits.push({
          entityKind: "financialTransaction",
          entityId: id,
          action: "update",
          changes: diff,
        });

        const nextProofTier = patch.proofTier ?? before.proofTier;
        if (before.proofTier === "assumed" && nextProofTier !== "assumed") {
          dismiss.push(
            `anomaly:large_assumed_charge:${id}`,
            `missing-fact:row:${id}`,
          );
        }

        // Keep local snapshot fresh in case the same transaction appears twice in `changes`.
        rowById.set(id, { ...before, ...patch, updatedAt: now });
      }
      await insertMoneyAssignments(tx, assignments);
      if (patches.length)
        await q.execute(moneyPatchSql(financialTransaction, patches));
      await logAuditEntries(tx, actor, audits);
      if (dismiss.length) await dismissNeedsYouByDedupeKeys(tx, dismiss);
    }
  });
}
