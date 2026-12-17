import { parseEntityId } from "@cubby/schemas/identifiers";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { readPurchaseBookings } from "~/domains/purchase/server/repo/booking-fold";
import { getDb } from "~/server/db/helpers/core";
import {
  orderMailEvent,
  externalSource,
  ledgerSourceClaim,
} from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  completeSplitPayments,
  splitOrderPayments,
} from "./split-order-payments";

describe("split order payments", () => {
  const ctx = withTestDb();
  it("rejects partial, contested, mixed-account and overfull sets", () => {
    const a = {
      target: "one",
      donor: "a",
      transaction: "first",
      account: "bank",
      amount: "4000",
      items: ["4000", "4000"],
      eligible: true,
    };
    const b = { ...a, donor: "b", transaction: "second" };
    expect(completeSplitPayments([a, b])).toHaveLength(1);
    for (const rows of [
      [a],
      [a, a],
      [a, b, { ...a, target: "two" }],
      [a, { ...b, account: "other" }],
      [a, { ...b, eligible: false }],
      [a, b, { ...b, transaction: "third" }],
    ])
      expect(completeSplitPayments(rows)).toEqual([]);
  });
  it.each([false, true])("protects ticket claims (%s)", async (claimed) => {
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic wallet",
      identity: { kind: "cash" },
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic airline",
    });
    const date = "2026-10-01";
    const orderId = "SYNTHETIC-TICKETS";
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
      orderId,
      statedTotal: 8000n,
    });
    const checksum = "e".repeat(64);
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      mailboxId: "synthetic",
      messageId: "tickets",
      threadId: "tickets",
      sender: "orders@example.test",
      subject: "Two tickets",
      receivedAt: new Date("2026-10-01T12:00:00Z"),
      rawChecksum: checksum,
      content: { bodyText: "Two tickets", bodyHtml: null, snippet: null },
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "placed",
        orderId,
        sourceKey: "ticket-event",
      })
      .returning();
    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: event!.id,
        purchaseId: order.id,
        decision: "linked",
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
      },
      "automatic",
    );
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insert(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic statement",
      fingerprint: "ticket-batch",
    });
    const charges = [];
    for (const name of ["First seat", "Second seat"]) {
      const bank = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-10-04",
        purchaserOverrideId: party.id,
        defaultTrade: "other",
      });
      const charge = await insert(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        amount: 4000n,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-10-04",
        merchant: "Synthetic airline",
        proofTier: "proven",
      });
      charges.push(charge.shortcode);
      const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
      await insert(ctx.db, "sourceTransactionRecord", {
        id,
        eventId: id,
        source: "monarch",
        batchId: batch.id,
        identityScope: "monarch:seats",
        identityKind: "provider",
        providerIdentity: name,
        accountId: account.entityId,
        accountDescriptor: "Synthetic wallet",
        statementDate: "2026-10-04",
        amount: 4000n,
        providerAmount: 4000n,
        rawDescription: "Synthetic airline",
        providerStatus: "posted",
        factFingerprint: name,
        acceptedTransactionId: charge.id,
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: charge.id,
        purchaseId: bank.id,
        amountMinor: 4000n,
        confirmsMerchant: true,
      });
      const line = {
        date,
        cost: 4000n,
        costType: "services",
        lineKind: "principal",
        economicRole: "vendor",
      } as const;
      await insert(ctx.db, "expense", {
        ...line,
        purchaseId: order.id,
        name,
        lineBasis: "item_line",
      });
      const lump = await insert(ctx.db, "expense", {
        ...line,
        purchaseId: bank.id,
        name: "Synthetic airline",
        lineBasis: "allocation",
        trade: "other",
        bookingTransactionCode: charge.shortcode,
      });
      if (claimed && name === "First seat")
        await getDb(ctx.db)
          .insert(ledgerSourceClaim)
          .values({
            expenseId: lump.id,
            source: "monarch",
            sourceKey: "claimed-seat",
            sourceKeyVersion: 1,
            normalizedEvidence: {
              amount: 40,
              occurredOn: null,
              description: null,
              context: null,
              disambiguator: null,
            },
            targetAmountMinor: 4000n,
            reconciliationDecision: "amounts_match",
          });
    }
    expect(await splitOrderPayments(ctx.db)).toHaveLength(claimed ? 0 : 1);
    if (claimed) return;
    await convergeFinanceDuplicatesPage(ctx.db);
    expect(await splitOrderPayments(ctx.db)).toEqual([]);
    const result = (await readPurchaseBookings(ctx.db, [order.id])).get(
      order.id,
    )!;
    expect(result.lines.map((l) => l.name).sort()).toEqual([
      "First seat",
      "Second seat",
    ]);
    expect(result.allocations.map((a) => a.transactionId).sort()).toEqual(
      charges.sort(),
    );
  });
});
