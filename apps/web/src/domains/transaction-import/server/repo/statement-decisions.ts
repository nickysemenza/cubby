import type { ActorContext } from "@cubby/schemas/context";
import { financialTransactionSettlementViolation } from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type FinancialTransactionId,
} from "@cubby/schemas/identifiers";
import {
  statementDecisionInput,
  type StatementDecisionInput,
  type StatementDecisionOut,
} from "@cubby/schemas/statement-decision";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

import {
  isAuthorizationHold,
  promoteBankStatus,
} from "~/domains/financial-transaction/server/policy/bank-status";
import { updateBankTransactions } from "~/domains/financial-transaction/server/repo/bank-mutations";
import { assertLedgerTransferUpdateAllowed } from "~/domains/financial-transaction/server/repo/financial-transaction";
import {
  mergeTwinFinancialTransactions,
  reconcileBankTransaction,
  snapAllocatedForeignPurchasesAfterCommit,
  type ReconcileBankTransactionResult,
} from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  assertTransactionKindChangeAllowed,
  syncBankEventKindDecision,
  transactionKindChangeViolation,
  type TransactionKindChangeCheck,
} from "~/domains/financial-transaction/server/repo/transaction-kind-guard";
import { isTransferPairKind } from "~/domains/ledger-transfer/server/policy/transfer-kind";
import { matchTransferPair } from "~/domains/ledger-transfer/server/repo/match-transfer-pair";
import { dismissNeedsYouForRecord } from "~/domains/needs-you/server/repo/needs-you";
import {
  reconcilePurchaseOrder,
  type ReconcilePurchaseOrderResult,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { resolveRawDescription } from "~/domains/transaction-import/server/policy/source-intake-plan";
import { sourceOccurrenceReview } from "~/domains/transaction-import/server/policy/source-occurrence-review";
import type { Database } from "~/server/db";
import { withTransactionOn } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  sourceTransactionRecord,
  transactionImport,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { resolveEntityIdentity } from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { removeDeclaredChildren } from "~/server/generic/removal/repo/dispositions";
import { jsonSnapshot } from "~/server/lib/canonical-json";

async function resolveLiveRecord(db: Database, code: string) {
  const resolved = await resolveEntityIdentity(db, code);
  if (resolved.state === "live") {
    return { entity: resolved.kind, id: resolved.id };
  }
  if (resolved.state === "redirected" && resolved.canonicalDeletedAt === null) {
    return { entity: resolved.kind, id: resolved.canonicalId };
  }
  return null;
}

type DirectDecision =
  | {
      channel: "rejection";
      kind: "reject";
      subject: string;
    }
  | {
      channel: "assignment" | "identity";
      kind: "set" | "none" | "same" | "distinct";
      subject: string;
      field: string;
      value?: typeof decision.$inferInsert.value;
    };

async function insertDecisions(
  tx: Database,
  actor: ActorContext,
  items: readonly DirectDecision[],
): Promise<void> {
  if (!items.length) return;
  const actorKind =
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const);
  const actorId = actor.agentId ?? actor.userId;
  await repositoryQueries(tx)
    .insert(decision)
    .values(
      items.map((item) => {
        if (item.channel === "rejection") {
          return {
            ...item,
            slot: "",
            field: null,
            value: null,
            actorKind,
            actorId,
          };
        }
        if (item.channel === "identity") {
          const [subject, other] = [item.subject, item.field].sort();
          return {
            channel: "identity" as const,
            kind: item.kind,
            subject: subject!,
            slot: other!,
            field: null,
            value: null,
            other: other!,
            actorKind,
            actorId,
          };
        }
        return {
          channel: "assignment" as const,
          kind: item.kind,
          subject: item.subject,
          slot: item.field,
          field: item.field,
          value: item.value ?? null,
          other: null,
          actorKind,
          actorId,
        };
      }),
    );
}

class BookingIntentWaiting extends Error {
  constructor(readonly gaps: string[]) {
    super("booking_intent_waiting");
  }
}

function bankOutcomeGapMessage(
  outcome: ReconcileBankTransactionResult,
): string {
  switch (outcome.kind) {
    case "needs_account":
      return "Map the statement's financial account before booking.";
    case "needs_review":
      if (outcome.reason === "unclassified_statement_kind") {
        return "Statement kind could only be inferred from amount sign; specify kindOverride to book.";
      }
      if (outcome.reason === "amount_mismatch") {
        return "Statement observation amount does not match the accepted transaction; attach with explicit fields to revise it.";
      }
      return outcome.reason;
    case "ambiguous_duplicate":
      return "Multiple existing transactions match this statement line; review which transaction it attaches to.";
    case "skipped":
      return `Statement line skipped (${outcome.reason}).`;
    default:
      return "";
  }
}

export function purchaseOutcomeGaps(
  outcome: ReconcilePurchaseOrderResult,
  options?: {
    explicitPurchaseId?: string | null;
    explicitReviewedVendorName?: boolean;
  },
): string[] {
  if (outcome.kind === "ambiguous") {
    return [
      "Multiple existing purchases match this bank charge; review the duplicate question.",
    ];
  }
  if (outcome.kind === "conservation_mismatch" || outcome.kind === "conflict") {
    return [outcome.reason];
  }
  if (outcome.kind === "noop") {
    if (
      typeof options?.explicitPurchaseId === "string" &&
      outcome.reason !== "already_allocated" &&
      outcome.reason !== "already_booked"
    ) {
      return [`Cannot bind to the selected Purchase (${outcome.reason}).`];
    }
    if (options?.explicitPurchaseId === null) {
      return [
        outcome.reason === "unresolved_vendor"
          ? "Cannot create a standalone Purchase: the vendor could not be resolved. Provide a live vendorId or matching reviewedVendorName."
          : `Cannot create a standalone Purchase (${outcome.reason}).`,
      ];
    }
    if (
      options?.explicitReviewedVendorName &&
      outcome.reason === "unresolved_vendor"
    ) {
      return [
        "The reviewed vendor name did not match a live Vendor; provide a live vendorId or matching reviewedVendorName.",
      ];
    }
  }
  return [];
}

/** The bank acceptance slot grants first creation. Bulk authority is pinned to the reviewed head and account. */
function statementAcceptance(occurrenceId: string): DirectDecision {
  return {
    channel: "assignment",
    kind: "set",
    subject: `bank:${occurrenceId}`,
    field: "accept",
    value: true,
  };
}

/** A member's apply, attach or book directly reconciles under `withMoneyLock` (ADR 0036). */
type StatementRecord = typeof sourceTransactionRecord.$inferSelect;
type StatementApplication = StatementDecisionInput["application"];

const liveTransactionAllocations = (transactionId: FinancialTransactionId) =>
  and(
    eq(financialTransactionAllocation.transactionId, transactionId),
    isNull(financialTransactionAllocation.deletedAt),
  );

async function rejectStatement(
  tx: Database,
  actor: ActorContext,
  observation: StatementRecord,
  occurrence: StatementRecord,
): Promise<StatementDecisionOut> {
  const q = repositoryQueries(tx);
  const subject = `bank:${occurrence.id}`;
  const acceptedId = occurrence.acceptedTransactionId;
  const [transaction] = acceptedId
    ? await q
        .select()
        .from(financialTransaction)
        .where(
          and(
            eq(financialTransaction.id, acceptedId),
            notDeleted(financialTransaction),
          ),
        )
        .limit(1)
    : [];
  const [slices, attached, booked] = transaction
    ? await Promise.all([
        q
          .select({ id: financialTransactionAllocation.id })
          .from(financialTransactionAllocation)
          .where(liveTransactionAllocations(transaction.id))
          .limit(1),
        q
          .select({ id: sourceTransactionRecord.id })
          .from(sourceTransactionRecord)
          .where(
            and(
              eq(sourceTransactionRecord.acceptedTransactionId, transaction.id),
              eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
              ne(sourceTransactionRecord.id, occurrence.id),
              isNull(sourceTransactionRecord.retiredAt),
              isNull(sourceTransactionRecord.withdrawnAt),
              isNull(sourceTransactionRecord.supersededByEventId),
            ),
          )
          .limit(1),
        q
          .select({ id: expense.id })
          .from(expense)
          .where(
            and(
              eq(expense.bookingTransactionCode, transaction.shortcode),
              notDeleted(expense),
            ),
          )
          .limit(1),
      ])
    : [[], [], []];

  const removable =
    Boolean(transaction) &&
    attached.length === 0 &&
    slices.length === 0 &&
    booked.length === 0 &&
    !transaction?.ledgerTransferId;

  const disposition = {
    disposition: "ignored",
    dispositionReason: "not_a_purchase",
    dispositionNote: "Rejected statement observation.",
  } as const;
  await insertDecisions(tx, actor, [
    { channel: "rejection", subject, kind: "reject" },
    ...Object.entries(disposition).map(([field, value]) => ({
      channel: "assignment" as const,
      kind: "set" as const,
      subject,
      field,
      value,
    })),
  ]);

  const now = new Date();
  await q
    .update(sourceTransactionRecord)
    .set({ acceptedTransactionId: null, ...disposition })
    .where(eq(sourceTransactionRecord.id, occurrence.id));

  if (transaction && removable) {
    await insertDecisions(tx, actor, [
      {
        channel: "rejection",
        subject: `financialTransaction:${transaction.id}`,
        kind: "reject",
      },
    ]);
    await q
      .update(financialTransaction)
      .set({ deletedAt: now, updatedAt: now })
      .where(eq(financialTransaction.id, transaction.id));
    const transactionId = parseEntityId("financialTransaction", transaction.id);
    await withTransactionOn(tx, async (innerTx) => {
      await removeDeclaredChildren(innerTx, {
        entity: "financialTransaction",
        ids: [transactionId],
      });
      await cascadeRemoval(innerTx, {
        entity: "financialTransaction",
        ids: [transactionId],
        audit: { actor },
      });
    });
  }

  await dismissNeedsYouForRecord(tx, "sourceTransactionRecord", observation.id);
  if (occurrence.id !== observation.id) {
    await dismissNeedsYouForRecord(
      tx,
      "sourceTransactionRecord",
      occurrence.id,
    );
  }

  return {
    status: "rejected",
    transactionId: transaction
      ? parseShortcodeFor("financialTransaction", transaction.shortcode)
      : null,
    gaps:
      transaction && !removable
        ? [
            "Accepted spending or transfer evidence is retained. Review its records before changing the ledger.",
          ]
        : [],
  };
}

async function resolveBookingIntent(
  tx: Database,
  { action, booking: bookingInput }: StatementApplication,
) {
  let resolvedBookingPurchaseId: string | null | undefined;
  let resolvedBookingVendorId: string | undefined;
  let resolvedBookingCategoryId: string | undefined;
  let resolvedBookingBeneficiaries:
    | { partyId: string | null; weight: number }[]
    | undefined;
  const resolvedRejectedPurchaseIds: string[] = [];

  if (bookingInput) {
    if (bookingInput.purchaseId !== undefined) {
      if (bookingInput.purchaseId === null) {
        resolvedBookingPurchaseId = null;
      } else {
        if (action === "void")
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Cannot bind a void transaction to a Purchase.",
          );
        const targetPurchase = await resolveLiveRecord(
          tx,
          bookingInput.purchaseId,
        );
        if (!targetPurchase || targetPurchase.entity !== "purchase")
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "The selected Purchase is not live.",
          );
        resolvedBookingPurchaseId = targetPurchase.id;
      }
    }
    if (bookingInput.vendorId !== undefined) {
      const targetVendor = await resolveLiveRecord(tx, bookingInput.vendorId);
      if (!targetVendor || targetVendor.entity !== "vendor")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The selected Vendor is not live.",
        );
      resolvedBookingVendorId = targetVendor.id;
    }
    if (bookingInput.spendingCategoryId !== undefined) {
      const targetCategory = await resolveLiveRecord(
        tx,
        bookingInput.spendingCategoryId,
      );
      if (!targetCategory || targetCategory.entity !== "spendingCategory")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The selected spending category is not live.",
        );
      resolvedBookingCategoryId = targetCategory.id;
    }
    if (bookingInput.beneficiaries !== undefined) {
      resolvedBookingBeneficiaries = [];
      for (const share of bookingInput.beneficiaries) {
        if (share.partyId === null) {
          resolvedBookingBeneficiaries.push({
            partyId: null,
            weight: share.weight,
          });
          continue;
        }
        const targetParty = await resolveLiveRecord(tx, share.partyId);
        if (!targetParty || targetParty.entity !== "ledgerParty")
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "A selected beneficiary is not live.",
          );
        resolvedBookingBeneficiaries.push({
          partyId: targetParty.id,
          weight: share.weight,
        });
      }
    }
    for (const code of bookingInput.rejectedPurchaseIds) {
      const rejected = await resolveLiveRecord(tx, code);
      if (!rejected || rejected.entity !== "purchase") {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A rejected Purchase is not live.",
        );
      }
      if (
        resolvedBookingPurchaseId &&
        rejected.id === resolvedBookingPurchaseId
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The selected Purchase cannot also be listed in rejectedPurchaseIds.",
        );
      }
      resolvedRejectedPurchaseIds.push(rejected.id);
    }
  }

  return {
    resolvedBookingPurchaseId,
    resolvedBookingVendorId,
    resolvedBookingCategoryId,
    resolvedBookingBeneficiaries,
    resolvedRejectedPurchaseIds,
  };
}

async function prepareStatementApplication(
  tx: Database,
  actor: ActorContext,
  input: StatementDecisionInput,
  observation: StatementRecord,
  occurrence: StatementRecord,
) {
  const q = repositoryQueries(tx);
  const { application } = input;
  const action = application.action;
  const attaching = action === "attach" || action === "supersede";
  let targetTxId: FinancialTransactionId | null = null;

  if (attaching) {
    const target = application.transactionId
      ? await resolveLiveRecord(tx, application.transactionId)
      : null;
    if (!target || target.entity !== "financialTransaction")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The reviewed financial transaction is not live.",
      );
    targetTxId = parseEntityId("financialTransaction", target.id);
  }

  const rejectedCandidateIds = new Set<string>();
  for (const code of application.rejectedCandidateIds) {
    const rejected = await resolveLiveRecord(tx, code);
    if (!rejected || rejected.entity !== "financialTransaction")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A rejected financial transaction is not live.",
      );
    rejectedCandidateIds.add(rejected.id);
  }
  const assertCandidateAccepted = (id: string) => {
    if (rejectedCandidateIds.has(id))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The selected financial transaction cannot also be listed in rejectedCandidateIds.",
      );
  };
  const recordRejectedCandidates = async (id: string) => {
    assertCandidateAccepted(id);
    await insertDecisions(
      tx,
      actor,
      [...rejectedCandidateIds].map((other) => ({
        channel: "identity",
        kind: "distinct",
        subject: `financialTransaction:${id}`,
        field: `financialTransaction:${other}`,
      })),
    );
  };
  if (targetTxId) assertCandidateAccepted(targetTxId);

  const precheckIds = [
    ...new Set(
      [targetTxId, occurrence.acceptedTransactionId].filter(
        (txId): txId is NonNullable<typeof txId> => txId !== null,
      ),
    ),
  ];
  const precheckRows = precheckIds.length
    ? await q
        .select({
          id: financialTransaction.id,
          shortcode: financialTransaction.shortcode,
          accountId: financialTransaction.accountId,
          kind: financialTransaction.kind,
          status: financialTransaction.status,
          amount: financialTransaction.amount,
          ledgerTransferId: financialTransaction.ledgerTransferId,
        })
        .from(financialTransaction)
        .where(
          and(
            sql`${financialTransaction.id} = ANY(ARRAY[${sql.join(
              precheckIds.map((txId) => sql`${txId}::uuid`),
              sql`, `,
            )}])`,
            notDeleted(financialTransaction),
          ),
        )
    : [];
  const targetRow = targetTxId
    ? precheckRows.find((row) => row.id === targetTxId)
    : undefined;
  const acceptedRow = occurrence.acceptedTransactionId
    ? precheckRows.find((row) => row.id === occurrence.acceptedTransactionId)
    : undefined;

  const requestedAccount = input.accountId
    ? await resolveLiveRecord(tx, input.accountId)
    : null;
  const requestedAccountId =
    requestedAccount?.entity === "financialAccount"
      ? parseEntityId("financialAccount", requestedAccount.id)
      : null;

  if (input.accountId && !requestedAccountId)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The selected financial account is not live.",
    );

  let plannedTargetAmountMinor: bigint | undefined;
  if (targetRow && application.fields.includes("amount")) {
    const incomingAmount =
      !occurrence.acceptedTransactionId ||
      occurrence.acceptedTransactionId === targetTxId
        ? observation.amount
        : (acceptedRow?.amount ?? targetRow.amount);
    if (incomingAmount !== targetRow.amount) {
      plannedTargetAmountMinor = incomingAmount;
    }
  }

  return {
    action,
    attaching,
    targetTxId,
    targetRow,
    acceptedRow,
    requestedAccountId,
    plannedTargetAmountMinor,
    assertCandidateAccepted,
    recordRejectedCandidates,
  };
}

async function resolveUnappliedBankOutcome(
  bankOutcome: Exclude<
    ReconcileBankTransactionResult,
    { kind: "created" | "updated" | "attached" }
  >,
  application: StatementApplication,
  occurrence: StatementRecord,
  {
    attaching,
    targetRow,
    targetTxId,
    requestedAccountId,
    recordRejectedCandidates,
  }: Awaited<ReturnType<typeof prepareStatementApplication>>,
): Promise<StatementDecisionOut> {
  if (
    attaching &&
    targetRow &&
    targetRow.status !== "void" &&
    !occurrence.withdrawnAt &&
    !occurrence.supersededByEventId &&
    occurrence.disposition === "ignored" &&
    (!occurrence.acceptedTransactionId ||
      occurrence.acceptedTransactionId === targetTxId) &&
    bankOutcome.kind === "skipped" &&
    bankOutcome.reason === "not_current" &&
    application.fields.length === 0 &&
    !application.kindOverride &&
    (!requestedAccountId || targetRow.accountId === requestedAccountId)
  ) {
    await recordRejectedCandidates(targetRow.id);
    return {
      status: "applied",
      transactionId: parseShortcodeFor(
        "financialTransaction",
        targetRow.shortcode,
      ),
      gaps: [],
    };
  }
  const gap = bankOutcomeGapMessage(bankOutcome);
  // An unclassified loan row keeps the member's chosen link and waits, as
  // long as the member asked for nothing else that would go unapplied.
  const linkedLoanReview =
    bankOutcome.kind === "needs_review" &&
    bankOutcome.reason !== "amount_mismatch" &&
    (!occurrence.acceptedTransactionId ||
      occurrence.acceptedTransactionId === targetTxId) &&
    application.fields.length === 0 &&
    !application.kindOverride &&
    (!requestedAccountId || targetRow?.accountId === requestedAccountId);
  if (attaching && !linkedLoanReview) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      gap ||
        "Could not attach this statement observation to the selected transaction.",
    );
  }
  if (linkedLoanReview && targetTxId)
    await recordRejectedCandidates(targetTxId);
  return {
    status: "waiting",
    transactionId: null,
    gaps: [gap].filter(Boolean),
  };
}

async function applyReviewedTransactionFields(
  tx: Database,
  actor: ActorContext,
  observation: StatementRecord,
  {
    id,
    targetId,
    fields,
    attachedExisting,
    attaching,
    kindOverride,
  }: {
    id: FinancialTransactionId;
    targetId: FinancialTransactionId;
    fields: StatementApplication["fields"];
    attachedExisting: boolean;
    attaching: boolean;
    kindOverride: StatementApplication["kindOverride"];
  },
): Promise<void> {
  const q = repositoryQueries(tx);
  const [source] = fields.length
    ? await q
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, id))
    : [];
  if (fields.length && !source)
    throw new Error("The bank event has no financial transaction");

  const [target] =
    fields.length && targetId !== id
      ? await q
          .select({
            status: financialTransaction.status,
            amount: financialTransaction.amount,
            kind: financialTransaction.kind,
            ledgerTransferId: financialTransaction.ledgerTransferId,
          })
          .from(financialTransaction)
          .where(eq(financialTransaction.id, targetId))
          .limit(1)
      : [];
  const targetCurrent = target ?? source;
  const values: Partial<typeof financialTransaction.$inferInsert> = {};
  // Re-attaching a revision to the transaction its occurrence already
  // accepted makes `source` the target itself; the amount to copy is then
  // the revised observation's, not the stale one already stored.
  if (source && targetCurrent && fields.includes("amount")) {
    const nextAmount =
      attachedExisting || id === targetId ? observation.amount : source.amount;
    if (nextAmount !== targetCurrent.amount) values.amount = nextAmount;
  }
  if (source && targetCurrent && fields.includes("status")) {
    const currentStatus = targetCurrent.status;
    const incomingStatus =
      attachedExisting || id === targetId
        ? (observation.providerStatus ?? source.status)
        : source.status;
    const nextStatus = promoteBankStatus(currentStatus, incomingStatus);
    if (nextStatus !== currentStatus) values.status = nextStatus;
  }
  if (fields.includes("postedDate")) {
    const [batch] = await q
      .select({ dateKind: transactionImport.dateKind })
      .from(transactionImport)
      .where(eq(transactionImport.id, observation.batchId));
    if (batch?.dateKind === "posted")
      values.postedDate = observation.statementDate;
  }
  if (attaching && kindOverride) values.kind = kindOverride;
  if (targetCurrent && values.amount !== undefined) {
    assertLedgerTransferUpdateAllowed(targetCurrent, {
      amount: minorToMoney(values.amount),
    });
  }
  if (values.amount !== undefined) {
    const slices = await q
      .select()
      .from(financialTransactionAllocation)
      .where(liveTransactionAllocations(targetId));
    if (
      slices.length &&
      slices.reduce((sum, slice) => sum + slice.amountMinor, 0n) !==
        values.amount
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Reconcile the target's allocation split before changing its movement.",
      );
    if (targetCurrent) {
      const signViolation = financialTransactionSettlementViolation({
        linked: slices.length > 0,
        kind: values.kind ?? targetCurrent.kind,
        amount: minorToMoney(values.amount),
      });
      if (signViolation) {
        throw createAppError("CONSTRAINT_VIOLATION", signViolation.message);
      }
    }
  }
  if (Object.keys(values).length) {
    await updateBankTransactions(tx, [{ id: targetId, values }], actor);
    if (values.status === "posted") {
      await snapAllocatedForeignPurchasesAfterCommit(tx, targetId);
    }
  }
}

type ResolvedBookingIntent = Awaited<ReturnType<typeof resolveBookingIntent>>;

function buildBookingDecisions(
  id: FinancialTransactionId,
  application: StatementApplication,
  {
    resolvedBookingPurchaseId,
    resolvedBookingVendorId,
    resolvedBookingCategoryId,
    resolvedBookingBeneficiaries,
    resolvedRejectedPurchaseIds,
  }: ResolvedBookingIntent,
): DirectDecision[] {
  const bookingInput = application.booking;
  const booking: DirectDecision[] = [];
  const addBookingAssignment = (
    field: string,
    value: typeof decision.$inferInsert.value,
    kind: "set" | "none" = "set",
  ) =>
    booking.push({
      channel: "assignment",
      kind,
      subject: `purchaseEvent:${id}`,
      field,
      value,
    });
  if (bookingInput) {
    if (resolvedBookingPurchaseId !== undefined)
      addBookingAssignment(
        "purchaseId",
        resolvedBookingPurchaseId,
        resolvedBookingPurchaseId === null ? "none" : "set",
      );
    if (resolvedBookingVendorId !== undefined)
      addBookingAssignment("vendorId", resolvedBookingVendorId);
    if (bookingInput.reviewedVendorName !== undefined)
      addBookingAssignment("vendorName", bookingInput.reviewedVendorName);
    if (resolvedBookingCategoryId !== undefined)
      addBookingAssignment("spendingCategoryId", resolvedBookingCategoryId);
    if (bookingInput.costType !== undefined)
      addBookingAssignment("costType", bookingInput.costType);
    if (resolvedBookingBeneficiaries !== undefined)
      addBookingAssignment(
        "beneficiaries",
        jsonSnapshot.parse(resolvedBookingBeneficiaries),
      );
    for (const rejectedId of resolvedRejectedPurchaseIds) {
      booking.push({
        channel: "identity",
        kind: "distinct",
        subject: `purchaseEvent:${id}`,
        field: `purchase:${rejectedId}`,
      });
    }
  }
  if (application.action === "book") addBookingAssignment("book", true);

  return booking;
}

async function finishStatementBooking(
  tx: Database,
  actor: ActorContext,
  input: StatementDecisionInput,
  id: FinancialTransactionId,
  resolvedBooking: ResolvedBookingIntent,
  {
    action,
    requestedAccountId,
    recordRejectedCandidates,
  }: Awaited<ReturnType<typeof prepareStatementApplication>>,
): Promise<StatementDecisionOut> {
  const q = repositoryQueries(tx);
  const { booking: bookingInput, kindOverride } = input.application;
  const { resolvedBookingPurchaseId } = resolvedBooking;
  const booking = buildBookingDecisions(id, input.application, resolvedBooking);
  await recordRejectedCandidates(id);

  const [finalTx] = await q
    .select()
    .from(financialTransaction)
    .where(eq(financialTransaction.id, id))
    .limit(1);
  if (!finalTx) {
    throw new Error("Final financial transaction is missing.");
  }

  if (kindOverride && finalTx.kind !== kindOverride) {
    const violation = await transactionKindChangeViolation(tx, [
      { id: finalTx.id, nextKind: kindOverride },
    ]);
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot apply kind ${kindOverride} to ${finalTx.shortcode} (${finalTx.kind}): ${violation?.message ?? "change that transaction's kind first, then retry."}`,
    );
  }

  if (requestedAccountId && finalTx.accountId !== requestedAccountId) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      finalTx.ledgerTransferId !== null
        ? `Cannot move ${finalTx.shortcode} to account ${input.accountId}: A financial transaction linked as ledger-transfer evidence cannot be changed in a way that could invalidate that evidence. Update the transfer evidence set first.`
        : `Cannot apply account ${input.accountId} to ${finalTx.shortcode}: it belongs to another financial account.`,
    );
  }

  if (
    finalTx.ledgerTransferId !== null &&
    (resolvedBookingPurchaseId !== undefined ||
      (action === "book" && !isTransferPairKind(finalTx.kind)))
  ) {
    assertLedgerTransferUpdateAllowed(finalTx, { purchaseId: null });
  }

  let gaps: string[] = [];
  if (isTransferPairKind(finalTx.kind) || finalTx.ledgerTransferId !== null) {
    if (resolvedBookingPurchaseId)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Cannot bind a transfer transaction to a Purchase.",
      );
    await insertDecisions(tx, actor, booking);
    // Fungible legs pair deterministically; an unmatched leg waits for its twin.
    await matchTransferPair(tx, id, { actor });
  } else if (finalTx.status !== "void") {
    const gapOptions = {
      explicitPurchaseId: resolvedBookingPurchaseId,
      explicitReviewedVendorName:
        bookingInput?.reviewedVendorName !== undefined,
    };
    const reconcileBooking = async (db: Database) => {
      await insertDecisions(db, actor, booking);
      const purchaseOutcome = await reconcilePurchaseOrder(
        db,
        { kind: "transaction", transactionId: id },
        { actor },
      );
      return purchaseOutcomeGaps(purchaseOutcome, gapOptions);
    };
    if (bookingInput) {
      // Roll back unapplied booking intent decisions when reconcile refuses or
      // waits so a refused rebind/assignment never stays persisted and fires later.
      try {
        await repositoryTransactionDatabase(tx, async (spTx) => {
          const nextGaps = await reconcileBooking(spTx);
          if (nextGaps.length > 0) {
            throw new BookingIntentWaiting(nextGaps);
          }
        });
      } catch (error) {
        if (error instanceof BookingIntentWaiting) {
          gaps = error.gaps;
        } else {
          throw error;
        }
      }
    } else {
      gaps = await reconcileBooking(tx);
    }
  } else if (resolvedBookingPurchaseId) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Cannot bind a void transaction to a Purchase.",
    );
  } else {
    await insertDecisions(tx, actor, booking);
  }

  return {
    status: gaps.length > 0 ? "waiting" : "applied",
    transactionId: parseShortcodeFor("financialTransaction", finalTx.shortcode),
    gaps,
  };
}

export async function decideStatement(
  db: Database,
  actor: ActorContext,
  raw: StatementDecisionInput,
): Promise<StatementDecisionOut> {
  const input = statementDecisionInput.parse(raw);
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [observation] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.shortcode, input.observationId));
    const [occurrence] = observation
      ? await q
          .select()
          .from(sourceTransactionRecord)
          .where(eq(sourceTransactionRecord.id, observation.eventId))
      : [];
    if (
      !observation ||
      observation.deletedAt ||
      !occurrence ||
      occurrence.retiredAt
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The source observation has no live occurrence to apply.",
      );
    if (occurrence.currentObservationId !== observation.id)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        sourceOccurrenceReview(
          occurrence,
          await q
            .select()
            .from(sourceTransactionRecord)
            .where(eq(sourceTransactionRecord.eventId, occurrence.id)),
          observation,
        ),
      );

    if (input.application.action === "reject") {
      return rejectStatement(tx, actor, observation, occurrence);
    }

    // Refused before any Decision is stored: the charge that settles the hold
    // may be another kind of movement under the same occurrence.
    if (
      ["create", "book", "void"].includes(input.application.action) &&
      !occurrence.acceptedTransactionId &&
      isAuthorizationHold(resolveRawDescription(observation))
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This row is an authorization hold. Book the charge that settles it.",
      );

    const resolvedBooking = await resolveBookingIntent(tx, input.application);
    const prepared = await prepareStatementApplication(
      tx,
      actor,
      input,
      observation,
      occurrence,
    );
    const {
      action,
      attaching,
      targetTxId,
      targetRow,
      acceptedRow,
      requestedAccountId,
      plannedTargetAmountMinor,
      assertCandidateAccepted,
      recordRejectedCandidates,
    } = prepared;
    const subject = `bank:${occurrence.id}`;
    let attachedExisting = false;

    if (action === "void" && acceptedRow?.status === "void") {
      if (
        (input.application.kindOverride &&
          input.application.kindOverride !== acceptedRow.kind) ||
        (requestedAccountId && requestedAccountId !== acceptedRow.accountId)
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The already void transaction has a different kind or financial account.",
        );
      await recordRejectedCandidates(acceptedRow.id);
      return {
        status: "applied",
        transactionId: parseShortcodeFor(
          "financialTransaction",
          acceptedRow.shortcode,
        ),
        gaps: [],
      };
    }

    if (input.application.kindOverride) {
      const checks: TransactionKindChangeCheck[] = [];
      if (targetTxId) {
        checks.push({
          id: targetTxId,
          nextKind: input.application.kindOverride,
          nextAmountMinor: plannedTargetAmountMinor,
        });
      }
      if (
        occurrence.acceptedTransactionId &&
        occurrence.acceptedTransactionId !== targetTxId
      ) {
        checks.push({
          id: occurrence.acceptedTransactionId,
          nextKind: input.application.kindOverride,
        });
      }
      await assertTransactionKindChangeAllowed(tx, checks);
    } else if (attaching && targetRow) {
      await syncBankEventKindDecision(
        tx,
        [occurrence.id],
        targetRow.kind,
        actor,
      );
    }

    const assignments: DirectDecision[] = [];
    if (input.accountId)
      assignments.push({
        channel: "assignment",
        kind: "set",
        subject,
        field: "accountId",
        value: input.accountId,
      });
    if (input.application.kindOverride)
      assignments.push({
        channel: "assignment",
        kind: "set",
        subject,
        field: "kind",
        value: input.application.kindOverride,
      });
    if (["create", "book", "void"].includes(action))
      assignments.push(statementAcceptance(occurrence.id));
    await insertDecisions(tx, actor, assignments);

    if (attaching && targetTxId && !occurrence.acceptedTransactionId) {
      attachedExisting = true;
      await insertDecisions(tx, actor, [
        {
          channel: "assignment",
          kind: "set",
          subject,
          field: "transactionAttachment",
          value: { observationId: observation.id, transactionId: targetTxId },
        },
      ]);
      await q
        .update(sourceTransactionRecord)
        .set({ acceptedTransactionId: targetTxId })
        .where(eq(sourceTransactionRecord.id, occurrence.id));
    }

    const bankOutcome = await reconcileBankTransaction(tx, observation.id, {
      actor,
      kindHint: input.application.kindOverride ?? undefined,
      allowSignKind: action === "create" || action === "book",
      allowAmountMismatchRefresh: attaching,
      plannedAmountMinor: plannedTargetAmountMinor,
      skipDownstream: true,
    });

    if (
      bankOutcome.kind !== "created" &&
      bankOutcome.kind !== "updated" &&
      bankOutcome.kind !== "attached"
    ) {
      return resolveUnappliedBankOutcome(
        bankOutcome,
        input.application,
        occurrence,
        prepared,
      );
    }

    let id = parseEntityId("financialTransaction", bankOutcome.transactionId);
    const targetId = targetTxId ?? id;
    assertCandidateAccepted(id);

    const fields = attaching ? input.application.fields : [];
    await applyReviewedTransactionFields(tx, actor, observation, {
      id,
      targetId,
      fields,
      attachedExisting,
      attaching,
      kindOverride: input.application.kindOverride,
    });

    if (id !== targetId) {
      await insertDecisions(tx, actor, [
        {
          channel: "identity",
          kind: "same",
          subject: `financialTransaction:${id}`,
          field: `financialTransaction:${targetId}`,
        },
      ]);
      await mergeTwinFinancialTransactions(tx, targetId, id, actor);
      id = targetId;
    }

    if (action === "void") {
      const [voidRow] = await q
        .select({
          status: financialTransaction.status,
          ledgerTransferId: financialTransaction.ledgerTransferId,
        })
        .from(financialTransaction)
        .where(eq(financialTransaction.id, id))
        .limit(1);
      if (voidRow && voidRow.status !== "void") {
        assertLedgerTransferUpdateAllowed(voidRow, { status: "void" });
        await updateBankTransactions(
          tx,
          [{ id, values: { status: "void" } }],
          actor,
        );
      }
    }

    await q
      .update(sourceTransactionRecord)
      .set({
        acceptedTransactionId: id,
        accountId: sql`COALESCE(${sourceTransactionRecord.accountId}, (SELECT "accountId" FROM "FinancialTransaction" WHERE id = ${id}))`,
      })
      .where(eq(sourceTransactionRecord.id, occurrence.id));

    return finishStatementBooking(
      tx,
      actor,
      input,
      id,
      resolvedBooking,
      prepared,
    );
  });
}
