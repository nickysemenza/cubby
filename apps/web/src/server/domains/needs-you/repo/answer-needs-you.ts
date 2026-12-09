import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  financialAccount,
  financialTransaction,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { reconcileEmail } from "~/server/domains/email/repo/reconcile-email";
import {
  mergeTwinFinancialTransactions,
  reconcileBankTransaction,
} from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import {
  linkConfirmedTransferPair,
  matchTransferPair,
} from "~/server/domains/ledger-transfer/repo/match-transfer-pair";
import {
  dismissNeedsYouByDedupeKey,
  markNeedsYouAnswered,
} from "~/server/domains/needs-you/repo/needs-you";
import {
  preparePurchasePairMerge,
  reconcilePurchaseOrder,
} from "~/server/domains/purchase-money/repo/reconcile-purchase-order";
import { mergePurchases } from "~/server/domains/purchase/repo/purchase";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

const accountPayloadSchema = z.object({
  accountId: z.string().min(1),
  accountShortcode: z.string().optional(),
  source: z.string().optional(),
  accountDescriptor: z.string().optional(),
  descriptor: z.string().optional(),
  providerAccountId: z.string().nullable().optional(),
  standing: z.boolean().optional(),
});

const purchaserPayloadSchema = z.object({
  emailId: z.string().min(1).optional(),
  partyId: z.string().min(1),
  partyShortcode: z.string().optional(),
  checksum: z.string().nullable().optional(),
});

const pairPayloadSchema = z.object({
  primaryId: z.string().min(1).optional(),
  secondaryId: z.string().min(1).optional(),
  emailId: z.string().min(1).optional(),
  purchaseId: z.string().min(1).optional(),
  observationId: z.string().min(1).optional(),
});

export type AnswerNeedsYouResult = {
  questionId: string;
  actionId: string;
  kind: NeedsYouQuestionAction["kind"];
  notice?: string;
};

async function recordMemberDecision(
  tx: Database,
  actor: ActorContext,
  input: {
    channel: "assignment" | "identity";
    subject: string;
    slot: string;
    field: string | null;
    kind: "set" | "same" | "distinct";
    value?: typeof decision.$inferInsert.value;
    other?: string | null;
  },
): Promise<void> {
  await repositoryQueries(tx)
    .insert(decision)
    .values({
      channel: input.channel,
      subject: input.subject,
      slot: input.slot,
      field: input.field,
      kind: input.kind,
      value: input.value ?? null,
      other: input.other ?? null,
      actorKind: "member",
      actorId: actor.userId,
    });
}

async function applyMapAccountAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string | undefined> {
  const parsed = accountPayloadSchema.parse(action.payload);
  const q = repositoryQueries(tx);
  const accountId = parseEntityId("financialAccount", parsed.accountId);
  const [account] = await q
    .select()
    .from(financialAccount)
    .where(
      and(eq(financialAccount.id, accountId), notDeleted(financialAccount)),
    )
    .limit(1);

  if (!account) {
    throw createAppError(
      "FINANCIAL_ACCOUNT_NOT_FOUND",
      "Selected financial account not found.",
    );
  }

  // Record Decision on the SourceTransactionRecord so replays keep the mapping.
  await recordMemberDecision(tx, actor, {
    channel: "assignment",
    subject: `sourceTransactionRecord:${row.primaryEntityId}`,
    slot: "accountId",
    field: "accountId",
    kind: "set",
    value: account.shortcode,
  });

  const siblingSourceRecordIds = new Set<string>();

  const descriptor = parsed.accountDescriptor ?? parsed.descriptor;

  // If standing mapping requested and source/alias present, append sourceAlias on FinancialAccount.
  if (parsed.standing && parsed.source && descriptor) {
    const existingAliases = account.sourceAliases ?? [];
    const alreadyMapped = existingAliases.some(
      (a) =>
        a.source === parsed.source &&
        a.alias === descriptor &&
        (a.externalAccountId ?? null) === (parsed.providerAccountId ?? null),
    );
    if (!alreadyMapped) {
      const nextAliases = [
        ...existingAliases,
        {
          source: parsed.source,
          alias: descriptor,
          externalAccountId: parsed.providerAccountId ?? null,
        },
      ];
      await q
        .update(financialAccount)
        .set({ sourceAliases: nextAliases, updatedAt: new Date() })
        .where(eq(financialAccount.id, account.id));
      await logAuditEntry(tx, actor, {
        entityKind: "financialAccount",
        entityId: account.id,
        action: "update",
        changes: {
          sourceAliases: { from: existingAliases, to: nextAliases },
        },
      });
    }

    const siblingQuestions = await q
      .select({
        primaryEntity: needsYouQuestion.primaryEntity,
        primaryEntityId: needsYouQuestion.primaryEntityId,
      })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, row.clusterKey),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    for (const sibling of siblingQuestions) {
      if (
        sibling.primaryEntity === "sourceTransactionRecord" &&
        sibling.primaryEntityId !== row.primaryEntityId
      ) {
        siblingSourceRecordIds.add(sibling.primaryEntityId);
      }
    }

    // Dismiss sibling open questions in the exact same account cluster.
    await q
      .update(needsYouQuestion)
      .set({
        status: needsYouQuestionStatus.enum.answered,
        answeredActionId: action.id,
        answeredByUserId: actor.userId,
        answeredAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(needsYouQuestion.clusterKey, row.clusterKey),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
  }

  // Follow-up bank reconciliation for the mapped record and any standing cluster siblings.
  if (row.primaryEntity === "sourceTransactionRecord") {
    await reconcileBankTransaction(tx, row.primaryEntityId, { actor });
  }
  for (const siblingId of siblingSourceRecordIds) {
    await reconcileBankTransaction(tx, siblingId, { actor });
  }

  return `Mapped to ${account.name}.`;
}

async function applySetPurchaserAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string | undefined> {
  const parsed = purchaserPayloadSchema.parse(action.payload);
  const q = repositoryQueries(tx);
  const partyId = parseEntityId("ledgerParty", parsed.partyId);

  if (row.primaryEntity === "email") {
    const [mail] = await q
      .select({ id: email.id, checksum: email.checksum })
      .from(email)
      .where(
        and(
          eq(email.id, parseEntityId("email", row.primaryEntityId)),
          notDeleted(email),
        ),
      )
      .limit(1);
    if (!mail) {
      throw createAppError("EMAIL_NOT_FOUND", "Email record not found.");
    }
    await recordMemberDecision(tx, actor, {
      channel: "assignment",
      subject: `email:${mail.id}`,
      slot: "purchaser",
      field: "purchaser",
      kind: "set",
      value: {
        partyId,
        checksum: parsed.checksum ?? mail.checksum,
      },
    });
    await logAuditEntry(tx, actor, {
      entityKind: "email",
      entityId: mail.id,
      action: "update",
      changes: {
        purchaserPartyId: { from: null, to: partyId },
      },
    });
    await reconcileEmail(tx, mail.id);
    return `Recorded purchaser choice on ${row.primaryShortcode}.`;
  }

  if (row.primaryEntity === "purchase") {
    const pid = parseEntityId("purchase", row.primaryEntityId);
    const [existing] = await q
      .select({
        id: purchase.id,
        purchaserOverrideId: purchase.purchaserOverrideId,
      })
      .from(purchase)
      .where(and(eq(purchase.id, pid), notDeleted(purchase)))
      .limit(1);
    if (!existing) {
      throw createAppError("PURCHASE_NOT_FOUND", "Purchase record not found.");
    }
    await q
      .update(purchase)
      .set({ purchaserOverrideId: partyId, updatedAt: new Date() })
      .where(eq(purchase.id, existing.id));
    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: existing.id,
      action: "update",
      changes: {
        purchaserOverrideId: {
          from: existing.purchaserOverrideId,
          to: partyId,
        },
      },
    });
    return `Updated purchaser on ${row.primaryShortcode}.`;
  }

  return undefined;
}

async function applyKeepDistinctAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  parsed: z.infer<typeof pairPayloadSchema>,
  subject: string,
  other: string,
  secondarySubject: string,
): Promise<string> {
  const q = repositoryQueries(tx);
  await recordMemberDecision(tx, actor, {
    channel: "identity",
    subject,
    slot: other,
    field: other,
    kind: "distinct",
    other,
  });
  if (
    row.primaryEntity === "email" ||
    row.primaryEntity === "purchase" ||
    row.primaryEntity === "financialTransaction"
  ) {
    await logAuditEntry(tx, actor, {
      entityKind: row.primaryEntity,
      entityId: row.primaryEntityId,
      action: "update",
      changes: {
        distinctFrom: { from: null, to: secondarySubject },
      },
    });
  }
  if (row.primaryEntity === "email" && row.secondaryEntity === "purchase") {
    const pid = parsed.purchaseId ?? row.secondaryEntityId!;
    const [mail] = await q
      .select({ checksum: email.checksum })
      .from(email)
      .where(eq(email.id, parseEntityId("email", row.primaryEntityId)))
      .limit(1);
    const linkSlot = `link:${pid}:${crypto.randomUUID()}`;
    await recordMemberDecision(tx, actor, {
      channel: "assignment",
      subject: `email:${row.primaryEntityId}`,
      slot: linkSlot,
      field: linkSlot,
      kind: "set",
      value: {
        decision: "distinct",
        evidenceChecksum: mail?.checksum ?? null,
        proposedBy: "member",
      },
    });
    await reconcileEmail(tx, row.primaryEntityId);
  } else if (
    row.primaryEntity === "sourceTransactionRecord" &&
    row.secondaryEntity === "financialTransaction"
  ) {
    await reconcileBankTransaction(tx, row.primaryEntityId, { actor });
  } else if (
    row.primaryEntity === "financialTransaction" &&
    row.secondaryEntity === "financialTransaction"
  ) {
    await matchTransferPair(tx, row.primaryEntityId, { actor });
  } else if (
    row.primaryEntity === "financialTransaction" &&
    row.secondaryEntity === "purchase"
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId: row.primaryEntityId },
      { actor },
    );
  } else if (
    row.primaryEntity === "sourceOrderObservation" &&
    row.secondaryEntity === "purchase"
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "order", observationId: row.primaryEntityId },
      { actor },
    );
  } else if (
    row.primaryEntity === "purchase" &&
    row.secondaryEntity === "purchase" &&
    parsed.observationId
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "order", observationId: parsed.observationId },
      { actor },
    );
  }
  return `Kept ${row.primaryShortcode} and ${row.secondaryShortcode} separate.`;
}

async function applyPairAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string | undefined> {
  const parsed = pairPayloadSchema.parse(action.payload);
  const q = repositoryQueries(tx);
  const primarySubject = `${row.primaryEntity}:${row.primaryEntityId}`;
  const secondarySubject =
    row.secondaryEntity && row.secondaryEntityId
      ? `${row.secondaryEntity}:${row.secondaryEntityId}`
      : null;

  if (!secondarySubject) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Duplicate/conflict question is missing its comparison record.",
    );
  }

  const [subject, other] = [primarySubject, secondarySubject].sort();
  if (action.kind === "keep_distinct") {
    return applyKeepDistinctAction(
      tx,
      actor,
      row,
      parsed,
      subject!,
      other!,
      secondarySubject,
    );
  }

  // `merge_same`
  await recordMemberDecision(tx, actor, {
    channel: "identity",
    subject: subject!,
    slot: other!,
    field: other!,
    kind: "same",
    other: other!,
  });

  // For email <-> purchase links, record an explicit link assignment and reconcile email.
  if (
    row.primaryEntity === "email" &&
    row.secondaryEntity === "purchase" &&
    (parsed.purchaseId || row.secondaryEntityId)
  ) {
    const pid = parsed.purchaseId ?? row.secondaryEntityId!;
    const [mail] = await q
      .select({ checksum: email.checksum })
      .from(email)
      .where(eq(email.id, parseEntityId("email", row.primaryEntityId)))
      .limit(1);
    const linkSlot = `link:${pid}:${crypto.randomUUID()}`;
    await recordMemberDecision(tx, actor, {
      channel: "assignment",
      subject: `email:${row.primaryEntityId}`,
      slot: linkSlot,
      field: linkSlot,
      kind: "set",
      value: {
        decision: "linked",
        evidenceChecksum: mail?.checksum ?? null,
        proposedBy: "member",
      },
    });
    await logAuditEntry(tx, actor, {
      entityKind: "email",
      entityId: row.primaryEntityId,
      action: "update",
      changes: {
        linkedPurchaseId: { from: null, to: pid },
      },
    });
    await reconcileEmail(tx, row.primaryEntityId);
    return `Linked ${row.primaryShortcode} to ${row.secondaryShortcode}.`;
  }

  // For two bank transactions: same sign -> twin merge; opposite sign -> transfer pair link.
  if (
    row.primaryEntity === "financialTransaction" &&
    row.secondaryEntity === "financialTransaction" &&
    row.secondaryEntityId
  ) {
    const firstId = parseEntityId("financialTransaction", row.primaryEntityId);
    const secondId = parseEntityId(
      "financialTransaction",
      row.secondaryEntityId,
    );
    const txRows = await q
      .select({
        id: financialTransaction.id,
        shortcode: financialTransaction.shortcode,
        amount: financialTransaction.amount,
      })
      .from(financialTransaction)
      .where(
        and(
          inArray(financialTransaction.id, [firstId, secondId]),
          notDeleted(financialTransaction),
        ),
      );
    const first = txRows.find((r) => r.id === firstId);
    const second = txRows.find((r) => r.id === secondId);
    if (!first || !second) {
      throw createAppError(
        "REFERENCED_RECORD_MISSING",
        "Both financial transactions must be live.",
      );
    }

    const sameSign =
      (first.amount > 0n && second.amount > 0n) ||
      (first.amount < 0n && second.amount < 0n);
    if (sameSign) {
      const merged = await mergeTwinFinancialTransactions(
        tx,
        first.id,
        second.id,
        actor,
      );
      return `Merged duplicate transaction ${merged.loserShortcode} into ${merged.keepShortcode}.`;
    }

    const linked = await linkConfirmedTransferPair(
      tx,
      {
        firstTransactionId: first.id,
        secondTransactionId: second.id,
      },
      actor,
    );
    return `Linked ${row.primaryShortcode} and ${row.secondaryShortcode} as ${linked.transferShortcode}.`;
  }

  // For two purchases: merge duplicate purchase into keeper and settle any order observations.
  if (
    row.primaryEntity === "purchase" &&
    row.secondaryEntity === "purchase" &&
    row.secondaryEntityId
  ) {
    const primaryId = parseEntityId("purchase", row.primaryEntityId);
    const secondaryId = parseEntityId("purchase", row.secondaryEntityId);
    const purchaseRows = await q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        orderId: purchase.orderId,
      })
      .from(purchase)
      .where(
        and(
          inArray(purchase.id, [primaryId, secondaryId]),
          notDeleted(purchase),
        ),
      );
    const primary = purchaseRows.find((r) => r.id === primaryId);
    const secondary = purchaseRows.find((r) => r.id === secondaryId);
    if (!primary || !secondary) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        "Both purchase records must be live to merge.",
      );
    }
    const { keeper, loser } = await preparePurchasePairMerge(tx, {
      primary,
      secondary,
      actor,
    });

    await mergePurchases(
      tx,
      {
        keepId: parseShortcodeFor("purchase", keeper.shortcode),
        mergeIds: [parseShortcodeFor("purchase", loser.shortcode)],
      },
      actor,
    );

    const observations = await q
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.purchaseId, keeper.id));
    const obsIds = new Set(observations.map((obs) => obs.id));
    if (parsed.observationId) obsIds.add(parsed.observationId);
    for (const obsId of obsIds) {
      await reconcilePurchaseOrder(
        tx,
        { kind: "order", observationId: obsId },
        { actor },
      );
    }

    return `Merged ${loser.shortcode} into ${keeper.shortcode}.`;
  }

  // Follow-up reconciliation for bank/order attachment questions.
  if (
    row.primaryEntity === "sourceTransactionRecord" &&
    row.secondaryEntity === "financialTransaction"
  ) {
    await reconcileBankTransaction(tx, row.primaryEntityId, { actor });
  } else if (
    row.primaryEntity === "financialTransaction" &&
    row.secondaryEntity === "purchase"
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId: row.primaryEntityId },
      { actor },
    );
  } else if (
    row.primaryEntity === "sourceOrderObservation" &&
    row.secondaryEntity === "purchase"
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "order", observationId: row.primaryEntityId },
      { actor },
    );
  }

  return `Confirmed ${row.primaryShortcode} and ${row.secondaryShortcode} are the same.`;
}

/**
 * Answers one open `NeedsYouQuestion` directly inside a serialized transaction,
 * recording `Decision` + `AuditLog` entries, invoking follow-up reconciliation,
 * and closing the question (ADR 0036).
 */
export async function answerNeedsYouQuestion(
  db: Database,
  actor: ActorContext,
  input: {
    questionId: string;
    actionId: string;
  },
): Promise<AnswerNeedsYouResult> {
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [row] = await q
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.id, input.questionId),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      )
      .limit(1);

    if (!row) {
      throw createAppError(
        "JOB_NOT_FOUND",
        "This question has already been answered or dismissed.",
      );
    }

    const action = row.actions.find(
      (candidate) => candidate.id === input.actionId,
    );
    if (!action) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Selected action is no longer offered on this question.",
      );
    }

    if (action.kind === "dismiss") {
      await dismissNeedsYouByDedupeKey(tx, row.dedupeKey);
      return {
        questionId: row.id,
        actionId: action.id,
        kind: action.kind,
        notice: "Dismissed.",
      };
    }

    // Mark answered inside the transaction before follow-up reconcilers can
    // call dismissNeedsYouForRecord so answeredByUserId/answeredAt are preserved.
    await markNeedsYouAnswered(tx, {
      id: row.id,
      actionId: action.id,
      userId: actor.userId,
    });

    let notice: string | undefined;
    switch (action.kind) {
      case "map_account":
        notice = await applyMapAccountAction(tx, actor, row, action);
        break;
      case "set_purchaser":
        notice = await applySetPurchaserAction(tx, actor, row, action);
        break;
      case "merge_same":
      case "keep_distinct":
        notice = await applyPairAction(tx, actor, row, action);
        break;
      default: {
        const unreachable: never = action.kind;
        throw new Error(`Unhandled action kind: ${String(unreachable)}`);
      }
    }

    return {
      questionId: row.id,
      actionId: action.id,
      kind: action.kind,
      notice,
    };
  });
}

/**
 * Answers multiple open `NeedsYouQuestion` rows in one cluster inside a single
 * serialized transaction. Refuses bulk merges on `duplicate_or_conflict` rows.
 */
export async function answerNeedsYouCluster(
  db: Database,
  actor: ActorContext,
  input: {
    clusterKey: string;
    actionId: string;
    questionIds: readonly string[];
  },
): Promise<{
  applied: number;
  skipped: number;
  remaining: number;
}> {
  let applied = 0;
  let skipped = 0;

  for (const questionId of input.questionIds) {
    const [row] = await repositoryQueries(db)
      .select({
        id: needsYouQuestion.id,
        kind: needsYouQuestion.kind,
        clusterKey: needsYouQuestion.clusterKey,
        status: needsYouQuestion.status,
      })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, questionId))
      .limit(1);

    if (
      !row ||
      row.status !== needsYouQuestionStatus.enum.open ||
      row.clusterKey !== input.clusterKey ||
      row.kind === "duplicate_or_conflict"
    ) {
      skipped += 1;
      continue;
    }

    await answerNeedsYouQuestion(db, actor, {
      questionId,
      actionId: input.actionId,
    });
    applied += 1;
  }

  const remainingRows = await repositoryQueries(db)
    .select({ id: needsYouQuestion.id })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, input.clusterKey),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    );

  return {
    applied,
    skipped,
    remaining: remainingRows.length,
  };
}
