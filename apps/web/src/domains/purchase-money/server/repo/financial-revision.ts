import type { ActorContext } from "@cubby/schemas/context";
import { decisionKind } from "@cubby/schemas/field-provenance";
import {
  financialAmountRevisionInput,
  financialAmountRevisionPreview,
  financialAmountRevisionResult,
  financialAmountRevisionUndoInput,
  financialAmountRevisionUndoResult,
  type FinancialAmountRevisionInput,
  type FinancialAmountRevisionPreview,
  type FinancialAmountRevisionResult,
  type FinancialAmountRevisionUndoInput,
  type FinancialAmountRevisionUndoResult,
} from "@cubby/schemas/financial-booking";
import {
  parseShortcodeFor,
  type FinancialTransactionId,
  type PurchaseId,
  type SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, desc, eq, exists, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import { deleteExpenses } from "~/domains/expense/server/repo/crud";
import { isAuthorizationHold } from "~/domains/financial-transaction/server/policy/bank-status";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { updateFinancialTransaction } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { loadFinancialBookingLineage } from "~/domains/purchase-money/server/repo/financial-booking";
import {
  pendingPostedPair,
  tipEvidence,
  tipRevisionDelta,
} from "~/domains/purchase-money/server/repo/financial-revision-policy";
import { resolveRawDescription } from "~/domains/transaction-import/server/policy/source-intake-plan";
import { updateSourceObservationJudgments } from "~/domains/transaction-import/server/repo/source-occurrence";
import type { Database } from "~/server/db";
import { boundTransaction, getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
import { withMoneyLock } from "~/server/db/money-lock";
import { ledgerSourceClaim } from "~/server/db/retained-tables";
import {
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { constraintViolation } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Vendors whose charges legitimately post above their authorization by a tip. */
const TIP_ELIGIBLE_PROFILES: ReadonlySet<string> = new Set([
  "restaurant",
  "coffee_shop",
  // Ride services: the tip posts on the ride's own charge.
  "single_category",
]);

/** The revision ledger: newest row per transaction is the live state (set) or its Undo (none). */
const REVISION_FIELD = "amountRevision";
const revisionSubject = (id: FinancialTransactionId) => `amountRevision:${id}`;

const sourceDecisionValue = z.object({
  kind: decisionKind,
  value: z.string().nullable(),
});
const sourceDecisionChange = z.object({
  subject: z.string(),
  slot: z.string(),
  writtenId: z.string(),
  previous: sourceDecisionValue.nullable(),
});
type SourceDecisionChange = z.infer<typeof sourceDecisionChange>;

const revisionReceipt = z.object({
  revisionId: z.string(),
  transactionUuid: z.string(),
  purchaseUuid: z.string(),
  occurrenceUuid: z.string(),
  pendingObservationUuid: z.string(),
  postedObservationUuid: z.string(),
  originalMinor: z.string(),
  revisedMinor: z.string(),
  before: z.object({
    status: z.string(),
    postedDate: z.string().nullable(),
    reviewState: z.string(),
    currentObservationId: z.string().nullable(),
    bookingExpenseFingerprintCurrent: z.boolean(),
  }),
  /** Digest of every dependency the Undo restores; any drift refuses the Undo. */
  after: z.string(),
  sourceDecisionsV2: z.array(sourceDecisionChange).optional(),
  result: financialAmountRevisionResult,
});
type RevisionReceipt = z.infer<typeof revisionReceipt>;
const undoReceipt = z.object({
  revisionId: z.string(),
  undone: z.literal(true),
  result: financialAmountRevisionUndoResult,
});

const actorColumns = (actor: ActorContext) => ({
  actorKind:
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const),
  actorId: actor.agentId ?? actor.userId,
});

async function latestRevision(db: Database, id: FinancialTransactionId) {
  const [row] = await getDb(db)
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.subject, revisionSubject(id)),
        eq(decision.channel, "assignment"),
        eq(decision.slot, REVISION_FIELD),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  return row;
}

type SourceDecisionSlot = Pick<SourceDecisionChange, "subject" | "slot">;

function revisionSourceSlots(
  occurrence: string,
  pending: string,
  posted: string,
) {
  return {
    head: { subject: `bank:${occurrence}`, slot: "currentObservationId" },
    review: { subject: `bank:${occurrence}`, slot: "reviewState" },
    occurrenceReplacement: {
      subject: `bank:${occurrence}`,
      slot: "supersededByRowId",
    },
    pendingReplacement: {
      subject: `sourceObservation:${pending}`,
      slot: "supersededByObservationId",
    },
    postedReplacement: {
      subject: `sourceObservation:${posted}`,
      slot: "supersededByObservationId",
    },
  };
}

const sourceSlotKey = ({ subject, slot }: SourceDecisionSlot) =>
  `${subject}/${slot}`;

function sourceSlotsWhere(
  table: typeof decision | typeof decisionCurrentState,
  slots: readonly SourceDecisionSlot[],
) {
  const wanted = requestedRows(
    slots,
    { subject: "text", slot: "text" },
    "source_slots",
  );
  return and(
    eq(table.channel, "assignment"),
    sql`EXISTS (
      SELECT 1 FROM ${wanted.from}
      WHERE ${wanted.col("subject")} = ${table.subject}
        AND ${wanted.col("slot")} = ${table.slot}
    )`,
  );
}

async function currentSourceDecisions(
  db: Database,
  slots: SourceDecisionSlot[],
) {
  const rows = await getDb(db)
    .select({
      subject: decisionCurrentState.subject,
      slot: decisionCurrentState.slot,
      id: decisionCurrentState.decisionId,
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
    })
    .from(decisionCurrentState)
    .where(sourceSlotsWhere(decisionCurrentState, slots));
  return new Map(rows.map((row) => [sourceSlotKey(row), row]));
}

const sourceChanged = () =>
  constraintViolation(
    "The source observation decisions changed after the revision. Review those decisions before undoing.",
  );

// Older receipts share the transaction timestamp with the assignments they
// wrote. Recover those exact writes and the preceding assignments from the
// log. An ambiguous history cannot prove a safe inverse.
async function legacySourceDecisionChanges(
  db: Database,
  receipt: RevisionReceipt,
  revisionDecisionId: string,
): Promise<SourceDecisionChange[]> {
  if (
    receipt.before.reviewState === "ready" &&
    receipt.before.currentObservationId === receipt.postedObservationUuid
  )
    return [];
  const slots = revisionSourceSlots(
    receipt.occurrenceUuid,
    receipt.pendingObservationUuid,
    receipt.postedObservationUuid,
  );
  const slotFilter = sourceSlotsWhere(decision, Object.values(slots));
  const revisionTime = sql`(SELECT "at" FROM "Decision" WHERE id = ${revisionDecisionId})`;
  const q = getDb(db);
  const [written, preceding] = await Promise.all([
    q
      .select()
      .from(decision)
      .where(and(slotFilter, sql`${decision.at} = ${revisionTime}`)),
    q
      .selectDistinctOn([decision.subject, decision.slot])
      .from(decision)
      .where(and(slotFilter, sql`${decision.at} < ${revisionTime}`))
      .orderBy(
        decision.subject,
        decision.slot,
        desc(decision.at),
        desc(decision.id),
      ),
  ]);
  const previous = new Map(preceding.map((row) => [sourceSlotKey(row), row]));
  const expected = [
    { ...slots.head, kind: "set", value: receipt.postedObservationUuid },
    { ...slots.occurrenceReplacement, kind: "set", value: null },
    {
      ...slots.pendingReplacement,
      kind: "set",
      value: receipt.postedObservationUuid,
    },
  ];
  if (receipt.before.reviewState === "revision_order_unknown")
    expected.push({ ...slots.review, kind: "set", value: "ready" });
  if (previous.get(sourceSlotKey(slots.postedReplacement))?.kind === "set")
    expected.push({ ...slots.postedReplacement, kind: "none", value: null });
  if (written.length !== expected.length) return sourceChanged();
  return expected.map((slot) => {
    const key = sourceSlotKey(slot);
    const row = written.find(
      (row) =>
        sourceSlotKey(row) === key &&
        row.kind === slot.kind &&
        row.value === slot.value,
    );
    if (!row) return sourceChanged();
    const before = previous.get(key);
    return sourceDecisionChange.parse({
      subject: slot.subject,
      slot: slot.slot,
      writtenId: row.id,
      previous: before ? sourceDecisionValue.parse(before) : null,
    });
  });
}

async function readLiveTransaction(db: Database, id: FinancialTransactionId) {
  const [row] = await getDb(db)
    .select()
    .from(financialTransaction)
    .where(
      and(eq(financialTransaction.id, id), notDeleted(financialTransaction)),
    )
    .limit(1);
  return row;
}

const liveAllocations = (db: Database, where: ReturnType<typeof eq>) =>
  getDb(db)
    .select()
    .from(financialTransactionAllocation)
    .where(and(where, notDeleted(financialTransactionAllocation)))
    .orderBy(asc(financialTransactionAllocation.id));

const purchaseLines = (db: Database, purchaseId: PurchaseId) =>
  getDb(db)
    .select()
    .from(expense)
    .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)))
    .orderBy(asc(expense.id));

// Undo can retire a generated Expense. Protect every persisted field, including
// member edits that leave the price and line kind unchanged.
function revisionLines(lines: Awaited<ReturnType<typeof purchaseLines>>) {
  return JSON.stringify(lines, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

/**
 * The state an applied revision leaves behind and its Undo restores. Timestamps
 * and versions bumped by unrelated readers stay out; money, status, links and
 * review state stay in.
 */
async function dependencyDigest(
  db: Database,
  ids: {
    transaction: FinancialTransactionId;
    purchase: PurchaseId;
    occurrence: SourceTransactionRecordId;
  },
) {
  const [tx, allocations, purchaseAllocations, lines, [occurrence]] =
    await Promise.all([
      readLiveTransaction(db, ids.transaction),
      liveAllocations(
        db,
        eq(financialTransactionAllocation.transactionId, ids.transaction),
      ),
      liveAllocations(
        db,
        eq(financialTransactionAllocation.purchaseId, ids.purchase),
      ),
      purchaseLines(db, ids.purchase),
      getDb(db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.id, ids.occurrence))
        .limit(1),
    ]);
  return digestValue({
    transaction: tx && {
      amount: String(tx.amount),
      status: tx.status,
      postedDate: tx.postedDate,
      accountId: tx.accountId,
      kind: tx.kind,
      ledgerTransferId: tx.ledgerTransferId,
    },
    allocations: [...allocations, ...purchaseAllocations].map((row) => ({
      id: row.id,
      transactionId: row.transactionId,
      purchaseId: row.purchaseId,
      amountMinor: String(row.amountMinor),
    })),
    lines: revisionLines(lines),
    occurrence: occurrence && {
      currentObservationId: occurrence.currentObservationId,
      reviewState: occurrence.reviewState,
      acceptedTransactionId: occurrence.acceptedTransactionId,
      withdrawnAt: occurrence.withdrawnAt?.toISOString() ?? null,
    },
  });
}

/** Everything a revision proves, read in one snapshot. */
async function planRevision(db: Database, input: FinancialAmountRevisionInput) {
  const transactionUuid = await resolveOrThrow(
    db,
    "financialTransaction",
    input.transactionId,
  );
  const tx = await readLiveTransaction(db, transactionUuid);
  if (
    !tx ||
    tx.kind !== "purchase" ||
    tx.ledgerTransferId ||
    (tx.status !== "pending" && tx.status !== "posted")
  )
    return constraintViolation(
      "Only a live pending or posted purchase charge can take a tip revision.",
    );
  const owners = await getDb(db)
    .select()
    .from(sourceTransactionRecord)
    .where(
      and(
        eq(sourceTransactionRecord.acceptedTransactionId, transactionUuid),
        notDeleted(sourceTransactionRecord),
      ),
    );
  if (owners.length !== 1)
    return constraintViolation(
      `The transaction is accepted by ${owners.length} source occurrences; a revision needs exactly one.`,
    );
  const owner = owners[0]!;
  if (owner.accountId !== null && owner.accountId !== tx.accountId)
    return constraintViolation(
      "The source occurrence resolves to another account.",
    );
  const observations = await getDb(db)
    .select()
    .from(sourceTransactionRecord)
    .where(
      and(
        eq(sourceTransactionRecord.eventId, owner.id),
        notDeleted(sourceTransactionRecord),
      ),
    )
    .orderBy(asc(sourceTransactionRecord.createdAt));
  const pair = pendingPostedPair(owner, observations, tx.amount);
  if (!pair.ok) return constraintViolation(pair.reason);
  if (isAuthorizationHold(resolveRawDescription(pair.posted)))
    return constraintViolation(
      "The posted row is an authorization hold, so it does not prove the settled amount.",
    );
  const delta = tipRevisionDelta(tx.amount, pair.posted.amount);
  if (!delta.ok) return constraintViolation(delta.reason);

  const allocations = await liveAllocations(
    db,
    eq(financialTransactionAllocation.transactionId, transactionUuid),
  );
  const [allocation] = allocations;
  if (allocations.length !== 1 || allocation?.amountMinor !== tx.amount)
    return constraintViolation(
      "Book the charge to exactly one Purchase for its full pending amount before revising it.",
    );
  const purchaseAllocations = await liveAllocations(
    db,
    eq(financialTransactionAllocation.purchaseId, allocation.purchaseId),
  );
  if (purchaseAllocations.length !== 1)
    return constraintViolation(
      "The Purchase is settled by several charges, so the tip cannot be attributed to this one.",
    );
  const [target] = await getDb(db)
    .select({ purchase, vendor })
    .from(purchase)
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .where(and(eq(purchase.id, allocation.purchaseId), notDeleted(purchase)))
    .limit(1);
  if (!target) return constraintViolation("The Purchase is no longer live.");
  if (!TIP_ELIGIBLE_PROFILES.has(target.vendor.spendingProfile))
    return constraintViolation(
      "Only charges at restaurant, coffee shop or single-category Vendors can be revised for a tip.",
    );
  if (
    target.purchase.sourceCurrency &&
    target.purchase.sourceCurrency !== "USD"
  )
    return constraintViolation(
      "The Purchase is stated in another currency; review the posting.",
    );

  const lines = await purchaseLines(db, target.purchase.id);
  const receipts = (
    await getDb(db)
      .select()
      .from(acceptedOrdersBoundTo((boundId) => eq(boundId, target.purchase.id)))
  ).flatMap((row) => {
    const parsed = importExtractionOutcome.safeParse(row.extraction);
    if (!parsed.success || parsed.data.status !== "ready") return [];
    const { candidate } = parsed.data;
    const tips = candidate.lines.filter((line) => line.lineKind === "tip");
    return [
      {
        id: row.id,
        checksum: row.checksum,
        currency: candidate.currency,
        printedGrandTotalMinor:
          candidate.printedGrandTotal === null
            ? null
            : moneyToMinor(candidate.printedGrandTotal),
        tipMinor: tips.length
          ? tips.reduce((sum, line) => sum + moneyToMinor(line.amount ?? 0), 0n)
          : null,
      },
    ];
  });
  const proof = tipEvidence({
    originalMinor: tx.amount,
    revisedMinor: pair.posted.amount,
    lines: lines.map((line) => ({
      code: line.shortcode,
      lineKind: line.lineKind,
      economicRole: line.economicRole,
      costMinor: line.cost,
      future: line.future,
      foreign: line.sourceCurrency !== null && line.sourceCurrency !== "USD",
    })),
    receipts,
  });
  if (!proof.ok) return constraintViolation(proof.reason);
  const { evidence } = proof;

  const preview = financialAmountRevisionPreview.parse({
    transactionId: input.transactionId,
    occurrenceId: parseShortcodeFor("sourceTransactionRecord", owner.shortcode),
    pendingObservationId: parseShortcodeFor(
      "sourceTransactionRecord",
      pair.pending.shortcode,
    ),
    postedObservationId: parseShortcodeFor(
      "sourceTransactionRecord",
      pair.posted.shortcode,
    ),
    purchaseId: target.purchase.shortcode,
    originalAmount: minorToMoney(tx.amount),
    revisedAmount: minorToMoney(pair.posted.amount),
    delta: minorToMoney(delta.delta),
    evidence:
      evidence.kind === "receipt"
        ? {
            kind: "receipt",
            receiptChecksum: receipts.find(
              (receipt) => receipt.id === evidence.observationId,
            )!.checksum,
            tipAmount: minorToMoney(evidence.tipMinor),
            printedGrandTotal: minorToMoney(evidence.printedGrandTotalMinor),
          }
        : {
            kind: "tip_lines",
            expenseIds: evidence.expenseCodes,
            tipAmount: minorToMoney(evidence.tipMinor),
          },
    tipLine: proof.tipLine,
    snapshot: digestValue({
      transaction: {
        amount: String(tx.amount),
        status: tx.status,
        postedDate: tx.postedDate,
        accountId: tx.accountId,
        bookingExpenseFingerprint: tx.bookingExpenseFingerprint,
      },
      occurrence: {
        id: owner.id,
        version: owner.version,
        reviewState: owner.reviewState,
        currentObservationId: owner.currentObservationId,
      },
      observations: observations.map((row) => ({
        id: row.id,
        factFingerprint: row.factFingerprint,
        amount: String(row.amount),
        providerStatus: row.providerStatus,
      })),
      allocation: {
        id: allocation.id,
        amountMinor: String(allocation.amountMinor),
      },
      purchase: {
        id: target.purchase.id,
        vendorId: target.vendor.id,
        spendingProfile: target.vendor.spendingProfile,
      },
      lines: revisionLines(lines),
      receipts: receipts.map((receipt) => ({
        id: receipt.id,
        checksum: receipt.checksum,
      })),
    }),
  });
  return {
    preview,
    tx,
    owner,
    pending: pair.pending,
    posted: pair.posted,
    purchase: target.purchase,
  };
}

/**
 * Read-only preview of the pending→posted tip revision for one accepted charge.
 * Refuses with the reason when identity, the 35% ceiling, the single
 * allocation, the Vendor profile or exact tip evidence is not proven.
 */
export async function previewFinancialAmountRevision(
  db: Database,
  raw: FinancialAmountRevisionInput,
): Promise<FinancialAmountRevisionPreview> {
  return (await planRevision(db, financialAmountRevisionInput.parse(raw)))
    .preview;
}

/**
 * Apply a reviewed revision atomically under the money lock: add the proven tip
 * line when the receipt carries it, move the charge and its sole allocation to
 * the posted amount, and make the posted observation current. Replays an
 * identical revision; refuses one whose evidence changed after review.
 */
export async function commitFinancialAmountRevision(
  db: Database,
  review: FinancialAmountRevisionPreview,
  actor: ActorContext,
): Promise<FinancialAmountRevisionResult> {
  const reviewed = financialAmountRevisionPreview.parse(review);
  const revisionId = digestValue(reviewed);
  return withMoneyLock(db, async (database) => {
    const transactionUuid = await resolveOrThrow(
      database,
      "financialTransaction",
      reviewed.transactionId,
    );
    const latest = await latestRevision(database, transactionUuid);
    if (latest?.kind === "set") {
      const receipt = revisionReceipt.parse(latest.value);
      if (receipt.revisionId === revisionId)
        return { ...receipt.result, replayed: true };
      return constraintViolation(
        "This charge already carries a different amount revision. Undo it before revising again.",
      );
    }
    const plan = await planRevision(database, {
      transactionId: reviewed.transactionId,
    });
    if (digestValue(plan.preview) !== revisionId)
      return constraintViolation(
        "The revision evidence changed after review. Preview it again.",
      );
    const { tx, owner, pending, posted } = plan;
    const lineageBefore = await loadFinancialBookingLineage(
      database,
      reviewed.transactionId,
    );
    const fingerprintCurrent =
      tx.bookingExpenseFingerprint !== null &&
      tx.bookingExpenseFingerprint === digestValue(lineageBefore);
    const sourceDecisionsV2: SourceDecisionChange[] = [];

    let tipExpenseId: FinancialAmountRevisionResult["tipExpenseId"] = null;
    if (reviewed.tipLine === "create") {
      const created = await createPurchaseEventRecord(
        database,
        "expense",
        {
          purchaseId: plan.purchase.id,
          name: "Tip",
          cost: moneyToMinor(reviewed.delta),
          date: plan.purchase.date ?? tx.transactionDate ?? tx.postedDate,
          lineKind: "tip",
          lineBasis: "item_line",
          economicRole: "vendor",
          costType: "services",
          trade: plan.purchase.defaultTrade ?? "other",
          // An aggregate booking's lineage keeps summing to its transaction.
          bookingTransactionCode: lineageBefore.lines.length
            ? tx.shortcode
            : null,
        },
        actor,
      );
      tipExpenseId = parseShortcodeFor("expense", created.shortcode);
    }
    await updateFinancialTransaction(
      database,
      reviewed.transactionId,
      { amount: reviewed.revisedAmount },
      actor,
    );
    if (
      owner.reviewState !== "ready" ||
      owner.currentObservationId !== posted.id
    ) {
      const drizzleTx = boundTransaction(database);
      if (!drizzleTx)
        throw new Error("A money-locked revision must run in a transaction.");
      const slots = Object.values(
        revisionSourceSlots(owner.id, pending.id, posted.id),
      );
      const before = await currentSourceDecisions(database, slots);
      await updateSourceObservationJudgments(
        drizzleTx,
        [pending.id],
        { supersededByRowId: posted.id },
        actor,
      );
      const after = await currentSourceDecisions(database, slots);
      for (const [key, row] of after) {
        const prior = before.get(key);
        if (prior?.id !== row.id)
          sourceDecisionsV2.push(
            sourceDecisionChange.parse({
              subject: row.subject,
              slot: row.slot,
              writtenId: row.id,
              previous: prior ? sourceDecisionValue.parse(prior) : null,
            }),
          );
      }
    }
    if (fingerprintCurrent)
      await getDb(database)
        .update(financialTransaction)
        .set({
          bookingExpenseFingerprint: digestValue(
            await loadFinancialBookingLineage(database, reviewed.transactionId),
          ),
        })
        .where(eq(financialTransaction.id, transactionUuid));

    const result = financialAmountRevisionResult.parse({
      revision: revisionId,
      transactionId: reviewed.transactionId,
      originalAmount: reviewed.originalAmount,
      revisedAmount: reviewed.revisedAmount,
      tipExpenseId,
      replayed: false,
    });
    const receipt: RevisionReceipt = {
      revisionId,
      transactionUuid,
      purchaseUuid: plan.purchase.id,
      occurrenceUuid: owner.id,
      pendingObservationUuid: pending.id,
      postedObservationUuid: posted.id,
      originalMinor: String(tx.amount),
      revisedMinor: String(posted.amount),
      before: {
        status: tx.status,
        postedDate: tx.postedDate,
        reviewState: owner.reviewState,
        currentObservationId: owner.currentObservationId,
        bookingExpenseFingerprintCurrent: fingerprintCurrent,
      },
      after: await dependencyDigest(database, {
        transaction: transactionUuid,
        purchase: plan.purchase.id,
        occurrence: owner.id,
      }),
      sourceDecisionsV2,
      result,
    };
    await getDb(database)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "set",
        subject: revisionSubject(transactionUuid),
        slot: REVISION_FIELD,
        field: REVISION_FIELD,
        value: receipt,
        other: null,
        ...actorColumns(actor),
      });
    return result;
  });
}

/**
 * Undo the live revision: restore the pending amount, status and allocation,
 * retire the tip line it created and return the occurrence to its prior review
 * state. Refuses when anything the revision touched changed since, so an Undo
 * never overwrites a later edit.
 */
export async function undoFinancialAmountRevision(
  db: Database,
  raw: FinancialAmountRevisionUndoInput,
  actor: ActorContext,
): Promise<FinancialAmountRevisionUndoResult> {
  const input = financialAmountRevisionUndoInput.parse(raw);
  return withMoneyLock(db, async (database) => {
    const transactionUuid = await resolveOrThrow(
      database,
      "financialTransaction",
      input.transactionId,
    );
    const latest = await latestRevision(database, transactionUuid);
    if (latest?.kind === "none") {
      const undone = undoReceipt.parse(latest.value);
      if (undone.revisionId === input.revision)
        return { ...undone.result, replayed: true };
    }
    if (latest?.kind !== "set")
      return constraintViolation("This charge has no live amount revision.");
    const receipt = revisionReceipt.parse(latest.value);
    if (receipt.revisionId !== input.revision)
      return constraintViolation(
        "That revision is no longer the live one; read the charge again.",
      );
    const ids = {
      transaction: transactionUuid,
      purchase: receipt.purchaseUuid as PurchaseId,
      occurrence: receipt.occurrenceUuid as SourceTransactionRecordId,
    };
    if ((await dependencyDigest(database, ids)) !== receipt.after)
      return constraintViolation(
        "The charge, its Purchase or its source occurrence changed after the revision. Review those changes instead of undoing.",
      );
    const tipCode = receipt.result.tipExpenseId;
    if (tipCode) {
      // The revision creates an Expense without explicit shares or claims.
      // That invariant also holds for receipts made before sourceDecisionsV2.
      const q = getDb(database);
      const [tipWithDependencies] = await q
        .select({ id: expense.id })
        .from(expense)
        .where(
          and(
            eq(expense.shortcode, tipCode),
            eq(expense.purchaseId, ids.purchase),
            notDeleted(expense),
            or(
              exists(
                q
                  .select({ id: expenseAttribution.id })
                  .from(expenseAttribution)
                  .where(
                    and(
                      eq(expenseAttribution.expenseId, expense.id),
                      notDeleted(expenseAttribution),
                    ),
                  ),
              ),
              exists(
                q
                  .select({ id: ledgerSourceClaim.id })
                  .from(ledgerSourceClaim)
                  .where(
                    and(
                      eq(ledgerSourceClaim.expenseId, expense.id),
                      notDeleted(ledgerSourceClaim),
                    ),
                  ),
              ),
            ),
          ),
        );
      if (tipWithDependencies)
        return constraintViolation(
          "The generated tip has attributions or source claims added after the revision. Review them before undoing.",
        );
    }
    const sourceChanges =
      receipt.sourceDecisionsV2 ??
      (await legacySourceDecisionChanges(database, receipt, latest.id));
    if (sourceChanges.length) {
      const current = await currentSourceDecisions(database, sourceChanges);
      if (
        sourceChanges.some(
          (change) =>
            current.get(sourceSlotKey(change))?.id !== change.writtenId,
        )
      )
        return sourceChanged();
      const liveObservations = await getDb(database)
        .select({ id: sourceTransactionRecord.id })
        .from(sourceTransactionRecord)
        .where(
          and(
            eq(sourceTransactionRecord.eventId, ids.occurrence),
            inArray(sourceTransactionRecord.id, [
              receipt.pendingObservationUuid as SourceTransactionRecordId,
              receipt.postedObservationUuid as SourceTransactionRecordId,
            ]),
            notDeleted(sourceTransactionRecord),
          ),
        );
      if (liveObservations.length !== 2) return sourceChanged();
    }
    const tx = (await readLiveTransaction(database, transactionUuid))!;
    const restoredAmount = minorToMoney(BigInt(receipt.originalMinor));
    await updateFinancialTransaction(
      database,
      input.transactionId,
      {
        amount: restoredAmount,
        ...(tx.status === receipt.before.status
          ? {}
          : {
              status: z
                .enum(["pending", "posted"])
                .parse(receipt.before.status),
            }),
        ...(tx.postedDate === receipt.before.postedDate
          ? {}
          : { postedDate: receipt.before.postedDate }),
      },
      actor,
    );
    const retiredExpenseIds = tipCode ? [tipCode] : [];
    if (retiredExpenseIds.length)
      await deleteExpenses(database, retiredExpenseIds, actor);

    if (sourceChanges.length)
      await getDb(database)
        .insert(decision)
        .values(
          sourceChanges.map((change) => ({
            channel: "assignment" as const,
            kind: change.previous?.kind ?? "none",
            subject: change.subject,
            slot: change.slot,
            field: change.slot,
            value: change.previous?.value ?? null,
            other: null,
            ...actorColumns(actor),
          })),
        );
    const [owner] = await getDb(database)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, ids.occurrence))
      .limit(1);
    if (
      owner &&
      (owner.reviewState !== receipt.before.reviewState ||
        owner.currentObservationId !== receipt.before.currentObservationId)
    ) {
      const restoredHead = receipt.before.currentObservationId;
      await getDb(database)
        .update(sourceTransactionRecord)
        .set({
          // SAFETY: the receipt recorded this occurrence's own prior head id.
          currentObservationId:
            restoredHead as typeof owner.currentObservationId,
          reviewState: z
            .enum(["ready", "revision_order_unknown"])
            .parse(receipt.before.reviewState),
          version: owner.version + 1,
        })
        .where(eq(sourceTransactionRecord.id, owner.id));
    }
    if (receipt.before.bookingExpenseFingerprintCurrent)
      await getDb(database)
        .update(financialTransaction)
        .set({
          bookingExpenseFingerprint: digestValue(
            await loadFinancialBookingLineage(database, input.transactionId),
          ),
        })
        .where(eq(financialTransaction.id, transactionUuid));

    const result = financialAmountRevisionUndoResult.parse({
      revision: receipt.revisionId,
      transactionId: input.transactionId,
      restoredAmount,
      retiredExpenseIds,
      replayed: false,
    });
    await getDb(database)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "none",
        subject: revisionSubject(transactionUuid),
        slot: REVISION_FIELD,
        field: REVISION_FIELD,
        value: { revisionId: receipt.revisionId, undone: true, result },
        other: null,
        ...actorColumns(actor),
      });
    return result;
  });
}
