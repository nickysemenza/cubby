import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type ShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  sourceOrderMergeReceipt,
  type ReviewedDocuments,
} from "@cubby/schemas/purchase";
import { tradeSchema } from "@cubby/schemas/task-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import {
  rejectPurchaseEventWhere,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadExpenseAllocations } from "~/domains/household-contribution/server/repo/allocation";
import {
  duplicateSourceOrderReplay,
  duplicateSourceOrderRefusal,
  pairLines,
  pairReviewedLines,
  type Line,
} from "~/domains/purchase-money/server/policy/duplicate-source-order";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  orderEventKey,
  orderSourceHeadField,
} from "~/domains/purchase-money/server/policy/payment-keys";
import {
  acceptedOrdersBoundTo,
  acceptedOrderLinesSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import {
  readFoldLineClaims,
  readFoldLines,
  readFoldLineShares,
} from "~/domains/purchase/server/repo/booking-fold-lines";
import {
  assertFoldResult,
  foldResultRefusal,
  verifyFoldBindings,
} from "~/domains/purchase/server/repo/purchase-fold-evidence";
import type { Database } from "~/server/db";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  auditLog,
  email,
  expense,
  purchase,
  financialTransactionAllocation,
  financialTransaction,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { resolveEntityIdentity } from "~/server/entity-kernel/repo/entity-identity";
import { AppError, createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";

type DirectDecisionRow = {
  channel: "assignment" | "identity";
  kind: "set" | "same";
  subject: string;
  field: string;
  value?: typeof decision.$inferInsert.value;
};

async function readLines(
  database: Database,
  purchaseId: PurchaseId,
  lock: boolean,
): Promise<Line[]> {
  const tx = repositoryQueries(database);
  const rows = await readFoldLines(tx, [purchaseId], { lock });
  const expenseIds = rows.map((row) => row.id);
  const recorded = groupBy(
    await readFoldLineShares(tx, expenseIds),
    (row) => row.expenseId,
  );
  const attributions = groupBy(
    expenseIds.length
      ? await loadExpenseAllocations(database, {
          expenseIds,
          includeFuture: true,
        })
      : [],
    (row) => row.expenseId,
  );
  return rows.map((row) => ({
    id: row.id,
    shortcode: row.shortcode,
    title: row.name,
    amountMinor: row.cost,
    economicRole: row.economicRole,
    lineKind: row.lineKind,
    productId: row.productId,
    projectId: row.projectId,
    productQuantity: row.productQuantity,
    ...(row.productQuantityUnit
      ? { productQuantityUnit: row.productQuantityUnit }
      : {}),
    unpaidFallback: (attributions[row.id] ?? []).every(
      (item) =>
        item.basis === "unknown" ||
        item.basis === "derived_from_purchaser" ||
        item.basis === "assumed_solo_purchaser" ||
        item.basis === "assumed_household",
    ),
    paymentDerived: (attributions[row.id] ?? []).some(
      (item) => item.role === "funder" && item.basis === "derived_from_payment",
    ),
    parties: JSON.stringify(
      (attributions[row.id] ?? [])
        .map((item) => [item.role, item.ledgerPartyId])
        .sort((a, b) => String(a).localeCompare(String(b))),
    ),
    effectiveAttribution: JSON.stringify(
      (attributions[row.id] ?? [])
        .map(
          (item) =>
            [item.role, item.ledgerPartyId, item.cents.toString()] as const,
        )
        .sort(
          (a, b) =>
            a[0].localeCompare(b[0]) ||
            String(a[1]).localeCompare(String(b[1])) ||
            a[2].localeCompare(b[2]),
        ),
    ),
    attribution: JSON.stringify(
      (recorded[row.id] ?? [])
        .map((item) => [item.role, item.ledgerPartyId, item.weight] as const)
        .sort(
          (a, b) =>
            a[0].localeCompare(b[0]) ||
            String(a[1]).localeCompare(String(b[1])) ||
            Number(a[2]) - Number(b[2]),
        ),
    ),
    carried: {
      bookingTransactionCode: row.bookingTransactionCode,
      spendingCategoryId: row.spendingCategoryId,
      trade: row.trade,
    },
  }));
}

function readOrderLineOwners(
  q: RepositoryQueryClient,
  sourceOrderIds: string[],
  purchaseId?: PurchaseId,
) {
  return q.execute<{
    sourceOrderId: string;
    lineIndex: number;
    expenseId: string | null;
  }>(sql`
    SELECT "sourceOrderId", "lineIndex", "expenseId" FROM ${acceptedOrderLinesSql} lines
    WHERE lines."sourceOrderId"=ANY(${textArrayParam(sourceOrderIds)}::uuid[])
    ${purchaseId === undefined ? sql`` : sql`AND lines."purchaseId"=${purchaseId}::uuid`}`);
}

/** Converge proven duplicate line sets without rewriting their source captures. */
export async function mergeDuplicateOrderSources(
  db: Database,
  survivorCode: ShortcodeFor<"purchase">,
  duplicateCode: ShortcodeFor<"purchase">,
  actor: ActorContext,
  foldCharge: (
    tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
    donorId: PurchaseId,
    keeperId: PurchaseId,
    actor: ActorContext,
  ) => Promise<unknown>,
  review?: ReviewedDocuments,
) {
  return withMoneyLock(db, async (database) => {
    const resolvedFirst = await resolveEntityIdentity(database, survivorCode);
    const first =
      resolvedFirst.state === "live"
        ? {
            entity: resolvedFirst.kind,
            id: resolvedFirst.id,
            shortcode: resolvedFirst.shortcode,
          }
        : resolvedFirst.state === "redirected" &&
            resolvedFirst.canonicalDeletedAt === null
          ? {
              entity: resolvedFirst.kind,
              id: resolvedFirst.canonicalId,
              shortcode: resolvedFirst.canonicalShortcode,
            }
          : null;
    if (first?.entity !== "purchase")
      throw new Error("Review two live Purchases");
    const q = repositoryQueries(database);
    const [identity] = await q
      .select({
        id: entityIdentity.id,
        mergedIntoId: entityIdentity.mergedIntoId,
      })
      .from(entityIdentity)
      .where(
        and(
          eq(entityIdentity.shortcode, duplicateCode),
          eq(entityIdentity.kind, "purchase"),
        ),
      );
    const [receipt] =
      identity?.mergedIntoId === first.id
        ? await q
            .select({ id: auditLog.id })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.entityId, first.id),
                sql`${auditLog.changes}->'convergedSourceOrder'->'to'->>'duplicate'=${identity.id}`,
              ),
            )
            .limit(1)
        : [];
    const replay = duplicateSourceOrderReplay({
      identity: identity ?? null,
      survivorId: first.id,
      survivorCode: first.shortcode,
      duplicateCode: duplicateCode,
      hasReceipt: !!receipt,
    });
    if (replay.kind === "refused")
      throw createAppError(replay.code, replay.reason);
    if (replay.kind === "already_applied")
      return sourceOrderMergeReceipt.parse({
        status: "already_applied",
        survivorPurchaseId: first.shortcode,
        retiredExpenseIds: [],
        movedSourceOrders: 0,
      });
    const survivorId = parseEntityId("purchase", first.id),
      duplicateId = parseEntityId("purchase", replay.identity.id);
    const plan = await planDuplicateSourceOrder(
      database,
      survivorId,
      duplicateId,
      true,
      undefined,
      review,
    );
    if (plan.decisions.length) {
      const actorKind =
        actor.channel === "system"
          ? ("system" as const)
          : actor.agentId
            ? ("agent" as const)
            : ("member" as const);
      await q.insert(decision).values(
        plan.decisions.map((item) => {
          if (item.channel === "identity") {
            const [subject, other] = [item.subject, item.field].sort();
            return {
              channel: "identity" as const,
              kind: "same" as const,
              subject: subject!,
              slot: other!,
              field: null,
              value: null,
              other: other!,
              actorKind,
              actorId: actor.agentId ?? actor.userId,
            };
          }
          return {
            channel: "assignment" as const,
            kind: "set" as const,
            subject: item.subject,
            slot: item.field,
            field: item.field,
            value: item.value ?? null,
            other: null,
            actorKind,
            actorId: actor.agentId ?? actor.userId,
          };
        }),
      );
    }
    for (const { to, carry } of plan.pairs) {
      if (!Object.keys(carry).length) continue;
      await updatePurchaseEventWhere(
        database,
        "expense",
        {
          ...(carry.bookingTransactionCode
            ? { bookingTransactionCode: carry.bookingTransactionCode }
            : {}),
          ...(carry.spendingCategoryId
            ? {
                spendingCategoryId: parseEntityId(
                  "spendingCategory",
                  carry.spendingCategoryId,
                ),
              }
            : {}),
          ...(carry.trade ? { trade: tradeSchema.parse(carry.trade) } : {}),
        },
        eq(expense.id, to.id),
        actor,
      );
    }
    await rejectPurchaseEventWhere(
      database,
      "expense",
      inArray(
        expense.id,
        plan.duplicateLines.map((row) => row.id),
      ),
      actor,
    );
    await withTransaction(database, (tx) =>
      foldCharge(tx, duplicateId, survivorId, actor),
    );
    await verifyDuplicateSourceOrder(database, plan, actor, !!review);
    return sourceOrderMergeReceipt.parse({
      status: "applied",
      survivorPurchaseId: first.shortcode,
      retiredExpenseIds: plan.duplicateLines.map((row) =>
        parseShortcodeFor("expense", row.shortcode),
      ),
      movedSourceOrders: plan.duplicateSources.length,
    });
  });
}

async function recordReviewedSources(
  q: RepositoryQueryClient,
  sources: (typeof import("~/server/db/schema").sourceOrderObservation.$inferSelect)[],
  lineOwners: Awaited<ReturnType<typeof readOrderLineOwners>>,
  survivorId: PurchaseId,
  survivorLines: Line[],
  duplicateLines: Line[],
  paid: boolean,
  decisions: DirectDecisionRow[],
) {
  // A member-session MCP call is audited as an agent. Keep that provenance:
  // record exactly which observations the line review covers instead of
  // treating every assignment by that actor as a member decision.

  const heads = sources.map((capture) => ({
    subject: orderEventKey(capture),
    field: orderSourceHeadField(capture),
    capture,
  }));
  const existing = await q
    .select({ subject: decision.subject, field: decision.field })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        inArray(
          decision.subject,
          heads.flatMap((h) => [h.subject, `purchaseEvent:${h.subject}`]),
        ),
      ),
    );
  for (const { subject, field, capture } of heads) {
    // Never replace a prior revision choice or select between revisions.
    if (
      existing.some(
        (row) =>
          row.field === field &&
          (row.subject === subject ||
            row.subject === `purchaseEvent:${subject}`),
      ) ||
      heads.some(
        (h) =>
          h.subject === subject &&
          h.field === field &&
          h.capture.id !== capture.id,
      )
    )
      continue;
    const lines = capture.extraction.candidate?.lines;
    // Older receipts may have immutable product bindings but no recorded
    // Expense destinations. Only restore a complete, unique paid match.
    const owners = lineOwners.rows.filter(
      (row) => row.sourceOrderId === capture.id,
    );
    if (
      paid &&
      capture.purchaseId === survivorId &&
      lines?.length === survivorLines.length &&
      owners.length === lines.length &&
      owners.every((row) => row.expenseId === null) &&
      !existing.some(
        (row) =>
          (row.subject === subject ||
            row.subject === `purchaseEvent:${subject}`) &&
          row.field?.startsWith("line-record:"),
      )
    ) {
      const matches = owners.map((owner) => {
        const original = lines[owner.lineIndex];
        const binding = capture.productBindings.find(
          (b) => b.lineIndex === owner.lineIndex,
        );
        if (!original || original.amount === null || !binding) return null;
        const amount = moneyToMinor(original.amount);
        const candidates = survivorLines.filter(
          (line) =>
            line.amountMinor === amount &&
            line.lineKind === original.lineKind &&
            line.productId === binding.productId &&
            (line.lineKind !== "principal" ||
              (line.productId !== null &&
                line.productQuantity === original.quantity)),
        );
        return candidates.length === 1 ? candidates[0]!.id : null;
      });
      if (matches.some((id) => !id) || new Set(matches).size !== owners.length)
        throw createAppError(
          "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
          "The paid receipt lines do not uniquely match the reviewed Expenses.",
        );
      // The decisions below publish these destinations. Verification reads
      // them back under the same lock before the transaction can commit.
      owners.forEach((owner, index) => {
        owner.expenseId = matches[index]!;
      });
    }
    const owned =
      capture.purchaseId === survivorId ? survivorLines : duplicateLines;
    if (
      !lines?.length ||
      !lines.every((_, index) =>
        lineOwners.rows.some(
          (row) =>
            row.sourceOrderId === capture.id &&
            row.lineIndex === index &&
            owned.some((line) => line.id === row.expenseId),
        ),
      )
    )
      continue;
    decisions.push({
      channel: "assignment",
      kind: "set",
      subject,
      field,
      value: { observationId: capture.id, supersedes: [] },
    });
  }
}

/** Shared source matching and rebinding assignments. Preview reads the same facts without locking. */
export async function planDuplicateSourceOrder(
  database: Database,
  survivorId: PurchaseId,
  duplicateId: PurchaseId,
  lock: boolean,
  mergingVendors?: readonly VendorId[],
  review?: ReviewedDocuments,
) {
  const q = repositoryQueries(database);
  const query = q
    .select()
    .from(purchase)
    .where(
      and(
        inArray(purchase.id, [survivorId, duplicateId]),
        notDeleted(purchase),
      ),
    )
    .orderBy(purchase.id);
  const rows = lock ? await query.for("update") : await query;
  const survivor = rows.find((row) => row.id === survivorId),
    duplicate = rows.find((row) => row.id === duplicateId);
  if (!survivor || !duplicate) throw new Error("Review two live Purchases");
  const sources = await q
    .select()
    .from(
      acceptedOrdersBoundTo((id) => inArray(id, [survivorId, duplicateId])),
    );
  const duplicateSources = sources.filter(
    (row) => row.purchaseId === duplicateId,
  );
  const threads = await q
    .select({
      id: email.id,
      party: email.ledgerPartyId,
      mailbox: email.mailboxId,
      thread: email.threadId,
    })
    .from(email)
    .where(
      and(
        inArray(
          email.id,
          sources.flatMap((row) => (row.emailId ? [row.emailId] : [])),
        ),
        isNotNull(email.threadId),
        notDeleted(email),
      ),
    );
  const threadOf = (id: string | null) => {
    const row = threads.find((row) => row.id === id);
    return row ? `${row.party}:${row.mailbox}:${row.thread}` : null;
  };
  const survivorThreads = new Set(
    sources
      .filter((row) => row.purchaseId === survivorId)
      .map((row) => threadOf(row.emailId))
      .filter(Boolean),
  );
  const sharesThread = duplicateSources.some((row) => {
    const thread = threadOf(row.emailId);
    return thread !== null && survivorThreads.has(thread);
  });
  const duplicateLines = await readLines(database, duplicateId, lock),
    survivorLines = await readLines(database, survivorId, lock);
  const claimed = duplicateLines.length
    ? await readFoldLineClaims(
        q,
        duplicateLines.map((row) => row.id),
      )
    : [];
  let paid = false;
  if (review) {
    const [proof] = await q
      .select({ id: email.id })
      .from(email)
      .where(
        and(
          eq(email.shortcode, review.evidence.id),
          eq(email.checksum, review.evidence.expectedChecksum),
          notDeleted(email),
        ),
      )
      .for("share");
    const allocations = await q
      .select({
        purchaseId: financialTransactionAllocation.purchaseId,
        amount: financialTransactionAllocation.amountMinor,
        status: financialTransaction.status,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, [
            survivorId,
            duplicateId,
          ]),
          notDeleted(financialTransactionAllocation),
          notDeleted(financialTransaction),
        ),
      );
    const matchesTotal = (lines: Line[], total: bigint | null) =>
      total !== null &&
      total > 0n &&
      lines.every((line) => line.amountMinor !== null) &&
      lines.reduce((sum, line) => sum + (line.amountMinor ?? 0n), 0n) === total;
    if (
      !proof ||
      !duplicateSources.some((source) => source.emailId === proof.id) ||
      survivor.orderId !== review.keepOrderId ||
      duplicate.orderId !== review.duplicateOrderId ||
      survivor.lifecycleDisposition !== "active" ||
      duplicate.lifecycleDisposition !== "active" ||
      !matchesTotal(survivorLines, survivor.statedTotal) ||
      !matchesTotal(duplicateLines, duplicate.statedTotal) ||
      allocations.some((row) => row.purchaseId === duplicateId)
    )
      throw createAppError(
        "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
        "Review the retained duplicate Email, active orders, totals and settlement again.",
      );
    paid =
      allocations.every((row) => row.status === "posted" && row.amount > 0n) &&
      allocations.reduce((sum, row) => sum + row.amount, 0n) ===
        survivor.statedTotal;
  }
  const refusal = duplicateSourceOrderRefusal({
    reviewedDocuments: !!review,
    survivor,
    duplicate:
      mergingVendors?.includes(duplicate.vendorId) &&
      mergingVendors.includes(survivor.vendorId)
        ? { ...duplicate, vendorId: survivor.vendorId }
        : duplicate,
    survivorOrderKey: survivor.orderId
      ? normalizeOrderKey(survivor.orderId)
      : null,
    duplicateOrderKey: duplicate.orderId
      ? normalizeOrderKey(duplicate.orderId)
      : null,
    sharesThread,
    hasSourceOrder: duplicateSources.length > 0,
    hasClaimedLine: claimed.length > 0,
    duplicateLines,
    survivorLines,
  });
  if (refusal) throw createAppError(refusal.code, refusal.reason);
  const paired = review
    ? pairReviewedLines(review, duplicateLines, survivorLines, paid)
    : pairLines(duplicateLines, survivorLines);
  if ("error" in paired)
    throw createAppError("PURCHASE_SOURCE_CONVERGENCE_REFUSED", paired.error);
  const decisions: DirectDecisionRow[] = [
    {
      channel: "identity",
      kind: "same",
      subject: `purchase:${survivorId}`,
      field: `purchase:${duplicateId}`,
    },
  ];
  const lineOwners = await readOrderLineOwners(
    q,
    sources.map((row) => row.id),
  );
  const movedBindings: {
    sourceOrderId: string;
    lineIndex: number;
    from: string;
    to: string;
    fromCode: string;
    toCode: string;
  }[] = [];
  if (review)
    await recordReviewedSources(
      q,
      sources,
      lineOwners,
      survivorId,
      survivorLines,
      duplicateLines,
      paid,
      decisions,
    );
  // Both originals must replay against the reviewed Expenses, even when
  // the receipt adds an unpaired zero tax line or prints a different date.
  if (review) {
    for (const capture of sources.filter(
      (row) => row.purchaseId === survivorId,
    )) {
      for (const binding of capture.productBindings) {
        const current = lineOwners.rows.find(
          (row) =>
            row.sourceOrderId === capture.id &&
            row.lineIndex === binding.lineIndex,
        );
        if (
          !current?.expenseId ||
          !survivorLines.some((line) => line.id === current.expenseId)
        )
          continue;
        decisions.push({
          channel: "assignment",
          kind: "set",
          subject: `purchaseEvent:${orderEventKey(capture)}`,
          field: `line-record:${binding.stableLineId ?? binding.lineIndex}`,
          value: current.expenseId,
        });
      }
    }
  }
  for (const capture of duplicateSources) {
    const sourceScopeKey = orderEventKey(capture);
    decisions.push({
      channel: "assignment",
      kind: "set",
      subject: sourceScopeKey,
      field: "purchaseId",
      value: survivorId,
    });
    for (const binding of capture.productBindings) {
      const expenseId = lineOwners.rows.find(
        (row) =>
          row.sourceOrderId === capture.id &&
          row.lineIndex === binding.lineIndex,
      )?.expenseId;
      const pair = paired.pairs.find((pair) => pair.from.id === expenseId);
      if (!pair)
        throw createAppError(
          "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
          "Every duplicate source line needs a proven survivor Expense",
        );
      movedBindings.push({
        sourceOrderId: capture.id,
        lineIndex: binding.lineIndex,
        from: pair.from.id,
        to: pair.to.id,
        fromCode: pair.from.shortcode,
        toCode: pair.to.shortcode,
      });
      decisions.push(
        {
          channel: "assignment",
          kind: "set",
          subject: `purchaseEvent:${sourceScopeKey}`,
          field: `line-record:${binding.stableLineId ?? binding.lineIndex}`,
          value: pair.to.id,
        },
        {
          channel: "assignment",
          kind: "set",
          subject: `purchaseEvent:${sourceScopeKey}`,
          field: `line:${binding.stableLineId ?? binding.lineIndex}`,
          value: pair.to.productId
            ? { kind: "existing", productId: pair.to.productId }
            : { kind: "expense_only" },
        },
      );
    }
  }
  return {
    review,
    survivor,
    survivorId,
    duplicateId,
    sources,
    duplicateSources,
    survivorLines,
    duplicateLines,
    pairs: paired.pairs,
    decisions,
    movedBindings,
    lineOwners: lineOwners.rows,
  };
}

export type DuplicateSourceOrderPlan = Awaited<
  ReturnType<typeof planDuplicateSourceOrder>
>;

class RollbackProbe extends Error {}

async function measureFoldRefusals(
  db: Database,
  sources: DuplicateSourceOrderPlan["sources"],
  actor: ActorContext,
  survivorId: PurchaseId,
) {
  const refusals = new Map<string, { reason: string; error: unknown }>();
  for (const source of sources) {
    let reason: string | null = null;
    try {
      const outcomes = await withTransactionDatabase(db, (step) =>
        settleOrderEvidence(step, [source], { actor }),
      );
      for (const { result } of outcomes) {
        reason = foldResultRefusal(result, survivorId);
        assertFoldResult(result, survivorId);
      }
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        !(
          error.reason === "PURCHASE_SOURCE_CONVERGENCE_REFUSED" ||
          error.reason === "EXTERNAL_ID_CONFLICT"
        )
      )
        throw error;
      refusals.set(source.id, {
        reason: reason ?? `error:${error.reason}`,
        error,
      });
    }
  }
  return refusals;
}

// Settle on the single pre-merge owner inside a rolled-back savepoint so
// fallback only excuses documents that already refused for the same reason.
export async function probeFoldSourceRefusals(
  db: Database,
  sources: DuplicateSourceOrderPlan["sources"],
  actor: ActorContext,
  ownerId: PurchaseId,
) {
  let prior = new Map<string, string>();
  try {
    await withTransactionDatabase(db, async (savepoint) => {
      prior = new Map(
        [
          ...(await measureFoldRefusals(savepoint, sources, actor, ownerId)),
        ].map(([id, { reason }]) => [id, reason]),
      );
      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error;
  }
  return prior;
}

export async function settleFoldSources(
  db: Database,
  sources: DuplicateSourceOrderPlan["sources"],
  actor: ActorContext,
  survivorId: PurchaseId,
  priorRefusals?: ReadonlyMap<string, string>,
) {
  if (!sources.length) return;
  if (!priorRefusals?.size) {
    const outcomes = await settleOrderEvidence(db, sources, { actor });
    for (const outcome of outcomes)
      assertFoldResult(outcome.result, survivorId);
    await verifyFoldBindings(db, sources, survivorId);
    return;
  }
  try {
    await withTransactionDatabase(db, async (savepoint) => {
      const refusals = await measureFoldRefusals(
        savepoint,
        sources,
        actor,
        survivorId,
      );
      if (!refusals.size)
        return verifyFoldBindings(savepoint, sources, survivorId);
      for (const [id, { reason, error }] of refusals)
        if (priorRefusals.get(id) !== reason) throw error;
      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error;
    // Every refusing document already refused for the same reason before the
    // fold. Leave them as they were; the merge only has to keep them attached.
    await verifyFoldBindings(db, sources, survivorId);
  }
}

export async function verifyDuplicateSourceOrder(
  database: Database,
  plan: DuplicateSourceOrderPlan,
  actor: ActorContext,
  verifyBindings = false,
) {
  const { survivorId, duplicateId, sources, survivorLines, pairs } = plan;
  const q = repositoryQueries(database);
  await settleFoldSources(database, sources, actor, survivorId);
  if (plan.review) {
    const [kept] = await q
      .select()
      .from(purchase)
      .where(and(eq(purchase.id, survivorId), notDeleted(purchase)));
    if (
      !kept ||
      kept.orderId !== plan.survivor.orderId ||
      kept.date !== plan.survivor.date ||
      kept.statedTotal !== plan.survivor.statedTotal ||
      kept.lifecycleDisposition !== plan.survivor.lifecycleDisposition
    )
      throw new Error("Source convergence changed the reviewed purchase.");
  }
  const after = await readLines(database, survivorId, true);
  if (
    after.length !== survivorLines.length ||
    after.some(
      (row) =>
        !survivorLines.some(
          (old) =>
            old.id === row.id &&
            old.amountMinor === row.amountMinor &&
            (!plan.review ||
              old.effectiveAttribution === row.effectiveAttribution),
        ),
    )
  )
    throw new Error(
      "Source convergence must preserve the survivor's exact Expense identities and spending",
    );
  await logAuditEntries(database, actor, [
    {
      entityKind: "purchase",
      entityId: survivorId,
      action: "update",
      changes: {
        convergedSourceOrder: {
          from: null,
          to: {
            duplicate: duplicateId,
            ...(plan.review ? { review: plan.review } : {}),
            lines: pairs.map(({ from, to }) => [from.id, to.id]),
          },
        },
      },
    },
  ]);
  if (verifyBindings) {
    const after = await readOrderLineOwners(
      q,
      sources.map((row) => row.id),
      survivorId,
    );
    for (const before of plan.lineOwners) {
      const moved = plan.movedBindings.find(
        (row) =>
          row.sourceOrderId === before.sourceOrderId &&
          row.lineIndex === before.lineIndex,
      );
      if (
        !after.rows.some(
          (row) =>
            row.sourceOrderId === before.sourceOrderId &&
            row.lineIndex === before.lineIndex &&
            row.expenseId === (moved?.to ?? before.expenseId),
        )
      )
        throw new Error(
          "Source convergence changed an accepted Expense binding.",
        );
    }
  }
}
