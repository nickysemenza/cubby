import { auditEntitySchema } from "@cubby/schemas/audit";
import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  parseEntityId,
  runEntityId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  resolveRunFindingInput,
  resolveRunFindingOut,
  type ResolveRunFindingInput,
} from "@cubby/schemas/problems";
import {
  runFindingEntity,
  storedImportFix,
  type ProposedImportFix,
  type RunFindingRoutingKind,
} from "@cubby/schemas/purchase-import";
import {
  cents,
  wholeCentToMinor,
  nullableWholeCentToMinor,
} from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import {
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import { isEqual } from "es-toolkit";

import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  auditLog,
  inventoryEntry,
  ledgerParty,
  orderMail,
  orderMailEvent,
  product,
  purchase,
  runFinding,
} from "~/server/db/schema";
import { validateExpenseInheritance } from "~/server/domains/expense/repo/expense-inheritance";
import { validateProductPolicy } from "~/server/domains/expense/repo/inheritance-validation";
import { insertPurchaseEventRows } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { receivableProductIds } from "~/server/domains/inventory/repo/stock-tracking";
import { decideLineWrite } from "~/server/domains/purchase-import/policy/import-lines";
import { replacementLineFields } from "~/server/domains/purchase-import/policy/replacement-lines";
import { findingHasExpired } from "~/server/domains/run/repo/finding-expiry";
import {
  updateRunFinding,
  publishRunFinding,
  resolveRunFindingRow,
  settleMissingProductFindings,
  runFindingColumns,
  runFindingStatus,
  runFindingStatusSql,
} from "~/server/domains/run/repo/run-finding";
import { assertClassificationPolicies } from "~/server/domains/spending-category/repo/classification-field-policy";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  aggregateReplacementApprovalFingerprint,
  loadAggregateReplacementSnapshot,
  redistributeReplacementAttributions,
} from "./aggregate-replacement";
import {
  importRunAuditReceiptSql,
  purchaseAuditTargetSql,
} from "./audit-batch";
import {
  commitSourceOrderReconciliation,
  reviewResolution,
} from "./reconciliation";
import { lockPartySettlement } from "./settlement-lock";
import { existingExpenses, lineProductResolver } from "./writer";
import { receiptProductQuantity } from "./writer-plan";

/**
 * Refund Expenses of this amount already on the Purchase, and refund mails
 * for the order and amount.
 *
 * Equal partial refunds on one order are distinct money, so "an Expense of
 * this amount already exists" cannot mean "already booked". Each distinct
 * refund mail is one refund; a booked Expense of the amount (from an applied
 * finding, order history, or a human) covers one of them. Mails are counted
 * by content, so a resent copy stays one refund. A vendor's "refund
 * initiated" and "refund issued" mails still count as two: the mail alone
 * cannot tell them from two equal refunds, so the finding says so and the
 * reviewer decides.
 */
async function refundTally(
  executor: DrizzleClient | DrizzleTransaction,
  input: { purchaseId: string; ledgerPartyId: string; amount: number },
): Promise<{ booked: number; evidenced: number }> {
  const refundCents = cents(Math.abs(input.amount));
  const purchaseId = parseEntityId("purchase", input.purchaseId);
  // Sequential: a transaction handle runs one statement at a time.
  const [booked] = await executor
    .select({ count: count() })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.economicRole, "vendor"),
        sql`${expense.cost} = ${-refundCents}`,
        notDeleted(expense),
      ),
    );
  const [evidenced] = await executor
    .select({
      count: sql<number>`count(distinct ${orderMail.rawChecksum})::int`,
    })
    .from(orderMailEvent)
    .innerJoin(orderMail, eq(orderMail.id, orderMailEvent.orderMailId))
    .innerJoin(
      purchase,
      and(
        eq(purchase.vendorId, orderMail.vendorId),
        eq(purchase.orderId, orderMailEvent.orderId),
      ),
    )
    .where(
      and(
        eq(purchase.id, purchaseId),
        eq(
          orderMail.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(orderMailEvent.event, "refunded"),
        sql`round(abs(${orderMailEvent.amount}) * 100) = ${refundCents}`,
      ),
    );
  return { booked: booked?.count ?? 0, evidenced: evidenced?.count ?? 0 };
}

/** Whether another refund Expense of this amount belongs on the Purchase. */
async function refundStillUnbooked(
  executor: DrizzleClient | DrizzleTransaction,
  input: { purchaseId: string; ledgerPartyId: string; amount: number },
): Promise<boolean> {
  const { booked, evidenced } = await refundTally(executor, input);
  // A refund finding without mail evidence still stands for one refund.
  return booked < Math.max(evidenced, 1);
}

const assertFixTargetsFinding = (
  finding: {
    entityKind: string;
    entityId: string;
  },
  fix: ProposedImportFix,
) => {
  const targetMatches =
    fix.kind === "relink_product"
      ? finding.entityKind === "expense" && finding.entityId === fix.expenseId
      : finding.entityKind === "purchase" &&
        finding.entityId === fix.purchaseId;
  if (!targetMatches) {
    throw new Error(
      "The proposed fix no longer targets the finding's original record.",
    );
  }
};

const assertRunProvenance = async (
  tx: DrizzleTransaction,
  finding: {
    runId: RunId | null;
    entityKind: string;
    entityId: string;
  },
) => {
  if (!finding.runId) return;
  const auditEntity = auditEntitySchema.parse(finding.entityKind);
  const runId = runEntityId.parse(finding.runId);
  const target =
    auditEntity === "purchase"
      ? purchaseAuditTargetSql(
          sql`${finding.entityId}::uuid`,
          sql`${auditLog.entityKind}`,
          sql`${auditLog.entityId}`,
        )
      : and(
          eq(auditLog.entityKind, auditEntity),
          eq(auditLog.entityId, finding.entityId),
        );
  const receipts = importRunAuditReceiptSql(
    sql`SELECT ${runId}::uuid`,
    sql`${auditLog.id}`,
  );
  // Receipts preserve Run authority when the kernel publishes under the system actor.
  const [mutation] = await tx
    .select({ createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(and(target, or(eq(auditLog.runId, runId), receipts)))
    .orderBy(desc(auditLog.createdAt))
    .limit(1);
  if (!mutation) {
    throw new Error(
      "The import run did not write this finding's target; refusing a stale automated fix.",
    );
  }
  const [laterHumanWrite] = await tx
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        target,
        gt(auditLog.createdAt, mutation.createdAt),
        or(isNull(auditLog.runId), ne(auditLog.runId, runId)),
        not(receipts),
      ),
    )
    .limit(1);
  if (laterHumanWrite) {
    throw new Error(
      "This record was edited after the import; refusing a stale automated fix.",
    );
  }
};

async function applyFix(
  tx: DrizzleTransaction,
  fix: Exclude<
    ProposedImportFix,
    {
      kind:
        | "validation_corrections"
        | "research_field_correction"
        | "vendor_capture_profile";
    }
  >,
  actor: ActorContext,
  ledgerPartyId: string,
  runId: RunId | null,
) {
  if (fix.kind === "reconcile_source_order") {
    await commitSourceOrderReconciliation(
      tx,
      fix,
      actor,
      parseEntityId("ledgerParty", ledgerPartyId),
    );
    return;
  }
  if (fix.kind === "receive_purchase") {
    throw new Error(
      "Receiving stays interactive. Open the Purchase and use its existing receive flow.",
    );
  }
  if (fix.kind === "relink_product") {
    const expenseId = parseEntityId("expense", fix.expenseId);
    const productId = parseEntityId("product", fix.productId);
    const [targetProduct] = await tx
      .select({ id: product.id })
      .from(product)
      .where(and(eq(product.id, productId), notDeleted(product)))
      .limit(1);
    if (!targetProduct)
      throw new Error("The proposed Product no longer exists.");
    const [updated] = await updatePurchaseEventWhere(
      tx,
      "expense",
      { productId, updatedAt: new Date() },
      and(
        eq(expense.id, expenseId),
        isNull(expense.productId),
        notDeleted(expense),
      ),
      actor,
    );
    if (!updated) throw new Error("The proposed Expense no longer exists.");
    await validateProductPolicy(tx, { expenseIds: [expenseId] });
    if (actor.channel !== "system")
      await settleMissingProductFindings(tx, {
        expenseId,
        actorUserId: actor.userId,
        ledgerPartyId: parseEntityId("ledgerParty", ledgerPartyId),
        metadata: { kind: "finding_product_identity" },
      });
    await logAuditEntries(tx, actor, [
      {
        entityKind: "expense",
        entityId: expenseId,
        action: "update",
        changes: { productId: { from: null, to: productId } },
      },
    ]);
    return;
  }

  const purchaseId = parseEntityId("purchase", fix.purchaseId);
  const [targetPurchase] = await tx
    .select({
      id: purchase.id,
      date: purchase.date,
      displayLabel: purchase.displayLabel,
      vendorId: purchase.vendorId,
    })
    .from(purchase)
    .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)))
    .limit(1)
    .for("update");
  if (!targetPurchase)
    throw new Error("The proposed Purchase no longer exists.");

  if (fix.kind === "create_refund") {
    if (
      !(await refundStillUnbooked(tx, {
        purchaseId,
        ledgerPartyId,
        amount: fix.amount,
      }))
    )
      return;
    const row = await createPurchaseEventRecord(
      tx,
      "expense",
      {
        purchaseId,
        name: fix.title,
        cost: wholeCentToMinor(fix.amount),
        date: targetPurchase.date,
        lineKind: "principal",
        lineBasis: "item_line",
        costType: "materials",
        trade: null,
      },
      actor,
      { basis: "decision", supplemental: true },
    );
    await validateExpenseInheritance(tx, row);
    await logAuditEntries(tx, actor, [
      { entityKind: "expense", entityId: row.id, action: "create" },
    ]);
    return;
  }

  await applyAggregateReplacement(tx, fix, actor, targetPurchase, {
    ledgerPartyId: parseEntityId("ledgerParty", ledgerPartyId),
    runId,
  });
}

async function applyAggregateReplacement(
  tx: DrizzleTransaction,
  fix: Extract<ProposedImportFix, { kind: "replace_aggregate_line" }>,
  actor: ActorContext,
  targetPurchase: Pick<
    typeof purchase.$inferSelect,
    "id" | "date" | "displayLabel" | "vendorId"
  >,
  source: { ledgerPartyId: LedgerPartyId; runId: RunId | null },
) {
  const purchaseId = targetPurchase.id;
  if (fix.lines.length === 0)
    throw new Error("The proposed replacement has no lines.");
  if (
    !fix.reviewSnapshot ||
    !fix.reviewedLineIdentities ||
    !fix.reviewedLineAttributions
  )
    throw new Error(
      "This replacement needs a fresh receipt preview before approval.",
    );
  const current = await existingExpenses(tx, purchaseId);
  const decision = decideLineWrite(current, fix.lines);
  if (decision.kind !== "review_aggregate")
    throw new Error(
      "The Purchase changed after this preview; prepare the receipt again.",
    );
  const preview = await loadAggregateReplacementSnapshot(
    tx,
    purchaseId,
    decision.aggregate.id,
  );
  if (preview.snapshot.expenseCode !== fix.reviewSnapshot.expenseCode)
    throw new Error(
      "The Purchase changed after this preview; prepare the receipt again.",
    );
  const allocations = await redistributeReplacementAttributions(
    preview.allocations,
    fix.lines,
  );
  if (
    (await aggregateReplacementApprovalFingerprint(
      preview.snapshot.fingerprint,
      fix.lines,
      fix.reviewedLineIdentities,
      allocations,
    )) !== fix.reviewSnapshot.fingerprint ||
    !isEqual(allocations, fix.reviewedLineAttributions) ||
    fix.reviewedLineIdentities.length !== fix.lines.length
  )
    throw new Error(
      "The booking or its attribution changed after this preview; prepare the receipt again.",
    );
  const aggregate = preview.row;
  const audit = [];
  const { reviewedLineIdentities } = fix;
  const products = lineProductResolver(
    tx,
    targetPurchase.vendorId,
    fix.lines.map((line, lineIndex) => ({
      line,
      decision: reviewedLineIdentities[lineIndex]!,
    })),
    { actor },
  );
  for (const [lineIndex, line] of fix.lines.entries()) {
    const identity = fix.reviewedLineIdentities[lineIndex]!;
    const productId = await products.resolve(line, identity);
    const quantity = receiptProductQuantity(productId, line, identity);
    const { costMinor, ...fields } = replacementLineFields({
      aggregate,
      title: line.title,
      seller: line.seller,
      costMinor: nullableWholeCentToMinor(line.amount),
      lineKind: identity.lineKind,
    });
    assertClassificationPolicies("expense", { ...fields, productId });
    const row = await createPurchaseEventRecord(tx, "expense", {
      ...fields,
      cost: costMinor,
      purchaseId,
      productId,
      productQuantity: quantity,
    });
    const lineAllocations = allocations.filter(
      (allocation) => allocation.lineIndex === lineIndex,
    );
    if (lineAllocations.length)
      await insertPurchaseEventRows(
        tx,
        "ExpenseAttribution",
        lineAllocations.map((allocation) => ({
          expenseId: row.id,
          role: allocation.role,
          ledgerPartyId: allocation.partyId
            ? parseEntityId("ledgerParty", allocation.partyId)
            : null,
          weight: allocation.weight,
        })),
      );
    await validateExpenseInheritance(tx, row);
    // Goods left unresolved keep their finding, as the writer files it, so
    // a later delivery still asks to receive them.
    if (identity.lineKind === "principal" && identity.unresolvedReason)
      await publishRunFinding(tx, {
        runId: source.runId,
        ledgerPartyId: source.ledgerPartyId,
        entityKind: "purchase",
        entityId: purchaseId,
        kind: "product_unresolved",
        summary: `Product resolution is required for “${line.title}”: ${identity.unresolvedReason}`,
        proposedFix: null,
        evidenceFingerprint: `replacement:${row.id}`,
      });
    audit.push({
      entityKind: "expense" as const,
      entityId: row.id,
      action: "create" as const,
      changes: { supersedesExpense: { from: aggregate.id, to: row.id } },
    });
  }
  await products.flush();
  await validateProductPolicy(tx, { purchaseId });
  const removed = await tx
    .update(expense)
    .set({ deletedAt: new Date() })
    .where(eq(expense.id, aggregate.id))
    .returning();
  await cascadeRemoval(tx, {
    entity: "expense",
    ids: [aggregate.id],
    audit: { into: audit },
    removed: removed.map((row) => ({ ...row, deletedAt: null })),
  });
  await logAuditEntries(tx, actor, audit);
  await updatePurchaseEventWhere(
    tx,
    "purchase",
    { displayLabel: targetPurchase.displayLabel ?? aggregate.name },
    and(eq(purchase.id, purchaseId), isNull(purchase.deletedAt)),
    actor,
  );
}

async function lockFindingSettlement(
  tx: DrizzleTransaction,
  id: string,
  actor: ActorContext,
) {
  const [owner] = await tx
    .select({ ledgerPartyId: runFindingColumns.ledgerPartyId })
    .from(runFinding)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, runFindingColumns.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(eq(runFindingColumns.id, id));
  if (!owner) throw new Error("Import finding not found for this member.");
  await lockPartySettlement(
    tx,
    parseEntityId("ledgerParty", owner.ledgerPartyId),
  );
}

/** Owner eligibility stays stable without blocking another Product writer's Finding FK. */
async function assertFindingOwner(
  tx: DrizzleTransaction,
  actor: ActorContext,
  ownerId: typeof ledgerParty.$inferSelect.id,
) {
  const [owner] = await tx
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, ownerId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .for("share");
  if (!owner) throw new Error("Import finding owner changed for this member.");
}

export async function resolveRunFinding(
  db: Database,
  rawInput: ResolveRunFindingInput,
  actor: ActorContext,
) {
  const input = resolveRunFindingInput.parse(rawInput);
  const question = input.action === "ask_member" ? input.question : undefined;
  if (input.action === "ask_member" && !question)
    throw createAppError(
      "REQUIRED_FIELD_MISSING",
      "ask_member needs the one question the member must answer.",
    );
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    await lockFindingSettlement(tx, input.id, actor);
    const [finding] = await tx
      .select({
        id: runFindingColumns.id,
        status: runFindingColumns.status,
        storedStatus: runFinding.status,
        expiresAt: runFindingColumns.expiresAt,
        proposedFix: runFindingColumns.proposedFix,
        runId: runFindingColumns.runId,
        ledgerPartyId: runFindingColumns.ledgerPartyId,
        entityKind: runFindingColumns.entityKind,
        entityId: runFindingColumns.entityId,
      })
      .from(runFinding)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, runFinding.ledgerPartyId),
          eq(ledgerParty.userId, actor.userId),
          notDeleted(ledgerParty),
        ),
      )
      .where(eq(runFinding.id, input.id))
      .limit(1)
      .for("update", { of: runFinding });
    if (!finding) throw new Error("Import finding not found for this member.");
    await assertFindingOwner(tx, actor, finding.ledgerPartyId);
    const historical = storedImportFix.parse(finding.proposedFix);
    if (
      input.action === "dismiss" &&
      historical?.kind === "reconcile_source_order" &&
      historical.retainedPreparation
    ) {
      const basis = historical.retainedPreparation.evidenceFingerprint;
      if (basis !== input.reviewedFingerprint)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "Review the current order lines before keeping the recorded Expenses.",
        );
      if (finding.storedStatus === "rejected")
        return resolveRunFindingOut.parse({
          id: finding.id,
          status: finding.status,
        });
      const {
        loadSourceReconciliationState,
        historicalDiscrepancyFingerprint,
      } = await import("./reconciliation-state");
      const state = await loadSourceReconciliationState(
        tx,
        historical,
        parseEntityId("ledgerParty", finding.ledgerPartyId),
        undefined,
        undefined,
        actor,
      );
      if ((await historicalDiscrepancyFingerprint(state)) !== basis)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "The recorded Expenses or source evidence changed.",
        );
    }
    if (finding.status !== runFindingStatus.enum.open) {
      const fix = storedImportFix.parse(finding.proposedFix);
      if (
        finding.status === runFindingStatus.enum.applied &&
        input.action === "apply" &&
        fix?.kind === "reconcile_source_order" &&
        fix.review &&
        input.reviewedFingerprint === fix.reviewedFingerprint
      )
        return resolveRunFindingOut.parse({
          id: finding.id,
          status: finding.status,
        });
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_STALE",
        "This import finding has already been resolved.",
      );
    }
    if (input.action === "apply") {
      if (findingHasExpired(finding.expiresAt))
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "This import finding has expired. Review fresh source evidence before applying a fix.",
        );
      const fix = storedImportFix.parse(finding.proposedFix);
      if (fix?.kind === "reconcile_source_order" && fix.retainedPreparation) {
        if (!input.reviewedReplacement)
          throw createAppError(
            "PURCHASE_IMPORT_REVIEW_STALE",
            "Submit the replacement lines shown in the preview.",
          );
        const {
          loadSourceReconciliationState,
          historicalDiscrepancyFingerprint,
        } = await import("./reconciliation-state");
        const state = await loadSourceReconciliationState(
          tx,
          fix,
          parseEntityId("ledgerParty", finding.ledgerPartyId),
          input.reviewedReplacement,
          false,
          actor,
        );
        if (
          (await historicalDiscrepancyFingerprint(state)) !==
          fix.retainedPreparation.evidenceFingerprint
        )
          throw createAppError(
            "PURCHASE_IMPORT_REVIEW_STALE",
            "The recorded Expenses or source evidence changed.",
          );
        const review = await reviewResolution(
          tx,
          state,
          fix,
          input.reviewedReplacement,
        );
        if (review.reviewedFingerprint !== input.reviewedFingerprint)
          throw createAppError(
            "PURCHASE_IMPORT_REVIEW_STALE",
            "The replacement preview changed.",
          );
        fix.review = review;
        fix.reviewedFingerprint = review.reviewedFingerprint;
        await updateRunFinding(tx, finding.id, { proposedFix: fix });
      }
      if (!fix) throw new Error("This import finding has no applicable fix.");
      if (
        fix.kind === "replace_aggregate_line" &&
        (!fix.reviewSnapshot ||
          input.reviewedFingerprint !== fix.reviewSnapshot.fingerprint)
      )
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "Review the current replacement preview before applying it.",
        );
      if (
        fix.kind === "reconcile_source_order" &&
        (!fix.review || input.reviewedFingerprint !== fix.reviewedFingerprint)
      )
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "Review the source-order reconciliation before applying it.",
        );
      assertFixTargetsFinding(finding, fix);
      {
        // A refused source wrote no accepted record; its proposal cannot apply.
        if (fix.kind !== "reconcile_source_order")
          await assertRunProvenance(tx, finding);
        await applyFix(tx, fix, actor, finding.ledgerPartyId, finding.runId);
      }
    }
    if (question) {
      // The question replaces the finding; answering it is the member's
      // dismiss once they have acted.
      const filed = await publishRunFinding(tx, {
        runId: finding.runId,
        ledgerPartyId: finding.ledgerPartyId,
        entityKind: runFindingEntity.parse(finding.entityKind),
        entityId: finding.entityId,
        kind: "member_question" satisfies RunFindingRoutingKind,
        summary: question,
        proposedFix: null,
        evidenceFingerprint: await sha256Hex(
          `member-question:${finding.id}:${question}`,
        ),
      });
      await resolveRunFindingRow(tx, finding.id, {
        verdict: "asked_member",
        intent: "history",
        actorUserId: actor.userId,
        metadata: { questionId: filed.id },
        status: "superseded",
      });
      return resolveRunFindingOut.parse({
        id: finding.id,
        status: runFindingStatus.enum.dismissed,
      });
    }
    const applied = input.action === "apply";
    await resolveRunFindingRow(tx, finding.id, {
      verdict: applied ? "correct" : "dismissed",
      intent: applied ? "apply" : "history",
      actorUserId: actor.userId,
      status: applied ? "applied" : "rejected",
    });
    return resolveRunFindingOut.parse({
      id: finding.id,
      status: applied
        ? runFindingStatus.enum.applied
        : runFindingStatus.enum.dismissed,
    });
  });
}

/**
 * Resolve any OPEN "arrived" findings on a Purchase once receiving has caught
 * up, without ever moving inventory itself (that stays interactive — see
 * `applyFix`'s refusal of `receive_purchase` above).
 *
 * Partial-receipt rule: a Purchase can have several product-bearing Expense
 * lines (one per shipment/item), and a member may receive them one at a time.
 * The finding stays open until every receivable Product on a live line — one
 * that is stock-tracked or undecided (ADR 0013) — has at least one live
 * InventoryEntry, so receiving line 1 of 2 does not silently close out line 2.
 * Untracked Products are never received and never hold it open; when every
 * product line has become untracked there is nothing left to receive and it
 * resolves. A Purchase with no product line at all leaves it open rather than
 * resolving vacuously. This is checked fresh on every call rather than cached,
 * so it stays correct regardless of how many partial receives happened first.
 */
const openArrivedFinding = and(
  eq(runFinding.entityKind, "purchase"),
  eq(runFinding.kind, "arrived"),
  sql`${runFindingStatusSql} = ${runFindingStatus.enum.open}`,
);

/** Re-check the open arrival prompts of every Purchase with a line for this Product. */
export async function settleArrivedFindingsForProduct(
  db: Database,
  productId: ProductId,
  actor: ActorContext,
) {
  const purchases = await getDb(db)
    .selectDistinct({ id: runFindingColumns.entityId })
    .from(runFinding)
    .innerJoin(
      expense,
      and(
        eq(expense.purchaseId, runFinding.entityId),
        eq(expense.productId, productId),
        notDeleted(expense),
      ),
    )
    .where(openArrivedFinding);
  for (const { id } of purchases)
    await resolveArrivedFindingsForPurchase(db, { purchaseId: id }, actor);
}

export async function resolveArrivedFindingsForPurchase(
  db: Database,
  input: { purchaseId: string },
  actor: ActorContext,
): Promise<{ resolved: number }> {
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const openFindings = await tx
      .select({ id: runFinding.id })
      .from(runFinding)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, runFinding.ledgerPartyId),
          eq(ledgerParty.userId, actor.userId),
          notDeleted(ledgerParty),
        ),
      )
      .where(and(openArrivedFinding, eq(runFinding.entityId, input.purchaseId)))
      .for("update", { of: runFinding });
    if (openFindings.length === 0) return { resolved: 0 };

    const productLines = await tx
      .select({ productId: expense.productId })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, parseEntityId("purchase", input.purchaseId)),
          isNotNull(expense.productId),
          notDeleted(expense),
        ),
      );
    // No product-bearing line at all: nothing to receive against, so leave
    // the finding open rather than resolving it vacuously.
    if (productLines.length === 0) return { resolved: 0 };
    // Only receivable Products need stock: an untracked one is never
    // received (ADR 0013), so lines that are all untracked resolve.
    const productIds = [
      ...(await receivableProductIds(
        tx,
        productLines.flatMap(({ productId }) => (productId ? [productId] : [])),
        parseEntityId("purchase", input.purchaseId),
      )),
    ];
    const stocked = await tx
      .select({ productId: inventoryEntry.productId })
      .from(inventoryEntry)
      .where(
        and(
          inArray(inventoryEntry.productId, productIds),
          notDeleted(inventoryEntry),
        ),
      );
    const stockedIds = new Set(stocked.map((row) => row.productId));
    const everyLineReceived = productIds.every((id) => stockedIds.has(id));
    if (!everyLineReceived) return { resolved: 0 };

    const ids = openFindings.map((finding) => finding.id);
    // Receiving is the member's act; each prompt records that member as its
    // resolver and closes as the consequence.
    for (const id of ids)
      await resolveRunFindingRow(tx, id, {
        verdict: "correct",
        intent: "apply",
        actorUserId: actor.userId,
        metadata: { kind: "arrival_received" },
        status: "applied",
      });
    return { resolved: ids.length };
  });
}
