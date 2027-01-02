import type { ActorContext } from "@cubby/schemas/context";
import { financialTransactionSettlementViolation } from "@cubby/schemas/financial-transaction";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  vendorShortcode,
  type SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import {
  isNeedsYouBulkAnswer,
  shortcodeEntitySchema,
} from "@cubby/schemas/needs-you";
import { sourceTransactionRecordDispositionReason } from "@cubby/schemas/source-transaction-record-fields";
import { minorToMoney } from "@cubby/schemas/values/money";
import { vendorEmailSender } from "@cubby/schemas/vendor-import-fields";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import {
  mergeTwinFinancialTransactions,
  reconcileBankTransaction,
  resolveStatementEffectiveAmountMinor,
} from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  assertTransactionKindChangeAllowed,
  transactionKindChangeViolation,
} from "~/domains/financial-transaction/server/repo/transaction-kind-guard";
import {
  linkConfirmedTransferPair,
  matchTransferPair,
} from "~/domains/ledger-transfer/server/repo/match-transfer-pair";
import {
  dismissNeedsYouForRecord,
  markNeedsYouAnswered,
  openNeedsYouInScope,
  type NeedsYouScope,
} from "~/domains/needs-you/server/repo/needs-you";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import {
  lockSenderAttributionAddress,
  setSenderAttribution,
  undoSenderAttribution,
  type UndoSenderAttributionResult,
} from "~/domains/purchase-import/server/repo/sender-attribution";
import {
  dismissOpenVendorSenderQuestionsForSender,
  lockOpenVendorSenderQuestionsForSender,
  reconcilePrimaryVendorSenderQuestion,
  validateVendorSenderQuestionForConfirmation,
  type VendorSenderEligibilityFailureReason,
} from "~/domains/purchase-import/server/repo/vendor-sender-question";
import { reconcileSiblingSettlementReviews } from "~/domains/purchase-money/server/repo/duplicate-fold";
import { recordExplicitLumpReplacement } from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  applyGroupedDuplicateSettlementReconcile,
  openGroupedDuplicateSettlementReview,
  reconcilePurchaseOrder,
  refreshAllocatedOrderReview,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { foldPurchasePair } from "~/domains/purchase/server/repo/purchase";
import { waitsUnderHold } from "~/domains/retailer-capture/server/repo/receipt-hold";
import { createTask } from "~/domains/task/server/repo/crud";
import { updateSourceObservationJudgments } from "~/domains/transaction-import/server/repo/source-occurrence";
import { wakeSenderRecheck } from "~/domains/vendor/server/repo/vendor";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import { resolveDatabaseRuntime } from "~/server/db/database-runtime";
import {
  getDb,
  isTransaction,
  parentTransactionDatabase,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryMoneyLockEntry,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  email,
  financialAccount,
  financialTransaction,
  purchase,
  sourceOrderObservation,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  needsYouCandidates,
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { AppError, createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { PHOTO_PURCHASE_DUPLICATE_CLUSTER } from "~/server/generic/data-quality/repo/sql";
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "~/server/generic/duplicates/storage";
import { recordTargetedRepairHints } from "~/server/workflows/targeted-repair";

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

const confirmVendorSenderPayloadSchema = z.object({
  sender: vendorEmailSender,
  vendorId: vendorShortcode,
  vendorEntityId: z.string().min(1).optional(),
});

const storedSenderAttributionUndoSchema = z.object({
  operationId: z.uuid(),
  sender: vendorEmailSender,
  auditEntryKeys: z.array(z.string().min(1)).min(1),
});

const pairPayloadSchema = z.object({
  primaryId: z.string().min(1).optional(),
  secondaryId: z.string().min(1).optional(),
  observationId: z.string().min(1).optional(),
  /** Multi-candidate `merge_same`: the candidate this action merges with. */
  secondaryEntity: z.string().min(1).optional(),
  secondaryShortcode: z.string().min(1).optional(),
  /** Bank candidate id on per-record bank cards. */
  transactionId: z.string().min(1).optional(),
  /** Multi-candidate `keep_distinct`: every candidate id kept apart. */
  candidateIds: z.array(z.string().min(1)).optional(),
  /** Grouped duplicate-settlement candidate key and digest. */
  candidateKey: z.string().min(1).optional(),
  reviewDigest: z.string().min(1).optional(),
});

/**
 * `classify_kind` payload: either a transaction kind for the record, or an
 * ignore disposition.
 */
export const classifyKindPayloadSchema = z
  .object({
    kind: financialTransactionKind.nullable().optional(),
    disposition: z.literal("ignored").nullable().optional(),
    dispositionReason: sourceTransactionRecordDispositionReason
      .nullable()
      .optional(),
    dispositionNote: z.string().min(1).max(500).nullable().optional(),
  })
  .refine(
    (payload) => Boolean(payload.kind) !== Boolean(payload.disposition),
    "A classification sets exactly one of kind or disposition.",
  );
type ClassifyKindPayload = z.infer<typeof classifyKindPayloadSchema>;

const DEFAULT_IGNORE_NOTE = "Ignored from Needs you.";

type AnswerNeedsYouResult = {
  questionId: string;
  actionId: string;
  kind: NeedsYouQuestionAction["kind"];
  notice?: string;
};

type AnswerTransactionResult = AnswerNeedsYouResult | { error: Error };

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
  }

  // Other records waiting on this account keep their own questions.
  if (row.primaryEntity === "sourceTransactionRecord") {
    await reconcileBankTransaction(tx, row.primaryEntityId, { actor });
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

type ComparedRecord = { entity: string; id: string; shortcode: string };

/**
 * Every record a `keep_distinct` answer separates from the primary: the
 * payload's `candidateIds` (multi-candidate cards), else the row's secondary.
 */
export function keepDistinctTargets(
  row: Pick<
    NeedsYouQuestionRow,
    "secondaryEntity" | "secondaryEntityId" | "secondaryShortcode" | "metadata"
  >,
  parsed: Pick<
    z.infer<typeof pairPayloadSchema>,
    "candidateIds" | "secondaryEntity"
  >,
): ComparedRecord[] {
  const candidates = needsYouCandidates(row.metadata);
  if (parsed.candidateIds?.length) {
    const fallbackEntity =
      parsed.secondaryEntity ?? row.secondaryEntity ?? "financialTransaction";
    return [...new Set(parsed.candidateIds)].map((id) => {
      const known = candidates.find((candidate) => candidate.id === id);
      return known
        ? { entity: known.entity, id, shortcode: known.shortcode }
        : { entity: fallbackEntity, id, shortcode: id };
    });
  }
  if (row.secondaryEntity && row.secondaryEntityId && row.secondaryShortcode)
    return [
      {
        entity: row.secondaryEntity,
        id: row.secondaryEntityId,
        shortcode: row.secondaryShortcode,
      },
    ];
  return candidates.map(({ entity, id, shortcode }) => ({
    entity,
    id,
    shortcode,
  }));
}

/**
 * The record a `merge_same` answer merges with: the payload's candidate on a
 * multi-candidate card, else the row's own secondary columns.
 */
export function mergeSameTarget(
  row: Pick<
    NeedsYouQuestionRow,
    "secondaryEntity" | "secondaryEntityId" | "secondaryShortcode" | "metadata"
  >,
  parsed: z.infer<typeof pairPayloadSchema>,
): ComparedRecord | null {
  const id = parsed.secondaryId ?? parsed.transactionId;
  if (id) {
    const known = needsYouCandidates(row.metadata).find(
      (candidate) => candidate.id === id,
    );
    const entity =
      parsed.secondaryEntity ?? known?.entity ?? row.secondaryEntity;
    const shortcode =
      parsed.secondaryShortcode ??
      known?.shortcode ??
      (row.secondaryEntityId === id ? row.secondaryShortcode : null);
    return entity && shortcode ? { entity, id, shortcode } : null;
  }
  if (row.secondaryEntity && row.secondaryEntityId && row.secondaryShortcode)
    return {
      entity: row.secondaryEntity,
      id: row.secondaryEntityId,
      shortcode: row.secondaryShortcode,
    };
  return null;
}

async function applyKeepDistinctAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  parsed: z.infer<typeof pairPayloadSchema>,
  targets: readonly ComparedRecord[],
): Promise<string> {
  const primarySubject = `${row.primaryEntity}:${row.primaryEntityId}`;
  for (const target of targets) {
    const secondarySubject = `${target.entity}:${target.id}`;
    const [subject, other] = [primarySubject, secondarySubject].sort();
    await recordMemberDecision(tx, actor, {
      channel: "identity",
      subject: subject!,
      slot: other!,
      field: other!,
      kind: "distinct",
      other: other!,
    });
    const parsedAuditEntity =
      row.primaryEntity === "purchase" ||
      row.primaryEntity === "financialTransaction"
        ? shortcodeEntitySchema.safeParse(row.primaryEntity)
        : row.clusterKey === LIKELY_DUPLICATES_CLUSTER_KEY
          ? shortcodeEntitySchema.safeParse(row.primaryEntity)
          : null;
    if (parsedAuditEntity?.success) {
      await logAuditEntry(tx, actor, {
        entityKind: parsedAuditEntity.data,
        entityId: row.primaryEntityId,
        action: "update",
        changes: {
          distinctFrom: { from: null, to: secondarySubject },
        },
      });
    }
  }

  // Follow-up reconciliation runs once, keyed by the compared entity kind.
  const secondaryEntity = targets[0]?.entity ?? row.secondaryEntity;
  if (
    row.primaryEntity === "sourceTransactionRecord" &&
    secondaryEntity === "financialTransaction"
  ) {
    await reconcileBankTransaction(tx, row.primaryEntityId, { actor });
  } else if (
    row.primaryEntity === "financialTransaction" &&
    secondaryEntity === "financialTransaction"
  ) {
    await matchTransferPair(tx, row.primaryEntityId, { actor });
  } else if (
    row.primaryEntity === "financialTransaction" &&
    secondaryEntity === "purchase"
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId: row.primaryEntityId },
      { actor },
    );
  } else if (
    row.primaryEntity === "sourceOrderObservation" &&
    secondaryEntity === "purchase"
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "order", observationId: row.primaryEntityId },
      { actor },
    );
  } else if (
    row.primaryEntity === "purchase" &&
    secondaryEntity === "purchase" &&
    typeof row.metadata?.duplicateSettlementReviewKey === "string"
  ) {
    // Re-evaluate remaining grouped candidates after per-group rejection so
    // unaffected competing groups stay reviewable while rejected ones drop out.
    await openGroupedDuplicateSettlementReview(tx, row.primaryEntityId);
  } else if (
    row.primaryEntity === "purchase" &&
    secondaryEntity === "purchase" &&
    row.clusterKey === LIKELY_DUPLICATES_CLUSTER_KEY
  ) {
    const affectedPurchaseIds = new Set<string>([
      row.primaryEntityId,
      ...targets
        .filter((target) => target.entity === "purchase")
        .map((target) => target.id),
    ]);
    for (const orderId of affectedPurchaseIds) {
      await refreshAllocatedOrderReview(tx, orderId);
    }
  } else if (
    row.primaryEntity === "purchase" &&
    secondaryEntity === "purchase" &&
    parsed.observationId
  ) {
    await reconcilePurchaseOrder(
      tx,
      { kind: "order", observationId: parsed.observationId },
      { actor },
    );
  }
  const kept = targets.map((target) => target.shortcode).join(", ");
  return `Kept ${row.primaryShortcode} and ${kept} separate.`;
}

/**
 * Whether a `merge_same` answer merges two Products itself. A research card's
 * "Review merge" (`researchMerge` payload) only records the answer, since its
 * merge is reviewed in the merge dialog.
 */
export function mergesProductsDirectly(
  row: Pick<
    NeedsYouQuestionRow,
    "clusterKey" | "primaryEntity" | "secondaryEntity" | "secondaryShortcode"
  >,
  payload: unknown,
): boolean {
  return (
    row.clusterKey === PHOTO_PURCHASE_DUPLICATE_CLUSTER &&
    row.primaryEntity === "product" &&
    row.secondaryEntity === "product" &&
    Boolean(row.secondaryShortcode) &&
    !(
      typeof payload === "object" &&
      payload !== null &&
      "researchMerge" in payload
    )
  );
}

async function supersedeConflictingLinks(
  tx: Database,
  actor: ActorContext,
  question: NeedsYouQuestionRow,
  selectedId: string,
) {
  const primarySubject = "financialTransaction:" + question.primaryEntityId;
  if (
    question.metadata?.settlementReviewKey &&
    question.metadata.conflicting === true
  ) {
    for (const prior of needsYouCandidates(question.metadata)) {
      if (prior.entity !== "purchase" || prior.id === selectedId) continue;
      const rejected = "purchase:" + prior.id;
      await recordMemberDecision(tx, actor, {
        channel: "identity",
        subject: primarySubject,
        slot: rejected,
        field: rejected,
        kind: "distinct",
        other: rejected,
      });
    }
  }
}
async function maybeApplyGroupedDuplicateSettlementAction(
  tx: Database,
  actor: ActorContext,
  question: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string | null> {
  if (
    question.primaryEntity !== "purchase" ||
    typeof question.metadata?.duplicateSettlementReviewKey !== "string"
  ) {
    return null;
  }
  const parsed = pairPayloadSchema.parse(action.payload);
  if (!parsed.candidateKey) return null;
  const reconciled = await applyGroupedDuplicateSettlementReconcile(tx, actor, {
    orderPurchaseId: question.primaryEntityId,
    candidateKey: parsed.candidateKey,
    expectedReviewDigest: question.metadata.duplicateSettlementReviewKey,
  });
  await reconcileSiblingSettlementReviews(
    tx,
    actor,
    reconciled.orderPurchaseId,
  );
  return `Reconciled ${reconciled.reconciledBankPurchaseIds.join(" + ")} into ${reconciled.orderShortcode}.`;
}

/** An answer books the order, so it waits like the order's receipt does. */
async function refuseHeldOrder(tx: Database, observationId: string) {
  const [capture] = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId));
  if (!capture?.ledgerPartyId || capture.sourceKind !== "vendor_export") return;
  const { candidate } = capture.extraction;
  const isHeld = await waitsUnderHold(tx, capture.ledgerPartyId, {
    vendorId: capture.vendorId,
    externalKey: capture.sourceExternalKey,
    orderId: candidate?.orderId ?? null,
    orderedAt: candidate?.orderedAt ?? null,
  });
  if (isHeld)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A copy of this receipt waits for review. Release it first, then answer.",
    );
}

async function applyPairAction(
  tx: Database,
  actor: ActorContext,
  question: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string | undefined> {
  const parsed = pairPayloadSchema.parse(action.payload);
  const q = repositoryQueries(tx);

  if (
    question.metadata?.orderChoiceKey &&
    parsed.observationId &&
    parsed.secondaryId
  ) {
    const order = {
      kind: "order",
      observationId: parsed.observationId,
    } as const;
    await refuseHeldOrder(tx, parsed.observationId);
    const current = await reconcilePurchaseOrder(tx, order, { actor });
    if (
      current.kind !== "ambiguous" ||
      !current.orderChoice ||
      current.orderChoice.key !== question.metadata.orderChoiceKey ||
      !current.candidatePurchaseIds.includes(parsed.secondaryId)
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The order evidence changed. Refresh this choice.",
      );
    // Record the comparison on this immutable observation alone. An explicit
    // receipt attachment has a different contract and forbids lump replacement.
    for (const id of current.candidatePurchaseIds) {
      const [subject, other] = [
        `orderObservation:${parsed.observationId}`,
        `purchase:${id}`,
      ].sort();
      await recordMemberDecision(tx, actor, {
        channel: "identity",
        subject: subject!,
        slot: other!,
        field: other!,
        kind: id === parsed.secondaryId ? "same" : "distinct",
        other: other!,
      });
    }
    const result = await reconcilePurchaseOrder(tx, order, {
      actor,
      recordLumpReplacement: recordExplicitLumpReplacement,
    });
    if (
      result.kind === "ambiguous" ||
      result.kind === "conflict" ||
      result.kind === "conservation_mismatch" ||
      result.purchaseId !== parsed.secondaryId
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The selected purchase could not accept this order.",
      );
    return `Linked the order to ${parsed.secondaryShortcode}.`;
  }

  // An Email's purchase link names its order event; only the mail decision does.
  if (question.primaryEntity === "email")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Link this email to a purchase from its mail review.",
    );

  if (action.kind === "keep_distinct") {
    const targets = keepDistinctTargets(question, parsed);
    if (targets.length === 0)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Duplicate/conflict question is missing its comparison record.",
      );
    return applyKeepDistinctAction(tx, actor, question, parsed, targets);
  }

  // `merge_same` targets exactly one candidate; view the card as that pair.
  const target = mergeSameTarget(question, parsed);
  if (!target)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Duplicate/conflict question is missing its comparison record.",
    );
  const row: NeedsYouQuestionRow = {
    ...question,
    secondaryEntity: target.entity,
    secondaryEntityId: target.id,
    secondaryShortcode: target.shortcode,
  };
  const primarySubject = `${row.primaryEntity}:${row.primaryEntityId}`;
  const secondarySubject = `${target.entity}:${target.id}`;
  const [subject, other] = [primarySubject, secondarySubject].sort();

  await supersedeConflictingLinks(tx, actor, question, target.id);
  await recordMemberDecision(tx, actor, {
    channel: "identity",
    subject: subject!,
    slot: other!,
    field: other!,
    kind: "same",
    other: other!,
  });

  if (mergesProductsDirectly(row, action.payload)) {
    await mergeProducts(
      tx,
      {
        keepId: parseShortcodeFor("product", row.primaryShortcode),
        mergeIds: [parseShortcodeFor("product", row.secondaryShortcode!)],
      },
      actor,
    );
    return `Merged duplicate product ${row.secondaryShortcode} into ${row.primaryShortcode}.`;
  }

  // For two bank transactions: same sign -> twin merge; opposite sign -> transfer pair link.
  if (
    row.primaryEntity === "financialTransaction" &&
    target.entity === "financialTransaction"
  ) {
    const firstId = parseEntityId("financialTransaction", row.primaryEntityId);
    const secondId = parseEntityId("financialTransaction", target.id);
    const txRows = await q
      .select({
        id: financialTransaction.id,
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
    const { keeper, loser } = await foldPurchasePair(
      tx,
      { primary, secondary, actor },
      parsed.observationId,
    );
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
    const result = await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId: row.primaryEntityId },
      { actor },
    );
    if (question.metadata?.settlementReviewKey) {
      if (
        result.kind !== "allocated_existing" ||
        result.purchaseId !== target.id
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The selected Purchase could not accept this settlement.",
        );
      await reconcileSiblingSettlementReviews(
        tx,
        actor,
        parseEntityId("purchase", target.id),
      );
    }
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

function requireStatementRecord(row: NeedsYouQuestionRow): string {
  if (row.primaryEntity !== "sourceTransactionRecord")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Only a statement record can be classified from Needs you.",
    );
  return row.primaryEntityId;
}

/** The decision applies to the event, whose current observation may differ. */
async function readStatementAnswerContext(
  tx: Database,
  observationId: SourceTransactionRecordId,
) {
  const [record] = await repositoryQueries(tx)
    .select({
      eventId: sourceTransactionRecord.eventId,
      amount: sourceTransactionRecord.amount,
      merchant: sourceTransactionRecord.merchant,
      rawDescription: sourceTransactionRecord.rawDescription,
    })
    .from(sourceTransactionRecord)
    .where(
      and(
        eq(sourceTransactionRecord.id, observationId),
        notDeleted(sourceTransactionRecord),
      ),
    )
    .limit(1);
  if (!record)
    throw createAppError(
      "REFERENCED_RECORD_MISSING",
      "The statement record is no longer live.",
    );
  const [occurrence] = await repositoryQueries(tx)
    .select({
      acceptedTransactionId: sourceTransactionRecord.acceptedTransactionId,
      currentObservationId: sourceTransactionRecord.currentObservationId,
    })
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.id, record.eventId))
    .limit(1);
  const effectiveAmount =
    (await resolveStatementEffectiveAmountMinor(
      tx,
      occurrence?.currentObservationId ?? observationId,
    )) ?? record.amount;
  return { record, occurrence, effectiveAmount };
}

/**
 * Applies a finance outcome to one statement record: an ignore disposition
 * through the source-judgment path, or a member `kind` Decision on the
 * record's event followed by bank reconciliation.
 */
async function applyFinanceOutcomeToRecord(
  tx: Database,
  actor: ActorContext,
  recordId: string,
  outcome: ClassifyKindPayload,
): Promise<string> {
  const observationId = parseEntityId("sourceTransactionRecord", recordId);
  if (outcome.disposition === "ignored") {
    const dispositionReason = outcome.dispositionReason ?? "not_a_purchase";
    await withTransaction(tx, (inner) =>
      updateSourceObservationJudgments(
        inner,
        [observationId],
        {
          disposition: "ignored",
          dispositionReason,
          dispositionNote: outcome.dispositionNote ?? DEFAULT_IGNORE_NOTE,
        },
        actor,
      ),
    );
    await dismissNeedsYouForRecord(tx, "sourceTransactionRecord", recordId);
    return "Ignored.";
  }
  if (!outcome.kind)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A classification sets exactly one of kind or disposition.",
    );
  const { record, occurrence, effectiveAmount } =
    await readStatementAnswerContext(tx, observationId);
  const signViolation = financialTransactionSettlementViolation({
    linked: false,
    kind: outcome.kind,
    amount: minorToMoney(effectiveAmount),
  });
  if (signViolation) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot classify this statement record as ${outcome.kind.replaceAll("_", " ")}: ${signViolation.message}.`,
    );
  }
  if (occurrence?.acceptedTransactionId) {
    await assertTransactionKindChangeAllowed(tx, [
      { id: occurrence.acceptedTransactionId, nextKind: outcome.kind },
    ]);
  }
  await recordMemberDecision(tx, actor, {
    channel: "assignment",
    subject: `bank:${record.eventId}`,
    slot: "kind",
    field: "kind",
    kind: "set",
    value: outcome.kind,
  });
  const reconcileOutcome = await reconcileBankTransaction(tx, recordId, {
    actor,
  });
  if (
    reconcileOutcome.kind === "created" ||
    reconcileOutcome.kind === "updated" ||
    reconcileOutcome.kind === "attached"
  ) {
    const [resultTx] = await repositoryQueries(tx)
      .select({
        id: financialTransaction.id,
        shortcode: financialTransaction.shortcode,
        kind: financialTransaction.kind,
      })
      .from(financialTransaction)
      .where(
        eq(
          financialTransaction.id,
          parseEntityId("financialTransaction", reconcileOutcome.transactionId),
        ),
      )
      .limit(1);
    if (resultTx && resultTx.kind !== outcome.kind) {
      const violation = await transactionKindChangeViolation(tx, [
        { id: resultTx.id, nextKind: outcome.kind },
      ]);
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot classify as ${outcome.kind.replaceAll("_", " ")}: matched ${resultTx.shortcode} (${resultTx.kind}). ${violation?.message ?? "Change that transaction's kind first, then answer again."}`,
      );
    }
  }
  return `Classified as ${outcome.kind.replaceAll("_", " ")}.`;
}

async function applyClassifyKindAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string> {
  const payload = classifyKindPayloadSchema.parse(action.payload);
  return applyFinanceOutcomeToRecord(
    tx,
    actor,
    requireStatementRecord(row),
    payload,
  );
}

/**
 * The statement records `upload_evidence` re-reconciles: the record itself,
 * or for a booked transaction the current observation of every live statement
 * occurrence accepted onto it. Empty for any other entity.
 */
export async function uploadEvidenceRecordIds(
  tx: Database,
  row: Pick<NeedsYouQuestionRow, "primaryEntity" | "primaryEntityId">,
): Promise<string[]> {
  if (row.primaryEntity === "sourceTransactionRecord")
    return [row.primaryEntityId];
  if (row.primaryEntity !== "financialTransaction") return [];
  const occurrences = await repositoryQueries(tx)
    .select({
      currentObservationId: sourceTransactionRecord.currentObservationId,
    })
    .from(sourceTransactionRecord)
    .where(
      and(
        eq(
          sourceTransactionRecord.acceptedTransactionId,
          parseEntityId("financialTransaction", row.primaryEntityId),
        ),
        eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
        isNull(sourceTransactionRecord.retiredAt),
        isNotNull(sourceTransactionRecord.currentObservationId),
      ),
    )
    .orderBy(asc(sourceTransactionRecord.currentObservationId));
  return [
    ...new Set(
      occurrences.flatMap(({ currentObservationId }) =>
        currentObservationId ? [currentObservationId] : [],
      ),
    ),
  ];
}

/**
 * `upload_evidence`: the member says the missing evidence is now in Cubby.
 * The held statement row, or every statement row booked onto the card's
 * transaction, is re-reconciled so the new evidence can settle it; an
 * unchanged row does not reopen this answered question.
 */
async function applyUploadEvidenceAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
): Promise<string> {
  if (
    row.primaryEntity === "purchase" &&
    typeof row.metadata?.duplicateSettlementReviewKey === "string"
  ) {
    const created = await createTask(
      tx,
      {
        name: `Retrieve final receipt for ${row.primaryShortcode}`,
        status: "not_started",
        trade: "other",
        due: null,
        parentTaskId: null,
        projectId: null,
        sortOrder: 0,
        subjectProductId: null,
      },
      actor,
    );
    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: row.primaryEntityId,
      action: "update",
      changes: {
        receiptFollowUpTask: { from: null, to: created.output.id },
      },
    });
    return `Created task ${created.output.id} to retrieve final receipt for ${row.primaryShortcode}.`;
  }
  const recordIds = await uploadEvidenceRecordIds(tx, row);
  if (!recordIds.length)
    return `Noted the evidence for ${row.primaryShortcode}.`;
  for (const recordId of recordIds)
    await reconcileBankTransaction(tx, recordId, { actor });
  return `Re-checked ${row.primaryShortcode} with the new evidence.`;
}

function vendorSenderConfirmationRefusalMessage(
  reason: VendorSenderEligibilityFailureReason,
): string {
  switch (reason) {
    case "invalid_sender_address":
      return "This sender address cannot be assigned to a single Vendor.";
    case "sender_excluded":
      return "This sender address is excluded and cannot be confirmed here.";
    case "sender_shared":
      return "This sender address serves multiple sellers and cannot be assigned to one Vendor.";
    case "sender_disputed":
      return "This sender address has conflicting ownership. Review sender coverage first.";
    case "sender_already_verified":
    case "sender_domain_proven":
      return "This sender address is already attributed to a Vendor.";
    case "vendor_invalid":
      return "The candidate Vendor on this question is no longer valid. The stale question has been closed.";
    case "email_checksum_mismatch":
    case "email_missing":
    case "email_not_missing_sender_hold":
    case "email_has_purchaser_hold":
    case "claim_has_proven_sender":
    case "candidate_mismatch_or_ambiguous":
    case "sender_mismatch":
      return "The email evidence or candidate Vendor changed since this question opened. The stale question has been closed.";
  }
}

function rootDatabaseForIndependentCommit(tx: Database): Database | null {
  let durable = tx;
  while (isTransaction(getDb(durable))) {
    const parent = parentTransactionDatabase(durable);
    if (!parent) return null;
    durable = parent;
  }
  return durable;
}

async function dismissStaleVendorSenderQuestion(
  tx: Database,
  questionId: string,
  insideOuterTransaction: boolean,
): Promise<void> {
  const dismiss = (client: RepositoryQueryClient) =>
    client
      .update(needsYouQuestion)
      .set({
        status: needsYouQuestionStatus.enum.dismissed,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(needsYouQuestion.id, questionId),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );

  if (!insideOuterTransaction) {
    await dismiss(repositoryQueries(tx));
    return;
  }

  // An outer session-receipt transaction (e.g. idempotent `machinery.decide`)
  // rolls back when `CONSTRAINT_VIOLATION` is thrown. Commit the stale
  // dismissal on an independent pooled connection from the rooted Database so
  // the stale question stays durably closed after rollback.
  const durable = rootDatabaseForIndependentCommit(tx);
  if (!durable) {
    await dismiss(repositoryQueries(tx));
    return;
  }
  await resolveDatabaseRuntime(durable).withConnection(async (client) => {
    await dismiss(client);
  });
}

const STALE_PRIMARY_RECONCILABLE_REASONS: ReadonlySet<VendorSenderEligibilityFailureReason> =
  new Set([
    "email_missing",
    "email_checksum_mismatch",
    "email_not_missing_sender_hold",
    "email_has_purchaser_hold",
    "claim_has_proven_sender",
    "sender_mismatch",
    // A newly added Vendor alias can make the primary Email's subject
    // ambiguous while a sibling Email from the same sender still uniquely
    // identifies the original Vendor; reconcile to the sibling instead of
    // dismissing. Pure Vendor-identity failures (deleted Vendor, mismatched
    // shortcode/entityId on the question itself) surface as `vendor_invalid`
    // and remain non-reconcilable.
    "candidate_mismatch_or_ambiguous",
  ]);

async function reReadOpenVendorSenderQuestion(
  tx: Database,
  questionId: string,
  options: { forUpdate?: boolean; senderAddress?: string } = {},
): Promise<NeedsYouQuestionRow | null> {
  if (options.forUpdate) {
    // Lock the COMPLETE open `vendor_sender` question set for this sender
    // `FOR UPDATE` in `ORDER BY id ASC` first, then pick `questionId` from
    // that locked set. Locking a single question id in isolation deadlocks
    // against `reconcilePrimaryVendorSenderQuestion` /
    // `dismissOpenVendorSenderQuestionsForSender` when two open questions
    // exist for the same sender (Vendor A and Vendor B) and each caller
    // acquires them in the opposite order. This validator never acquires
    // `sender-attribution`, `cubby:money`, or `Vendor FOR UPDATE`.
    const locked = await lockOpenVendorSenderQuestionsForSender(tx, {
      senderAddress: options.senderAddress ?? null,
      includeQuestionId: questionId,
    });
    return locked.find((row) => row.id === questionId) ?? null;
  }
  const rows = await repositoryQueries(tx)
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.id, questionId),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function validateConfirmVendorSenderBeforeAnswer(
  tx: Database,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
  insideOuterTransaction: boolean,
): Promise<
  | {
      ok: true;
      payload: z.infer<typeof confirmVendorSenderPayloadSchema>;
      row: NeedsYouQuestionRow;
    }
  | { ok: false; error: AppError }
> {
  if (row.kind !== "vendor_sender") {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Sender confirmation is only valid on a sender-verification question.",
    );
  }
  const dismissStale = () =>
    dismissStaleVendorSenderQuestion(tx, row.id, insideOuterTransaction);
  const parsed = confirmVendorSenderPayloadSchema.safeParse(action.payload);
  if (!parsed.success) {
    await dismissStale();
    return {
      ok: false,
      error: createAppError(
        "CONSTRAINT_VIOLATION",
        "This sender confirmation payload is no longer valid. The stale question has been closed.",
      ),
    };
  }
  // Established lock order: address advisory lock first, then Vendor rows
  // sorted by `Vendor.id` inside `setSenderAttribution`.
  await lockSenderAttributionAddress(tx, parsed.data.sender);

  // Serialize against the post-commit `syncVendorSenderNeedsYouForEmailPostCommit`
  // hook so a concurrent sibling re-point lands before confirmation validates —
  // without this, a primary Email that just settled can look stale here (and
  // we dismiss by id) before the hook re-points the question to an eligible
  // sibling, after which the dedupe constraint prevents re-opening it.
  //
  // The hook never acquires `sender-attribution` or `cubby:money`, so adding
  // this lock after `lockSenderAttributionAddress` creates no cycle. Skip the
  // acquisition inside `cubby:money` — the project invariant (see
  // `proposeVendorSenderQuestion`) is that `"vendor-sender-question"` is never
  // acquired inside the money lock. The sibling reconciliation below still
  // runs in that case, so a valid replacement is never dismissed.
  const insideMoneyLock = Boolean(repositoryMoneyLockEntry(tx));
  if (!insideMoneyLock) {
    await advisoryXactLock(
      repositoryQueries(tx),
      "vendor-sender-question",
      parsed.data.sender,
    );
  }
  // Lock the open question row `FOR UPDATE` to serialize against a concurrent
  // `syncVendorSenderNeedsYouForEmailPostCommit` (which also locks the row in
  // `reconcilePrimaryVendorSenderQuestion`). SKIP it when an outer
  // session-receipt transaction wraps this call, because `dismissStale()` must
  // then commit on an independent pooled connection to survive outer rollback —
  // the independent connection's UPDATE would deadlock on our own FOR UPDATE
  // lock, and Postgres cannot detect a cycle that runs through application
  // code awaiting a different connection. The advisory lock above already
  // serializes in the common (non-money-lock) path; the only unprotected
  // interleaving window left is machinery.decide + idempotency entering
  // through `cubby:money`, which still falls back to the reconcile step below.
  const forUpdate = !insideOuterTransaction;
  const refreshed = await reReadOpenVendorSenderQuestion(tx, row.id, {
    forUpdate,
    senderAddress: parsed.data.sender,
  });
  if (!refreshed) {
    return {
      ok: false,
      error: createAppError(
        "JOB_NOT_FOUND",
        "This question has already been answered or dismissed.",
      ),
    };
  }
  row = refreshed;

  let eligibility = await validateVendorSenderQuestionForConfirmation(tx, row, {
    sender: parsed.data.sender,
    vendorShortcode: parsed.data.vendorId,
    vendorEntityId: parsed.data.vendorEntityId,
  });

  // Primary-Email staleness is reconcilable: re-point to an eligible sibling
  // instead of dismissing a question that still has a valid replacement.
  //
  // Inside an outer session-receipt transaction (e.g. idempotent
  // `machinery.decide`), `tx` holds no row lock on `NeedsYouQuestion` yet
  // (`forUpdate === false`). Running reconciliation on a short independent
  // transaction from the rooted Database commits either the sibling re-point
  // or the stale dismissal durably without deadlocking against `tx` or losing
  // the dismissal if `tx` later rolls back on `CONSTRAINT_VIOLATION`.
  if (
    !eligibility.eligible &&
    STALE_PRIMARY_RECONCILABLE_REASONS.has(eligibility.reason) &&
    row.primaryEntity === "email" &&
    row.primaryEntityId
  ) {
    const metadataSender =
      typeof row.metadata?.senderAddress === "string"
        ? row.metadata.senderAddress
        : parsed.data.sender;
    const primaryEmailRef = {
      id: parseEntityId("email", row.primaryEntityId),
      sender: metadataSender,
    };
    const independentRoot = insideOuterTransaction
      ? rootDatabaseForIndependentCommit(tx)
      : null;
    if (independentRoot) {
      await withTransactionDatabase(independentRoot, async (reconcileTx) => {
        await advisoryXactLock(
          repositoryQueries(reconcileTx),
          "vendor-sender-question",
          parsed.data.sender,
        );
        await reconcilePrimaryVendorSenderQuestion(
          reconcileTx,
          primaryEmailRef,
        );
      });
    } else {
      await reconcilePrimaryVendorSenderQuestion(tx, primaryEmailRef);
    }
    const refreshed = await reReadOpenVendorSenderQuestion(tx, row.id, {
      forUpdate,
      senderAddress: parsed.data.sender,
    });
    if (!refreshed) {
      // Reconcile durably dismissed the question (no eligible siblings): either
      // committed on `independentRoot` (survives outer rollback) or inside `tx`
      // (commits cleanly when outside an outer session-receipt transaction).
      return {
        ok: false,
        error: createAppError(
          "CONSTRAINT_VIOLATION",
          vendorSenderConfirmationRefusalMessage(eligibility.reason),
        ),
      };
    }
    row = refreshed;
    eligibility = await validateVendorSenderQuestionForConfirmation(tx, row, {
      sender: parsed.data.sender,
      vendorShortcode: parsed.data.vendorId,
      vendorEntityId: parsed.data.vendorEntityId,
    });
  }

  if (!eligibility.eligible) {
    // For non-reconcilable reasons (e.g. `candidate_mismatch_or_ambiguous`,
    // sender-level blockers) or reconciled-but-still-ineligible rows, the
    // question is genuinely stale.
    await dismissStale();
    return {
      ok: false,
      error: createAppError(
        "CONSTRAINT_VIOLATION",
        vendorSenderConfirmationRefusalMessage(eligibility.reason),
      ),
    };
  }
  return { ok: true, payload: parsed.data, row };
}

async function applyConfirmVendorSenderAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  parsed: z.infer<typeof confirmVendorSenderPayloadSchema>,
): Promise<string> {
  let receipt;
  try {
    receipt = await setSenderAttribution(
      tx,
      {
        sender: parsed.sender,
        vendorId: parsed.vendorId,
        expectedVendorIds: [],
      },
      actor,
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Never mask raw PostgreSQL errors (e.g. `40P01` deadlock, `40001`
    // serialization failure, connection resets) as business `CONSTRAINT_VIOLATION`.
    const pgCode =
      (typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string" &&
        error.code) ||
      (error instanceof Error &&
        typeof error.cause === "object" &&
        error.cause !== null &&
        "code" in error.cause &&
        typeof error.cause.code === "string" &&
        error.cause.code);
    if (pgCode) throw error;
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      error instanceof Error
        ? error.message
        : "Sender attribution could not be updated.",
    );
  }

  await repositoryQueries(tx)
    .update(needsYouQuestion)
    .set({
      metadata: {
        ...row.metadata,
        senderAttributionUndo: {
          operationId: receipt.operationId,
          sender: receipt.sender,
          auditEntryKeys: receipt.entries.map((entry) => entry.auditEntryKey),
          affectedVendorIds: receipt.affectedVendorIds,
          fromVendorId: receipt.fromVendorId,
          toVendorId: receipt.toVendorId,
        },
      },
      updatedAt: new Date(),
    })
    .where(eq(needsYouQuestion.id, row.id));

  await dismissOpenVendorSenderQuestionsForSender(tx, parsed.sender, {
    excludeId: row.id,
  });

  // After commit, never synchronous nested admission.
  await wakeSenderRecheck(tx, {
    senders: [parsed.sender],
    vendorIds: receipt.affectedVendorIds,
  });

  const [targetVendor] = await repositoryQueries(tx)
    .select({ name: vendor.name })
    .from(vendor)
    .where(and(eq(vendor.shortcode, parsed.vendorId), notDeleted(vendor)))
    .limit(1);
  const vendorName =
    targetVendor?.name ??
    (typeof row.metadata?.vendorName === "string" && row.metadata.vendorName
      ? row.metadata.vendorName
      : "Vendor");
  return `Confirmed ${parsed.sender} for ${vendorName}.`;
}

/**
 * Undoes a confirmed `vendor_sender` Needs You answer through the dependency-checked
 * `undoSenderAttribution` path using the receipt persisted on the answered question.
 */
export async function undoVendorSenderQuestionAnswer(
  db: Database,
  actor: ActorContext,
  input: {
    questionId: string;
    memberPartyId: string | null;
  },
): Promise<UndoSenderAttributionResult> {
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [row] = await q
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.id, input.questionId),
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.answered),
          // A Vendor's senders are the household's, so any member may undo.
          input.memberPartyId
            ? undefined
            : isNull(needsYouQuestion.memberPartyId),
        ),
      )
      .limit(1);
    if (!row) {
      throw createAppError(
        "JOB_NOT_FOUND",
        "Answered sender confirmation question was not found.",
      );
    }

    const storedReceipt = storedSenderAttributionUndoSchema.safeParse(
      row.metadata?.senderAttributionUndo,
    );
    if (!storedReceipt.success) {
      throw createAppError(
        "RECORD_WORK_STALE",
        "This sender confirmation does not have a complete undo receipt.",
      );
    }

    const undone = await undoSenderAttribution(
      tx,
      {
        operationId: storedReceipt.data.operationId,
        sender: storedReceipt.data.sender,
        auditEntryKeys: storedReceipt.data.auditEntryKeys,
      },
      actor,
    );

    if (!undone.replayed) {
      const existingUndo =
        typeof row.metadata?.senderAttributionUndo === "object" &&
        row.metadata.senderAttributionUndo !== null
          ? (row.metadata.senderAttributionUndo as Record<string, unknown>)
          : storedReceipt.data;
      await q
        .update(needsYouQuestion)
        .set({
          metadata: {
            ...row.metadata,
            senderAttributionUndo: {
              ...existingUndo,
              undoneAt: new Date().toISOString(),
              undoneByUserId: actor.userId,
            },
          },
          updatedAt: new Date(),
        })
        .where(eq(needsYouQuestion.id, row.id));

      await recordTargetedRepairHints(tx, {
        senders: [undone.sender],
        vendorIds: undone.restoredVendorIds,
      });
    }

    return undone;
  });
}

async function answerConfirmVendorSenderAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
  insideOuterTransaction: boolean,
): Promise<AnswerTransactionResult> {
  const checked = await validateConfirmVendorSenderBeforeAnswer(
    tx,
    row,
    action,
    insideOuterTransaction,
  );
  if (!checked.ok) return { error: checked.error };
  // The validator may have re-pointed the question to a sibling Email; use
  // its refreshed row so downstream reads the current primary/metadata.
  let liveRow = checked.row;
  // Inside an outer session-receipt transaction, validation skipped row locks
  // so `dismissStale()` could commit on an independent connection without
  // self-deadlocking. Now that validation passed (and no independent-connection
  // dismiss will run), lock the full open sender question set in ascending
  // `id` order BEFORE `markNeedsYouAnswered` so idempotent confirmation and
  // concurrent `reconcilePrimaryVendorSenderQuestion` acquire multi-question
  // locks in the exact same order.
  if (insideOuterTransaction) {
    const lockedSet = await lockOpenVendorSenderQuestionsForSender(tx, {
      senderAddress: checked.payload.sender,
      includeQuestionId: liveRow.id,
    });
    const lockedRow = lockedSet.find(
      (candidate) => candidate.id === liveRow.id,
    );
    if (!lockedRow) {
      throw createAppError(
        "JOB_NOT_FOUND",
        "This question has already been answered or dismissed.",
      );
    }
    if (
      lockedRow.primaryEntityId !== liveRow.primaryEntityId ||
      lockedRow.metadata?.emailChecksum !== liveRow.metadata?.emailChecksum
    ) {
      const revalidated = await validateVendorSenderQuestionForConfirmation(
        tx,
        lockedRow,
        {
          sender: checked.payload.sender,
          vendorShortcode: checked.payload.vendorId,
          vendorEntityId: checked.payload.vendorEntityId,
        },
      );
      if (!revalidated.eligible) {
        // Throwing rolls back the outer transaction (keeping the refreshed row
        // open), so never claim the stale question was closed.
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The email evidence or candidate Vendor changed while confirming. Refresh and review the updated question.",
        );
      }
    }
    liveRow = lockedRow;
  }

  const answered = await markNeedsYouAnswered(tx, {
    id: liveRow.id,
    actionId: action.id,
    userId: actor.userId,
  });
  if (!answered) {
    throw createAppError(
      "JOB_NOT_FOUND",
      "This question has already been answered or dismissed.",
    );
  }
  const notice = await applyConfirmVendorSenderAction(
    tx,
    actor,
    answered,
    checked.payload,
  );
  return {
    questionId: answered.id,
    actionId: action.id,
    kind: action.kind,
    notice,
  };
}

async function applyDismissAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<AnswerNeedsYouResult> {
  // Any member may dismiss another's question, so the row says who did.
  const closed = await markNeedsYouAnswered(tx, {
    id: row.id,
    actionId: action.id,
    userId: actor.userId,
    status: "dismissed",
  });
  if (!closed) {
    throw createAppError(
      "JOB_NOT_FOUND",
      "This question has already been answered or dismissed.",
    );
  }
  return {
    questionId: row.id,
    actionId: action.id,
    kind: action.kind,
    notice:
      row.kind === "vendor_sender"
        ? "Dismissed without attaching the sender."
        : "Dismissed.",
  };
}

/**
 * Answers one open `NeedsYouQuestion` the member can see, whichever household
 * member it was opened for (a repair question only its own), directly inside a
 * serialized transaction: records `Decision` + `AuditLog` entries, invokes
 * follow-up reconciliation for its own record, and closes it (ADR 0036). A
 * standing account map saves the alias but answers no other question.
 */
export async function answerNeedsYouQuestion(
  db: Database,
  actor: ActorContext,
  input: {
    questionId: string;
    actionId: string;
  },
  /**
   * Who is answering. The caller has checked `isDirectMember`; without a
   * member, only shared questions qualify.
   */
  member?: {
    memberPartyId: string | null;
    /** Allow answering a stored `possible` row from the Likely duplicates list. */
    includePossibleDuplicates?: boolean;
    /** Applies answers to a repair question, which is refused without it. */
    answer?: (
      tx: Database,
      row: NeedsYouQuestionRow,
    ) => Promise<{ notice: string } | { error: Error }>;
  },
): Promise<AnswerNeedsYouResult> {
  const insideOuterTransaction = isTransaction(getDb(db));
  const result = await withMoneyLock<AnswerTransactionResult>(
    db,
    async (tx) => {
      const q = repositoryQueries(tx);
      const [row] = await q
        .select()
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.id, input.questionId),
            openNeedsYouInScope({
              memberPartyId: member?.memberPartyId,
              directMember: true,
              includePossibleDuplicates: member?.includePossibleDuplicates,
            }),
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

      if (action.kind === "repair_choice") {
        if (!member?.answer)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Answer this question on its own.",
          );
        return {
          questionId: row.id,
          actionId: action.id,
          kind: action.kind,
          ...(await member.answer(tx, row)),
        };
      }

      if (action.kind === "dismiss") {
        return applyDismissAction(tx, actor, row, action);
      }

      if (action.kind === "confirm_vendor_sender") {
        return answerConfirmVendorSenderAction(
          tx,
          actor,
          row,
          action,
          insideOuterTransaction,
        );
      }

      if (
        (action.kind === "merge_same" ||
          action.kind === "keep_distinct" ||
          action.kind === "upload_evidence") &&
        row.primaryEntity === "purchase" &&
        typeof row.metadata?.duplicateSettlementReviewKey === "string"
      ) {
        const expectedDigest = row.metadata.duplicateSettlementReviewKey;
        const current = await openGroupedDuplicateSettlementReview(
          tx,
          row.primaryEntityId,
          { probe: true },
        );
        const storedCandidateKeys = Array.isArray(row.metadata.candidateGroups)
          ? row.metadata.candidateGroups
              .flatMap((entry) =>
                typeof entry === "object" &&
                entry !== null &&
                "candidateKey" in entry &&
                typeof entry.candidateKey === "string"
                  ? [entry.candidateKey]
                  : [],
              )
              .toSorted((a, b) => a.localeCompare(b))
          : null;
        const currentCandidateKeys =
          current.kind === "review_opened"
            ? [...current.offeredCandidateKeys].toSorted((a, b) =>
                a.localeCompare(b),
              )
            : null;
        const offeredChanged =
          storedCandidateKeys !== null &&
          currentCandidateKeys !== null &&
          (storedCandidateKeys.length !== currentCandidateKeys.length ||
            storedCandidateKeys.some(
              (key, index) => key !== currentCandidateKeys[index],
            ));
        const selectedCandidateKey =
          action.kind === "merge_same" &&
          typeof action.payload === "object" &&
          action.payload !== null &&
          "candidateKey" in action.payload &&
          typeof action.payload.candidateKey === "string"
            ? action.payload.candidateKey
            : null;
        const selectedUnavailable =
          selectedCandidateKey !== null &&
          current.kind === "review_opened" &&
          !current.offeredCandidateKeys.includes(selectedCandidateKey);
        if (
          current.kind !== "review_opened" ||
          current.reviewDigest !== expectedDigest ||
          offeredChanged ||
          selectedUnavailable
        ) {
          const error = createAppError(
            "CONSTRAINT_VIOLATION",
            "The duplicate-settlement candidates changed. Refresh before answering.",
          );
          await openGroupedDuplicateSettlementReview(tx, row.primaryEntityId);
          return { error };
        }
      }

      if (
        (action.kind === "merge_same" || action.kind === "keep_distinct") &&
        row.primaryEntity === "financialTransaction" &&
        row.metadata?.settlementReviewKey
      ) {
        const current = await reconcilePurchaseOrder(
          tx,
          { kind: "transaction", transactionId: row.primaryEntityId },
          { actor, settlementReview: { allocateCandidateIds: [] } },
        );
        if (
          current.kind !== "ambiguous" ||
          current.settlementReviewKey !== row.metadata.settlementReviewKey
        ) {
          const error = createAppError(
            "CONSTRAINT_VIOLATION",
            "The settlement choices changed. Refresh the transaction before linking it.",
          );
          // Commit refreshed actions while refusing the submitted answer.
          if (current.kind === "ambiguous" && current.settlementReviewKey)
            return { error };
          throw error;
        }
      }

      // Mark answered inside the transaction before follow-up reconcilers can
      // call dismissNeedsYouForRecord so answeredByUserId/answeredAt are preserved.
      const answered = await markNeedsYouAnswered(tx, {
        id: row.id,
        actionId: action.id,
        userId: actor.userId,
      });
      if (!answered)
        throw createAppError(
          "JOB_NOT_FOUND",
          "This question has already been answered or dismissed.",
        );

      let notice: string | undefined;
      switch (action.kind) {
        case "map_account":
          notice = await applyMapAccountAction(tx, actor, row, action);
          break;
        case "set_purchaser":
          notice = await applySetPurchaserAction(tx, actor, row, action);
          break;
        case "merge_same":
          notice =
            (await maybeApplyGroupedDuplicateSettlementAction(
              tx,
              actor,
              row,
              action,
            )) ?? (await applyPairAction(tx, actor, row, action));
          break;
        case "keep_distinct":
          notice = await applyPairAction(tx, actor, row, action);
          break;
        case "classify_kind":
          notice = await applyClassifyKindAction(tx, actor, row, action);
          break;
        case "acknowledge_alert":
          // The answered row records who acknowledged the alert and when.
          notice = "Acknowledged.";
          break;
        case "upload_evidence":
          notice = await applyUploadEvidenceAction(tx, actor, row);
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
    },
  );
  if ("error" in result) throw result.error;
  return result;
}

/**
 * The action a bulk answer applies to one row: only the exact `actionId` the
 * row itself offers. A merge stays per card.
 */
export function resolveClusterAction(
  actionId: string,
  row: Pick<NeedsYouQuestionRow, "kind" | "actions">,
): NeedsYouQuestionAction | null {
  const action = row.actions.find((candidate) => candidate.id === actionId);
  if (!action) return null;
  return isNeedsYouBulkAnswer(row.kind, action.kind) ? action : null;
}

/**
 * Answers the selected `questionIds` of one cluster with one action inside a
 * single serialized transaction. Each must still be open, in the cluster and
 * in scope, and offer that exact action; the rest count as skipped and stay
 * as they are. No question outside the selection is chosen, and the call
 * refuses when none of the selection qualifies. `remaining` counts the
 * cluster's open questions in the same scope. The caller has checked
 * `isDirectMember`, so every member's ordinary questions are in scope.
 */
export async function answerNeedsYouCluster(
  db: Database,
  actor: ActorContext,
  scope: Omit<NeedsYouScope, "directMember"> & { memberPartyId: string },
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
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const openInCluster = and(
      openNeedsYouInScope({ ...scope, directMember: true }),
      eq(needsYouQuestion.clusterKey, input.clusterKey),
    );
    const requested = [...new Set(input.questionIds)];
    const selected = await q
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(and(openInCluster, inArray(needsYouQuestion.id, requested)))
      .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id));

    let refusal: AppError | null = null;
    let applied = 0;
    for (const { id } of selected) {
      // Re-read: an earlier answer may have settled or changed this one.
      const [row] = await q
        .select()
        .from(needsYouQuestion)
        .where(and(openInCluster, eq(needsYouQuestion.id, id)))
        .limit(1);
      const action = row ? resolveClusterAction(input.actionId, row) : null;
      if (!row || !action) continue;
      try {
        await repositoryTransactionDatabase(tx, async (savepoint) => {
          await answerNeedsYouQuestion(
            savepoint,
            actor,
            { questionId: row.id, actionId: action.id },
            { memberPartyId: scope.memberPartyId },
          );
        });
        applied += 1;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (error.reason === "JOB_NOT_FOUND") continue;
        if (error.reason !== "CONSTRAINT_VIOLATION") throw error;
        // One refused card stays open without undoing its siblings.
        refusal ??= error;
      }
    }
    if (applied === 0)
      throw (
        refusal ??
        createAppError(
          "CONSTRAINT_VIOLATION",
          "None of the selected questions can take this answer now. Refresh before answering.",
        )
      );

    return {
      applied,
      skipped: requested.length - applied,
      remaining: await repositoryQueries(tx).$count(
        needsYouQuestion,
        openInCluster,
      ),
    };
  });
}
