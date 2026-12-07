import { auditEntitySchema } from "@cubby/schemas/audit";
import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  parseEntityId,
  runEntityId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  reviewImportEvidenceInput,
  reviewImportEvidenceOut,
  type ReviewImportEvidenceInput,
  storedImportFix,
  type ProposedImportFix,
} from "@cubby/schemas/purchase-import";
import {
  cents,
  wholeCentToMinor,
  nullableWholeCentToMinor,
} from "@cubby/shared";
import {
  and,
  count,
  desc,
  eq,
  gt,
  isNull,
  ne,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import {
  expense,
  auditLog,
  ledgerParty,
  orderMail,
  orderMailEvent,
  product,
  purchase,
} from "~/server/db/schema";
import { validateExpenseInheritance } from "~/server/domains/expense/repo/expense-inheritance";
import { validateProductPolicy } from "~/server/domains/expense/repo/inheritance-validation";
import { insertPurchaseEventRows } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { decideLineWrite } from "~/server/domains/purchase-money/policy/import-lines";
import { replacementLineFields } from "~/server/domains/purchase-money/policy/replacement-lines";
import { receiptProductQuantity } from "~/server/domains/purchase-money/repo/writer-plan";
import { answerImportReview } from "~/server/domains/run/repo/import-review-gaps";
import { importReviewHistory as runFinding } from "~/server/domains/run/repo/import-review-read";
import {
  findingHasExpired,
  importReviewColumns,
  importReviewStatus,
} from "~/server/domains/run/repo/import-review-read";
import { assertClassificationPolicies } from "~/server/domains/spending-category/repo/classification-field-policy";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  assertAllocationInvariance,
  loadAggregateReplacementSnapshot,
  redistributeReplacementAttributions,
} from "./aggregate-replacement";
import { commitSourceOrderReconciliation } from "./reconciliation";
import { lockFindingSettlement } from "./reconciliation-state";
import { existingExpenses, lineProductResolver } from "./writer";

/** A completed command's actual insert receipts, independent of publication channel. */
const importRunAuditReceiptSql = (
  runIds: SQL,
  auditId: SQL,
): SQL => sql`EXISTS (
  SELECT 1 FROM "RunOperation" operation WHERE operation."runId" IN (${runIds})
    AND operation.kind=${"commit_purchase_import"} AND operation.state=${"completed"}
    AND operation.result->'auditIds' ? ${auditId}::text
)`;

/** A Purchase's financial graph includes its separately audited item records. */
const purchaseAuditTargetSql = (
  id: SQL,
  kind: SQL,
  entityId: SQL,
): SQL => sql`/* includes-deleted: Removed items retain their Purchase audit history. */ (
  (${kind}=${"purchase"} AND ${entityId}=${id}) OR
  (${kind}=${"expense"} AND EXISTS (SELECT 1 FROM "Expense" item
    WHERE item.id=${entityId} AND item."purchaseId"=${id}))
)`;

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
        | "vendor_capture_profile"
        | "reconcile_source_order";
    }
  >,
  actor: ActorContext,
  ledgerPartyId: string,
) {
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

  await applyAggregateReplacement(tx, fix, actor, targetPurchase);
}

async function applyAggregateReplacement(
  tx: DrizzleTransaction,
  fix: Extract<ProposedImportFix, { kind: "replace_aggregate_line" }>,
  actor: ActorContext,
  targetPurchase: Pick<
    typeof purchase.$inferSelect,
    "id" | "date" | "displayLabel" | "vendorId"
  >,
) {
  const purchaseId = targetPurchase.id;
  if (fix.lines.length === 0)
    throw new Error("The proposed replacement has no lines.");
  const current = await existingExpenses(tx, purchaseId);
  const decision = decideLineWrite(current, fix.lines);
  if (decision.kind !== "review_aggregate")
    throw new Error(
      "The Purchase no longer has a single matching aggregate Expense to replace.",
    );
  const preview = await loadAggregateReplacementSnapshot(
    tx,
    purchaseId,
    decision.aggregate.id,
  );
  const allocations = await redistributeReplacementAttributions(
    preview.allocations,
    fix.lines,
  );
  if (preview.row.cost === null)
    throw new Error("The replaced aggregate Expense has no recorded cost.");
  const expectedTotalCents = wholeCentToMinor(preview.row.cost);
  const linesTotalCents = fix.lines.reduce(
    (sum, line) => sum + (nullableWholeCentToMinor(line.amount) ?? 0n),
    0n,
  );
  if (linesTotalCents !== expectedTotalCents)
    throw new Error(
      "The replacement lines do not equal the replaced aggregate Expense to the cent.",
    );
  assertAllocationInvariance({
    original: preview.allocations.map((row) => ({
      role: row.role,
      partyKey: row.ledgerPartyId ?? "~unattributed",
      cents: row.cents,
    })),
    redistributed: allocations.map((row) => ({
      role: row.role,
      partyKey: row.partyId ?? "~unattributed",
      cents: wholeCentToMinor(row.amount),
    })),
    expectedTotalCents,
  });
  const aggregate = preview.row;
  const audit = [];
  if (
    fix.reviewedLineIdentities &&
    fix.reviewedLineIdentities.length !== fix.lines.length
  )
    throw new Error(
      "The reviewed line identities do not match the replacement lines.",
    );
  const entries = fix.lines.map((line, lineIndex) => {
    const identity = fix.reviewedLineIdentities?.[lineIndex] ?? {
      lineKind: line.lineKind,
      productId: null,
      promote: false,
      newProduct: null,
      reversalKind: null,
      expenseOnly: false,
      variantDoubt: false,
      unresolvedReason: null,
      probability: 1,
      kitKind: "single" as const,
      distinctFrom: [],
    };
    const decision = identity.productId
      ? { ...identity, reviewedExisting: { retainedMatch: false } }
      : identity;
    return { line, decision };
  });
  const products = lineProductResolver(tx, targetPurchase.vendorId, entries, {
    actor,
  });
  for (const [lineIndex, { line, decision: identity }] of entries.entries()) {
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

export async function reviewImportEvidence(
  db: Database,
  rawInput: ReviewImportEvidenceInput,
  actor: ActorContext,
) {
  const input = reviewImportEvidenceInput.parse(rawInput);
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    await lockFindingSettlement(tx, input.id, actor);
    const [finding] = await tx
      .select({
        id: importReviewColumns.id,
        status: importReviewColumns.status,
        storedStatus: runFinding.status,
        expiresAt: importReviewColumns.expiresAt,
        proposedFix: importReviewColumns.proposedFix,
        runId: importReviewColumns.runId,
        ledgerPartyId: importReviewColumns.ledgerPartyId,
        entityKind: importReviewColumns.entityKind,
        entityId: importReviewColumns.entityId,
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
      .limit(1);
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
        return reviewImportEvidenceOut.parse({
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
    if (finding.status !== importReviewStatus.enum.open) {
      const fix = storedImportFix.parse(finding.proposedFix);
      if (
        finding.status === importReviewStatus.enum.applied &&
        input.action === "apply" &&
        fix?.kind === "reconcile_source_order" &&
        fix.review &&
        (!input.reviewedFingerprint ||
          input.reviewedFingerprint === fix.reviewedFingerprint)
      )
        return reviewImportEvidenceOut.parse({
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
      if (!fix) throw new Error("This import finding has no applicable fix.");
      assertFixTargetsFinding(finding, fix);
      if (fix.kind === "reconcile_source_order") {
        if (actor.runId || actor.agentId?.startsWith("pi:"))
          throw new Error(
            "Replacing recorded order lines requires a household member.",
          );
        await commitSourceOrderReconciliation(
          tx,
          fix,
          actor,
          parseEntityId("ledgerParty", finding.ledgerPartyId),
          input,
        );
      } else {
        await assertRunProvenance(tx, finding);
        await applyFix(tx, fix, actor, finding.ledgerPartyId);
      }
    }
    const applied = input.action === "apply";
    await answerImportReview(tx, finding.id, {
      verdict: applied ? "correct" : "dismissed",
      intent: applied ? "apply" : "history",
      actorUserId: actor.userId,
      ...(actor.runId && { authority: "automatic" as const }),
      status: applied ? "applied" : "rejected",
    });
    if (
      historical?.kind === "reconcile_source_order" &&
      historical.retainedPreparation
    ) {
      const { refreshPurchaseReviews } =
        await import("./reconciliation-publication");
      await refreshPurchaseReviews(
        tx,
        finding.ledgerPartyId,
        finding.entityId,
        actor,
      );
    }
    return reviewImportEvidenceOut.parse({
      id: finding.id,
      status: applied
        ? importReviewStatus.enum.applied
        : importReviewStatus.enum.dismissed,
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
/** Record satisfied arrivals for Purchases with a line for this Product. */
async function settleArrivedFindingsForProduct(
  db: Database,
  productId: ProductId,
  actor: ActorContext,
) {
  const purchases = await getDb(db)
    .selectDistinct({ id: importReviewColumns.entityId })
    .from(runFinding)
    .innerJoin(
      expense,
      and(
        eq(expense.purchaseId, runFinding.entityId),
        eq(expense.productId, productId),
        notDeleted(expense),
      ),
    )
    .where(eq(runFinding.arrivalSatisfied, true));
  for (const { id } of purchases)
    await resolveArrivedFindingsForPurchase(db, { purchaseId: id }, actor);
}

/**
 * Applied field Answers that can settle these findings, keyed by
 * `entity.field`. A Product's category can make it not stock-tracked
 * (ADR 0013), which settles an import's open arrival finding; the check runs
 * fresh, so an unchanged category is a no-op.
 */
export const findingFieldAnswerEffects = {
  "product.categoryId": (db, recordId, actor) =>
    settleArrivedFindingsForProduct(
      db,
      parseEntityId("product", recordId),
      actor,
    ),
} satisfies Record<
  string,
  (db: Database, recordId: string, actor: ActorContext) => Promise<void>
>;

export async function resolveArrivedFindingsForPurchase(
  db: Database,
  input: { purchaseId: string },
  actor: ActorContext,
): Promise<{ resolved: number }> {
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const satisfied = await tx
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
      .where(
        and(
          eq(runFinding.arrivalSatisfied, true),
          eq(runFinding.entityId, input.purchaseId),
        ),
      );
    if (satisfied.length === 0) return { resolved: 0 };

    const ids = satisfied.map((finding) => finding.id);
    const scoped = piPublicationCheck();
    if (actor.agentId?.startsWith("pi:") && !scoped)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The Run has no approved finding assignment.",
      );
    await scoped?.(
      [],
      ids.map((id) => `finding:${id}`),
    );
    const automatic = actor.agentId?.startsWith("pi:") && actor.runId;
    for (const id of ids)
      await answerImportReview(tx, id, {
        verdict: "correct",
        intent: "apply",
        actorUserId: automatic ? null : actor.userId,
        ...(automatic && { authority: "automatic" as const }),
        metadata: automatic
          ? {
              kind: "arrival_received",
              runId: automatic,
              agentId: actor.agentId!,
            }
          : { kind: "arrival_received" },
        status: "applied",
      });
    return { resolved: ids.length };
  });
}
