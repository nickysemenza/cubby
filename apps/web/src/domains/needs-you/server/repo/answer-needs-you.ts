import type { ActorContext } from "@cubby/schemas/context";
import { financialTransactionSettlementViolation } from "@cubby/schemas/financial-transaction";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sourceTransactionRecordDispositionReason } from "@cubby/schemas/source-transaction-record-fields";
import {
  financeRuleOutcomeSchema,
  standingRuleDraftSchema,
  standingRuleShortcodeSchema,
  type FinanceRuleOutcome,
  type StandingRuleDraft,
} from "@cubby/schemas/standing-rule";
import { minorToMoney } from "@cubby/schemas/values/money";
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
  dismissNeedsYouByDedupeKey,
  dismissNeedsYouForRecord,
  isOpenNeedsYouQuestion,
  markNeedsYouAnswered,
  needsYouQuestionNow,
} from "~/domains/needs-you/server/repo/needs-you";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { reconcileSiblingSettlementReviews } from "~/domains/purchase-money/server/repo/duplicate-fold";
import {
  applyGroupedDuplicateSettlementReconcile,
  openGroupedDuplicateSettlementReview,
  reconcilePurchaseOrder,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { foldPurchasePair } from "~/domains/purchase/server/repo/purchase";
import { waitsUnderHold } from "~/domains/retailer-capture/server/repo/receipt-hold";
import { normalizeRuleText } from "~/domains/standing-rules/server/policy/match-standing-rule";
import {
  approveStandingRule,
  recordStandingRuleHit,
  saveMemberStandingRule,
} from "~/domains/standing-rules/server/repo/standing-rules";
import { createTask } from "~/domains/task/server/repo/crud";
import { updateSourceObservationJudgments } from "~/domains/transaction-import/server/repo/source-occurrence";
import type { Database } from "~/server/db/database";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  email,
  financialAccount,
  financialTransaction,
  purchase,
  sourceOrderObservation,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  needsYouCandidates,
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionKind,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { AppError, createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { PHOTO_PURCHASE_DUPLICATE_CLUSTER } from "~/server/generic/data-quality/repo/sql";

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
 * ignore disposition. Shares the finance StandingRule outcome vocabulary.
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
export type ClassifyKindPayload = z.infer<typeof classifyKindPayloadSchema>;

const approveRulePayloadSchema = z.object({
  ruleId: standingRuleShortcodeSchema,
});

/** Question kinds whose open rows may be answered in bulk. */
const BULK_KINDS: ReadonlySet<NeedsYouQuestionKind> = new Set([
  "triage_decision",
  "unmapped_account",
  "ambiguous_purchaser",
  "duplicate_or_conflict",
  "world_anomaly",
]);

/** On duplicate cards only these uniform answers may be bulk-applied. */
const BULK_DUPLICATE_ACTIONS: ReadonlySet<NeedsYouQuestionAction["kind"]> =
  new Set(["keep_distinct", "dismiss"]);

/** Payload-free answers a bulk answer maps to each row's single same-kind action. */
const UNIFORM_ACTIONS: ReadonlySet<NeedsYouQuestionAction["kind"]> = new Set([
  ...BULK_DUPLICATE_ACTIONS,
  "acknowledge_alert",
]);

const CLUSTER_PAGE = 100;

const DEFAULT_IGNORE_NOTE = "Ignored from Needs you.";

export type AnswerNeedsYouResult = {
  questionId: string;
  actionId: string;
  kind: NeedsYouQuestionAction["kind"] | "repair_choice";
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
    if (entity && shortcode) return { entity, id, shortcode };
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
    if (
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
    const result = await reconcilePurchaseOrder(tx, order, { actor });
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
  // `merge_same`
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
  const [record] = await repositoryQueries(tx)
    .select({
      eventId: sourceTransactionRecord.eventId,
      amount: sourceTransactionRecord.amount,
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
  // The decision applies to the event, so an older card's answer is checked
  // against the event's current observation.
  const effectiveAmount =
    (await resolveStatementEffectiveAmountMinor(
      tx,
      occurrence?.currentObservationId ?? observationId,
    )) ?? record.amount;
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

function outcomeAsClassification(
  outcome: FinanceRuleOutcome,
): ClassifyKindPayload | null {
  if (outcome.disposition === "ignored")
    return {
      disposition: "ignored",
      dispositionReason: outcome.dispositionReason ?? "not_a_purchase",
    };
  return outcome.kind ? { kind: outcome.kind } : null;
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

async function applyApproveRuleAction(
  tx: Database,
  actor: ActorContext,
  row: NeedsYouQuestionRow,
  action: NeedsYouQuestionAction,
): Promise<string> {
  const { ruleId } = approveRulePayloadSchema.parse(action.payload);
  const rule = await approveStandingRule(tx, { id: ruleId }, actor);
  const classification =
    rule.outcome.domain === "finance"
      ? outcomeAsClassification(rule.outcome)
      : null;
  if (classification && row.primaryEntity === "sourceTransactionRecord") {
    await applyFinanceOutcomeToRecord(
      tx,
      actor,
      row.primaryEntityId,
      classification,
    );
    await recordStandingRuleHit(tx, rule.id);
  } else if (row.primaryEntity === "sourceTransactionRecord") {
    await reconcileBankTransaction(tx, row.primaryEntityId, { actor });
  }
  return `Approved ${rule.shortcode}.`;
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
  /** The member, and how their answers to a repair question are applied. */
  repair?: {
    memberPartyId: string;
    answer: (
      tx: Database,
      row: NeedsYouQuestionRow,
    ) => Promise<{ notice: string } | { error: Error }>;
  },
): Promise<AnswerNeedsYouResult> {
  const result = await withMoneyLock<AnswerTransactionResult>(
    db,
    async (tx) => {
      const q = repositoryQueries(tx);
      const [row] = await q
        .select(needsYouQuestionNow())
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.id, input.questionId),
            isOpenNeedsYouQuestion(repair?.memberPartyId),
          ),
        )
        .limit(1);

      if (!row) {
        throw createAppError(
          "JOB_NOT_FOUND",
          "This question has already been answered or dismissed.",
        );
      }

      if (repair && row.metadata?.repairAsks)
        return {
          questionId: row.id,
          actionId: input.actionId,
          kind: "repair_choice",
          ...(await repair.answer(tx, row)),
        };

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
        if (
          current.kind !== "review_opened" ||
          current.reviewDigest !== expectedDigest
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
        case "approve_rule":
          notice = await applyApproveRuleAction(tx, actor, row, action);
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
 * The action a bulk answer applies to one row: the exact `actionId` when the
 * row offers it, else the row's single action of the same uniform kind
 * (`keep_distinct`, `dismiss`, `acknowledge_alert`), or a `classify_kind`
 * with the same payload.
 */
export function resolveClusterAction(
  template: NeedsYouQuestionAction,
  row: Pick<NeedsYouQuestionRow, "kind" | "actions">,
): NeedsYouQuestionAction | null {
  if (!BULK_KINDS.has(row.kind)) return null;
  if (
    row.kind === "duplicate_or_conflict" &&
    !BULK_DUPLICATE_ACTIONS.has(template.kind)
  )
    return null;
  const exact = row.actions.find((action) => action.id === template.id);
  if (exact) return exact.kind === template.kind ? exact : null;
  const sameKind = row.actions.filter(
    (action) => action.kind === template.kind,
  );
  if (UNIFORM_ACTIONS.has(template.kind))
    return sameKind.length === 1 ? sameKind[0]! : null;
  if (template.kind === "classify_kind") {
    const wanted = classifyKindPayloadSchema.safeParse(template.payload);
    if (!wanted.success) return null;
    return (
      sameKind.find((action) => {
        const offered = classifyKindPayloadSchema.safeParse(action.payload);
        return (
          offered.success &&
          (offered.data.kind ?? null) === (wanted.data.kind ?? null) &&
          (offered.data.disposition ?? null) ===
            (wanted.data.disposition ?? null) &&
          (offered.data.dispositionReason ?? null) ===
            (wanted.data.dispositionReason ?? null)
        );
      }) ?? null
    );
  }
  return null;
}

/**
 * The finance rule a cluster's "Save as rule" creates: the AI's proposed
 * match when the card carries one, else an exact merchant (or descriptor)
 * match scoped to the record's account and direction.
 */
export function financeRuleDraftForRecord(input: {
  label?: string | null;
  classification: ClassifyKindPayload;
  proposedRule?: StandingRuleDraft | null;
  record: {
    accountId: string | null;
    source: string | null;
    amountMinor: bigint;
    merchant: string | null;
    rawDescription: string;
  };
}): StandingRuleDraft {
  const outcome = financeRuleOutcomeSchema.parse({
    domain: "finance",
    ...(input.classification.disposition === "ignored"
      ? {
          disposition: "ignored",
          dispositionReason:
            input.classification.dispositionReason ?? "not_a_purchase",
        }
      : { kind: input.classification.kind }),
  });
  const proposedMatch =
    input.proposedRule?.match.domain === "finance"
      ? input.proposedRule.match
      : null;
  const merchant = input.record.merchant?.trim() || null;
  const pattern = (merchant ?? input.record.rawDescription.trim()).slice(
    0,
    200,
  );
  const match = proposedMatch ?? {
    domain: "finance",
    accountId: input.record.accountId,
    direction: input.record.amountMinor > 0n ? "outflow" : "inflow",
    field: merchant ? "merchant" : "descriptor",
    patternKind: normalizeRuleText(pattern) ? "exact" : "contains",
    pattern: pattern || "unknown",
  };
  const what =
    outcome.disposition === "ignored"
      ? "ignore"
      : (outcome.kind ?? "classify").replaceAll("_", " ");
  return standingRuleDraftSchema.parse({
    label:
      input.label?.trim() ||
      input.proposedRule?.label ||
      `${pattern || "Statement rows"} → ${what}`.slice(0, 200),
    match,
    outcome,
  });
}

async function draftClusterRule(
  tx: Database,
  template: NeedsYouQuestionAction,
  sample: NeedsYouQuestionRow,
  label: string | undefined,
): Promise<StandingRuleDraft> {
  if (template.kind !== "classify_kind")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Only a classification answer can be saved as a standing rule.",
    );
  const classification = classifyKindPayloadSchema.parse(template.payload);
  const recordId = requireStatementRecord(sample);
  const q = repositoryQueries(tx);
  const [record] = await q
    .select({
      eventId: sourceTransactionRecord.eventId,
      source: sourceTransactionRecord.source,
      amountMinor: sourceTransactionRecord.amount,
      merchant: sourceTransactionRecord.merchant,
      rawDescription: sourceTransactionRecord.rawDescription,
    })
    .from(sourceTransactionRecord)
    .where(
      eq(
        sourceTransactionRecord.id,
        parseEntityId("sourceTransactionRecord", recordId),
      ),
    )
    .limit(1);
  if (!record)
    throw createAppError(
      "REFERENCED_RECORD_MISSING",
      "The statement record is no longer live.",
    );
  const [event] = await q
    .select({ accountId: sourceTransactionRecord.accountId })
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.id, record.eventId))
    .limit(1);
  let accountShortcode: string | null = null;
  if (event?.accountId) {
    const [account] = await q
      .select({ shortcode: financialAccount.shortcode })
      .from(financialAccount)
      .where(
        and(
          eq(financialAccount.id, event.accountId),
          notDeleted(financialAccount),
        ),
      )
      .limit(1);
    accountShortcode = account?.shortcode ?? null;
  }
  const suggestion = z
    .object({ proposedRule: standingRuleDraftSchema.nullable().optional() })
    .safeParse(sample.metadata?.aiSuggestion);
  return financeRuleDraftForRecord({
    label,
    classification,
    proposedRule: suggestion.success ? suggestion.data.proposedRule : null,
    record: {
      accountId: accountShortcode,
      source: record.source,
      amountMinor: record.amountMinor,
      merchant: record.merchant,
      rawDescription: record.rawDescription,
    },
  });
}

/**
 * Answers open `NeedsYouQuestion` rows in one cluster with one action inside
 * a single serialized transaction: the explicitly selected `questionIds`, or
 * the oldest 100 open rows. Duplicate cards accept only a uniform
 * `keep_distinct` or `dismiss`; merges stay per card. With
 * `saveAsStandingRule`, a `classify_kind` answer also saves the matching
 * active StandingRule in the same transaction.
 */
export async function answerNeedsYouCluster(
  db: Database,
  actor: ActorContext,
  input: {
    clusterKey: string;
    actionId: string;
    questionIds?: readonly string[];
    saveAsStandingRule?: boolean;
    ruleLabel?: string;
  },
): Promise<{
  applied: number;
  skipped: number;
  remaining: number;
  ruleShortcode: string | null;
}> {
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const openInCluster = and(
      eq(needsYouQuestion.clusterKey, input.clusterKey),
      eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
    );
    const requested = input.questionIds?.length
      ? [...new Set(input.questionIds)]
      : null;
    const rows = requested
      ? await q
          .select()
          .from(needsYouQuestion)
          .where(inArray(needsYouQuestion.id, requested))
      : await q
          .select()
          .from(needsYouQuestion)
          .where(openInCluster)
          .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id))
          .limit(CLUSTER_PAGE);

    const sample =
      rows.find(
        (row) =>
          row.clusterKey === input.clusterKey &&
          row.status === needsYouQuestionStatus.enum.open &&
          row.actions.some((action) => action.id === input.actionId),
      ) ??
      (
        await q
          .select()
          .from(needsYouQuestion)
          .where(openInCluster)
          .orderBy(asc(needsYouQuestion.createdAt))
          .limit(CLUSTER_PAGE)
      ).find((row) =>
        row.actions.some((action) => action.id === input.actionId),
      );
    const template = sample?.actions.find(
      (action) => action.id === input.actionId,
    );
    if (!sample || !template)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Selected action is not offered in this cluster.",
      );

    let firstApplied: NeedsYouQuestionRow | null = null;
    let refusal: AppError | null = null;
    let applied = 0;
    let skipped = (requested?.length ?? rows.length) - rows.length;
    for (const candidate of rows) {
      // Re-read: an earlier answer (a standing account map) may close siblings.
      const [row] = await q
        .select()
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.id, candidate.id))
        .limit(1);
      const action =
        row &&
        row.status === needsYouQuestionStatus.enum.open &&
        row.clusterKey === input.clusterKey
          ? resolveClusterAction(template, row)
          : null;
      if (!row || !action) {
        skipped += 1;
        continue;
      }
      try {
        await repositoryTransactionDatabase(tx, (savepoint) =>
          answerNeedsYouQuestion(savepoint, actor, {
            questionId: row.id,
            actionId: action.id,
          }),
        );
        applied += 1;
        firstApplied ??= row;
      } catch (error) {
        if (
          !(error instanceof AppError) ||
          error.reason !== "CONSTRAINT_VIOLATION"
        )
          throw error;
        // One refused card stays open without undoing its siblings.
        refusal ??= error;
        skipped += 1;
      }
    }
    if (applied === 0 && refusal) throw refusal;

    let ruleShortcode: string | null = null;
    if (input.saveAsStandingRule) {
      if (template.kind === "approve_rule") {
        ruleShortcode = approveRulePayloadSchema.parse(template.payload).ruleId;
      } else {
        // Drafted from a card the answer applied to, never a refused one.
        const rule = await saveMemberStandingRule(
          tx,
          await draftClusterRule(
            tx,
            template,
            firstApplied ?? sample,
            input.ruleLabel,
          ),
          actor,
        );
        await recordStandingRuleHit(tx, rule.id, applied);
        ruleShortcode = rule.shortcode;
      }
    }

    const remainingRows = await q
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(openInCluster);

    return {
      applied,
      skipped,
      remaining: remainingRows.length,
      ruleShortcode,
    };
  });
}
