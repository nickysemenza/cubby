import { randomUUID } from "node:crypto";

import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  orderEventKey,
  orderObservationFactKeys,
} from "~/domains/purchase-money/server/policy/payment-keys";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decision,
  entityExternalId,
  entityLink,
  expense,
  externalSource,
  ledgerSourceClaim,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

import {
  keepApart,
  reconcilePurchaseOrder,
  undoOrderSettlementSetFold,
} from "./reconcile-purchase-order";

const ctx = withTestDb();

async function seedSettlementFold(
  noDonors: boolean,
  opts?: { defaultOutingId?: string },
) {
  const db = getDb(ctx.db);
  const date = "2026-12-15";
  const merchant = "Synthetic Fold Merchant";
  const last4 = "7788";
  const member = await insert(ctx.db, "ledgerParty", {
    name: "Synthetic Fold Buyer",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const vendor = await insert(ctx.db, "vendor", { name: merchant });
  const account = await insert(ctx.db, "financialAccount", {
    name: "Synthetic Fold Card",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: member.id,
    cardNumbers: [
      { last4, kind: "primary", validFrom: null, validTo: null, note: null },
    ],
  });
  await db
    .insert(externalSource)
    .values({ slug: "monarch", label: "Monarch" })
    .onConflictDoNothing();
  const batch = await insert(ctx.db, "transactionImport", {
    source: "monarch",
    label: "Synthetic split charge import",
    fingerprint: "synthetic-fold-undo",
  });

  for (const amount of [2000n, 3000n]) {
    const tx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      amount,
      merchant,
      rawDescription: `${merchant} ${amount}`,
    });
    const id = parseEntityId("sourceTransactionRecord", randomUUID());
    const providerId = `synthetic-fold-${amount}`;
    await insert(ctx.db, "sourceTransactionRecord", {
      id,
      eventId: id,
      source: "monarch",
      batchId: batch.id,
      identityScope: `monarch:${account.id}`,
      identityKind: "provider",
      providerIdentity: providerId,
      providerTransactionId: providerId,
      accountId: account.id,
      accountDescriptor: merchant,
      statementDate: date,
      amount,
      providerAmount: amount,
      rawDescription: `${merchant} ${amount}`,
      providerStatus: "posted",
      factFingerprint: providerId,
      acceptedTransactionId: tx.id,
    });
    if (!noDonors) {
      const booked = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
      if (booked.kind !== "created_from_transaction")
        throw new Error(`Expected a bank lump, got ${booked.kind}`);
    }
  }

  const id = randomUUID();
  const order = {
    id,
    vendorId: vendor.id,
    orderKey: "SYN-FOLD-URL",
    sourceKind: "vendor_export" as const,
    sourceExternalKey: "synthetic:fold-url",
    sourceClaimId: null,
    ledgerPartyId: member.id,
    extraction: {
      status: "ready" as const,
      candidate: {
        orderId: "SYN-FOLD-URL",
        merchant,
        orderedAt: date,
        currency: "USD",
        printedGrandTotal: 50,
        sourceEvent: "confirmation",
        orderAliases: [
          {
            source: "synthetic-portal",
            kind: "platform_order_id",
            value: "SYN-FOLD-ALIAS",
          },
        ],
        lines: [
          { title: "Synthetic line A", amount: 20, lineKind: "principal" },
          { title: "Synthetic line B", amount: 30, lineKind: "principal" },
        ],
        payments: [20, 30].map((amount) => ({
          amount,
          tender: "card",
          chargedAt: `${date}T12:00:00.000Z`,
          cardLastFour: last4,
        })),
      } satisfies ExtractedOrderCandidate,
    },
  };
  await db.insert(sourceOrderObservation).values({
    ...order,
    checksum: "b".repeat(64),
    contentFingerprint: "c".repeat(64),
    productBindings: [],
    factKeys: [
      `row:SourceOrderObservation:${id}`,
      ...orderObservationFactKeys(order),
    ],
  });
  if (opts?.defaultOutingId) {
    const scopeKey = orderEventKey(order);
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: `purchaseEvent:${scopeKey}`,
      slot: "defaultOutingId",
      field: "defaultOutingId",
      value: opts.defaultOutingId,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
  }
  const folded = await reconcilePurchaseOrder(
    ctx.db,
    {
      kind: "order",
      observationId: id,
    },
    { actor: ctx.actor },
  );
  if (
    (folded.kind !== "merged_duplicate" &&
      folded.kind !== "created_from_order") ||
    !folded.settlementFoldId
  )
    throw new Error(`Expected a settlement fold, got ${folded.kind}`);
  expect(folded.kind).toBe(
    noDonors ? "created_from_order" : "merged_duplicate",
  );
  const survivor = parseEntityId("purchase", folded.purchaseId);
  const liveLines = await db
    .select()
    .from(expense)
    .where(and(eq(expense.purchaseId, survivor), notDeleted(expense)));
  expect(liveLines).toHaveLength(2);
  const first = liveLines[0]!;
  return {
    db,
    date,
    vendor,
    survivor,
    first,
    orderId: id,
    shortcode: folded.purchaseShortcode,
    foldId: folded.settlementFoldId,
  };
}

async function omitReceiptField(
  survivor: PurchaseId,
  omittedField: "expenseDigestVersion" | "createdSurvivorDigest",
) {
  const db = getDb(ctx.db);
  const [receipt] = await db
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.subject, `settlementSetFold:${survivor}`),
        eq(decision.channel, "assignment"),
        eq(decision.slot, "settlementSetFold"),
        eq(decision.kind, "set"),
      ),
    );
  if (!receipt) throw new Error("Expected a settlement fold receipt");
  await db.insert(decision).values({
    channel: receipt.channel,
    kind: receipt.kind,
    subject: receipt.subject,
    slot: receipt.slot,
    field: receipt.field,
    value: sql`${JSON.stringify(receipt.value)}::jsonb - ${omittedField}::text`,
    other: receipt.other,
    actorKind: receipt.actorKind,
    actorId: receipt.actorId,
    at: new Date(receipt.at.getTime() + 1),
  });
}

async function linkProduct(survivor: PurchaseId) {
  const product = await insert(ctx.db, "product", {
    name: "Synthetic related product",
  });
  const result = await attachPurchaseProducts(
    ctx.db,
    survivor,
    [product.id],
    ctx.actor,
  );
  expect(result.changed).toBe(1);
}

it.each([
  "url",
  "claim",
  "pre-snapshot expense receipt",
  "label",
  "no-donor label",
  "legacy label",
  "legacy no-donor raw header drift",
  "no-donor distinct decision",
  "legacy distinct decision",
  "no-donor live product link",
] as const)(
  "preserves a newly created settlement purchase and its expenses when undo is unsafe: %s",
  async (change) => {
    const { db, date, vendor, survivor, first, shortcode, foldId } =
      await seedSettlementFold(change.includes("no-donor"));
    const editsLabel = change.endsWith("label");
    const missingExpenseSnapshot = change === "pre-snapshot expense receipt";
    const url = "https://example.test/synthetic-receipt";
    const label = "Synthetic member label";
    if (missingExpenseSnapshot)
      await omitReceiptField(survivor, "expenseDigestVersion");
    else if (change.includes("legacy"))
      await omitReceiptField(survivor, "createdSurvivorDigest");
    if (editsLabel) {
      await updatePurchase(
        ctx.db,
        parseShortcodeFor("purchase", shortcode),
        { displayLabel: label },
        ctx.actor,
      );
    } else if (change === "url") {
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", first.shortcode),
        { url },
        ctx.actor,
      );
    } else if (change === "claim") {
      const amount = Number(first.cost) / 100;
      await db.insert(ledgerSourceClaim).values({
        expenseId: first.id,
        source: "monarch",
        sourceKey: "synthetic-fold-claim",
        sourceKeyVersion: 1,
        normalizedEvidence: {
          amount,
          occurredOn: date,
          description: "Synthetic proof added after settlement",
          context: null,
          disambiguator: null,
        },
        targetAmountMinor: first.cost!,
        reconciliationDecision: "amounts_match",
      });
    } else if (change === "legacy no-donor raw header drift") {
      await db
        .update(purchase)
        .set({ itemizationExpectation: "required" })
        .where(eq(purchase.id, survivor));
    } else if (change.endsWith("distinct decision")) {
      const other = await insert(ctx.db, "purchase", {
        id: parseEntityId("purchase", "00000000-0000-4000-8000-000000006380"),
        vendorId: vendor.id,
        displayLabel: "Separate synthetic purchase",
      });
      await keepApart(ctx.db, ctx.actor, survivor, [other.id]);
    } else if (change === "no-donor live product link") {
      await linkProduct(survivor);
    }

    const undo = () =>
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivor, foldId },
        ctx.actor,
      );
    await expect(undo()).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(
        missingExpenseSnapshot
          ? "did not record a complete snapshot"
          : change === "no-donor live product link"
            ? "dependent record is linked"
            : "changed after the fold",
      ),
    });
    const [stillLive] = await db
      .select()
      .from(expense)
      .where(and(eq(expense.id, first.id), notDeleted(expense)));
    expect(stillLive?.id).toBe(first.id);
    expect(stillLive?.url).toBe(change === "url" ? url : first.url);

    const [stillLivePurchase] = await db
      .select({ displayLabel: purchase.displayLabel })
      .from(purchase)
      .where(and(eq(purchase.id, survivor), notDeleted(purchase)));
    expect(stillLivePurchase?.displayLabel).toBe(
      editsLabel ? label : vendor.name,
    );
  },
);

it.each([
  "no-donor archived product link",
  "untouched fold with donors",
  "untouched legacy no-donor fold",
] as const)(
  "reverses a newly created settlement purchase with no conflicting dependencies: %s",
  async (change) => {
    const noDonors = change.includes("no-donor");
    const { db, survivor, foldId, orderId, first } =
      await seedSettlementFold(noDonors);
    if (change === "untouched legacy no-donor fold") {
      await omitReceiptField(survivor, "createdSurvivorDigest");
    }
    if (change === "no-donor archived product link") {
      await linkProduct(survivor);
      await db
        .update(entityLink)
        .set({ deletedAt: new Date() })
        .where(eq(entityLink.fromEntityId, survivor));
    }
    const result = await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivor, foldId },
      ctx.actor,
    );
    expect(result.replayed).toBe(false);
    expect(result.restoredLumpPurchaseIds).toHaveLength(noDonors ? 0 : 2);
    expect(result.removedAllocationIds).toHaveLength(noDonors ? 2 : 0);
    const [retired] = await db
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, survivor));
    expect(retired?.deletedAt).toBeInstanceOf(Date);
    const [alias] = await db
      .select({ deletedAt: entityExternalId.deletedAt })
      .from(entityExternalId)
      .where(eq(entityExternalId.entityId, survivor));
    expect(alias?.deletedAt).toBeInstanceOf(Date);

    const [retiredExpense] = await db
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, first.id));
    expect(retiredExpense?.deletedAt).toBeInstanceOf(Date);
    const [observation] = await db
      .select({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, orderId));
    expect(observation?.purchaseId).toBeNull();
  },
);

it("preserves headerDefaultOutingId when creating a new survivor Purchase for a multi-charge order", async () => {
  const outing = await insert(ctx.db, "outing", {
    name: "Synthetic Weekend Outing",
    startDate: "2026-12-15",
  });
  const { db, survivor } = await seedSettlementFold(true, {
    defaultOutingId: outing.id,
  });
  const [created] = await db
    .select({ defaultOutingId: purchase.defaultOutingId })
    .from(purchase)
    .where(eq(purchase.id, survivor));
  expect(created?.defaultOutingId).toBe(outing.id);
});
