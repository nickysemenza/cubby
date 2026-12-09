import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision } from "~/server/db/kernel-schema";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email, financialAccount, purchase } from "~/server/db/schema";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { linkConfirmedTransferPair } from "~/server/domains/ledger-transfer/repo/match-transfer-pair";
import {
  dismissNeedsYouByDedupeKey,
  markNeedsYouAnswered,
} from "~/server/domains/needs-you/repo/needs-you";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

const accountPayloadSchema = z.object({
  accountId: z.string().min(1),
  accountShortcode: z.string().optional(),
  source: z.string().optional(),
  accountDescriptor: z.string().optional(),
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

  // If standing mapping requested and source/alias present, append sourceAlias on FinancialAccount.
  if (parsed.standing && parsed.source && parsed.accountDescriptor) {
    const existingAliases = account.sourceAliases ?? [];
    const alreadyMapped = existingAliases.some(
      (a) =>
        a.source === parsed.source &&
        a.alias === parsed.accountDescriptor &&
        (a.externalAccountId ?? null) === (parsed.providerAccountId ?? null),
    );
    if (!alreadyMapped) {
      const nextAliases = [
        ...existingAliases,
        {
          source: parsed.source,
          alias: parsed.accountDescriptor,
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

async function applyPairAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string | undefined> {
  const parsed = pairPayloadSchema.parse(action.payload);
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
    await recordMemberDecision(tx, actor, {
      channel: "identity",
      subject: subject!,
      slot: other!,
      field: other!,
      kind: "distinct",
      other: other!,
    });
    return `Kept ${row.primaryShortcode} and ${row.secondaryShortcode} separate.`;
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

  // For email <-> purchase links, record an explicit link assignment too.
  if (
    row.primaryEntity === "email" &&
    row.secondaryEntity === "purchase" &&
    (parsed.purchaseId || row.secondaryEntityId)
  ) {
    const pid = parsed.purchaseId ?? row.secondaryEntityId!;
    const [mail] = await repositoryQueries(tx)
      .select({ checksum: email.checksum })
      .from(email)
      .where(eq(email.id, parseEntityId("email", row.primaryEntityId)))
      .limit(1);
    await recordMemberDecision(tx, actor, {
      channel: "assignment",
      subject: `email:${row.primaryEntityId}`,
      slot: `link:${pid}`,
      field: `link:${pid}`,
      kind: "set",
      value: {
        decision: "linked",
        evidenceChecksum: mail?.checksum ?? null,
        proposedBy: "member",
      },
    });
  }

  // For two bank transactions representing a transfer pair, create the LedgerTransfer directly.
  if (
    row.primaryEntity === "financialTransaction" &&
    row.secondaryEntity === "financialTransaction" &&
    row.secondaryEntityId
  ) {
    const linked = await linkConfirmedTransferPair(
      tx,
      {
        firstTransactionId: row.primaryEntityId,
        secondTransactionId: row.secondaryEntityId,
      },
      actor,
    );
    return `Linked ${row.primaryShortcode} and ${row.secondaryShortcode} as ${linked.transferShortcode}.`;
  }

  return `Confirmed ${row.primaryShortcode} and ${row.secondaryShortcode} are the same.`;
}

/**
 * Answers one open `NeedsYouQuestion` directly inside a serialized transaction,
 * recording `Decision` + `AuditLog` entries and closing the question (ADR 0036).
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
      case "dismiss":
        await dismissNeedsYouByDedupeKey(tx, row.dedupeKey);
        return {
          questionId: row.id,
          actionId: action.id,
          kind: action.kind,
          notice: "Dismissed.",
        };
      default: {
        const unreachable: never = action.kind;
        throw new Error(`Unhandled action kind: ${String(unreachable)}`);
      }
    }

    await markNeedsYouAnswered(tx, {
      id: row.id,
      actionId: action.id,
      userId: actor.userId,
    });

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
