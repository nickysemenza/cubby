import { randomUUID } from "node:crypto";

import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decision,
  expense,
  externalSource,
  ledgerSourceClaim,
  sourceOrderObservation,
} from "~/server/db/schema";

import {
  reconcilePurchaseOrder,
  undoOrderSettlementSetFold,
} from "./reconcile-purchase-order";

const ctx = withTestDb();

it.each(["url", "claim", "legacy"] as const)(
  "preserves the survivor Expenses when undo is unsafe: %s",
  async (change) => {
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
      expect(
        await reconcilePurchaseOrder(
          ctx.db,
          {
            kind: "transaction",
            transactionId: tx.id,
          },
          { actor: ctx.actor },
        ),
      ).toMatchObject({ kind: "created_from_transaction" });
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
    const folded = await reconcilePurchaseOrder(
      ctx.db,
      {
        kind: "order",
        observationId: id,
      },
      { actor: ctx.actor },
    );
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId)
      throw new Error(`Expected a settlement fold, got ${folded.kind}`);
    const survivor = parseEntityId("purchase", folded.purchaseId);
    const liveLines = await db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, survivor), notDeleted(expense)));
    expect(liveLines).toHaveLength(2);
    const first = liveLines[0]!;
    const url = "https://example.test/synthetic-receipt";
    if (change === "url") {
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
    } else {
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
        value: sql`${JSON.stringify(receipt.value)}::jsonb - 'expenseDigestVersion'`,
        other: receipt.other,
        actorKind: receipt.actorKind,
        actorId: receipt.actorId,
        at: new Date(receipt.at.getTime() + 1),
      });
    }

    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        {
          purchaseId: survivor,
          foldId: folded.settlementFoldId,
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(
        change === "legacy"
          ? "did not record a complete snapshot"
          : "changed after the fold",
      ),
    });
    const [stillLive] = await db
      .select()
      .from(expense)
      .where(and(eq(expense.id, first.id), notDeleted(expense)));
    expect(stillLive?.id).toBe(first.id);
    expect(stillLive?.url).toBe(change === "url" ? url : first.url);
  },
);
