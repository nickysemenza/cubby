import { financialTransactionUpdateData } from "@cubby/schemas/financial-transaction";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/shared";
import { eq, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  importSourceClaim,
  orderMailEvent,
  purchase,
  purchasePaymentEvidence,
  vendorAccount,
} from "~/server/db/schema";
import { emailLinkDecisionsForPurchasesSql } from "~/server/domains/email/repo/email-decision-sql";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { insertPurchaseEventRows } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { syntheticRetainedMail } from "~/server/domains/purchase-import/service/gmail/retained-mail.fixtures";
import { startImportRunFixture } from "~/server/domains/purchase-import/service/import-run.fixtures";
import { readPurchase as readPurchaseByShortcode } from "~/server/domains/purchase/repo/purchase";
import { purchasePaymentAccountsRelationAdapter } from "~/server/domains/purchase/repo/purchase-payment-accounts";
import { listPurchaseSettlementCandidates } from "~/server/domains/purchase/repo/purchase-settlement-candidates";
import { purchaseQualityLinkDecisionsSql } from "~/server/generic/data-quality/repo/checks/purchase-link-decisions";
import { householdWrite } from "~/server/kernel/api";
import { canonicalJson } from "~/server/lib/canonical-json";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { applyFinancialSettlementAllocation } from "./financial-settlement-allocation";
import { updateFinancialTransaction } from "./financial-transaction";
import { purchaseMoneyFacts } from "./purchase-money-facts";

/**
 * The incident shape, synthetic: member A's gift-card-paid order was settled
 * against a one-cent-off charge on member B's card by amount and date alone.
 */
describe("settlement conflicts", () => {
  const ctx = withTestDb();
  const readPurchase: typeof readPurchaseByShortcode = async (...args) => {
    await publishQualityFixtures(ctx.db, "purchase");
    return readPurchaseByShortcode(...args);
  };

  async function world() {
    const buyer = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Order member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other member",
      kind: "member",
      userId: null,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Example Store ${crypto.randomUUID()}`,
    });
    const vendorAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: buyer.id,
    });
    const card = (name: string, owner: typeof buyer, last4: string) =>
      insertWithShortcode(ctx.db, "financialAccount", {
        name,
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: owner.id,
        primaryCardholderId: owner.id,
        cardNumbers: [
          {
            last4,
            kind: "primary",
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
      });
    const buyerCard = await card("Order member card", buyer, "2505");
    const otherCard = await card("Other member card", other, "3129");
    const giftCard = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Store gift card",
      identity: { kind: "stored_value" },
      providerVendorId: vendor.id,
      ledgerPartyId: buyer.id,
    });
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: vendorAccount.id,
      date: "2026-09-14",
      orderId: "SYN-1001",
      statedTotal: moneyToMinor(13.59),
    });
    const charge = (accountId: typeof buyerCard.id, amount: number) =>
      seedBankTransaction(ctx.db, {
        accountId,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(amount),
        transactionDate: null,
        postedDate: "2026-09-13",
        merchant: "Example Store",
      });
    return {
      buyer,
      other,
      vendor,
      buyerCard,
      otherCard,
      giftCard,
      order,
      charge,
    };
  }

  const gaps = async (shortcode: string) =>
    (await readPurchase(ctx.db, shortcode))?.dataQuality.gaps.map(
      (gap) => gap.check,
    ) ?? [];

  const allocate = (
    transactionId: string,
    purchaseId: string,
    amount: number,
  ) =>
    updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", transactionId),
      financialTransactionUpdateData.parse({
        allocations: [{ purchaseId, amount }],
      }),
      ctx.actor,
    );

  it("reads back changes to attribution, the Purchase header and item quantity", async () => {
    const { buyer, other, order } = await world();
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic ticket Product",
    });
    const line = (name: string) =>
      createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: order.id,
        name,
        cost: moneyToMinor(100),
        date: "2026-09-14",
        lineKind: "principal",
        lineBasis: "item_line",
        costType: "materials",
        trade: "other",
        projectId: null,
        economicRole: "vendor",
        productId: product.id,
        productQuantity: null,
      });
    const first = await line("Synthetic ticket one");
    const second = await line("Synthetic ticket two");
    for (const [expense, party] of [
      [first, buyer],
      [second, other],
    ] as const)
      await createPurchaseEventRecord(ctx.db, "ExpenseAttribution", {
        expenseId: expense.id,
        role: "beneficiary",
        ledgerPartyId: party.id,
        weight: 1,
      });
    const facts = async () =>
      canonicalJson(
        await purchaseMoneyFacts(ctx.db, [
          { table: "Purchase", id: order.id, values: {} },
        ]),
      );
    const before = await facts();
    // Writes inside an apply stand in for a rewrite the read-back must catch.
    const rewrite = (statement: ReturnType<typeof sql>) =>
      householdWrite(ctx.db, (tx) =>
        withKernelApply(null, async () => {
          await getDb(tx).execute(statement);
        }),
      );
    const setBeneficiary = (expenseId: string, partyId: string) =>
      rewrite(
        sql`UPDATE "ExpenseAttribution" SET "ledgerPartyId" = ${partyId}::uuid WHERE "expenseId" = ${expenseId}::uuid`,
      );
    await setBeneficiary(first.id, other.id);
    await setBeneficiary(second.id, buyer.id);
    expect(await facts()).not.toBe(before);
    await setBeneficiary(first.id, buyer.id);
    await setBeneficiary(second.id, other.id);
    expect(await facts()).toBe(before);
    await rewrite(
      sql`UPDATE "Expense" SET "productQuantity" = 1 WHERE id = ${first.id}::uuid`,
    );
    expect(await facts()).not.toBe(before);
    await rewrite(
      sql`UPDATE "Expense" SET "productQuantity" = NULL WHERE id = ${first.id}::uuid`,
    );
    expect(await facts()).toBe(before);
    await rewrite(
      sql`UPDATE "Purchase" SET date = '2026-09-15', "statedTotalMinor" = 20000 WHERE id = ${order.id}::uuid`,
    );
    expect(await facts()).not.toBe(before);
  });

  it("refuses another member's charge, and an acknowledged allocation records the exception", async () => {
    const { otherCard, order, charge } = await world();
    const wrong = await charge(otherCard.id, 13.59);
    await expect(
      allocate(wrong.shortcode, order.shortcode, 13.59),
    ).rejects.toThrow(/order's member/);

    await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          wrong.shortcode,
        ),
        priorAllocations: [],
        allocations: [
          {
            purchaseId: parseShortcodeFor("purchase", order.shortcode),
            amount: 13.59,
          },
        ],
        acknowledgeConflicts: {
          note: "Shared card, confirmed by both members.",
        },
      },
      ctx.actor,
    );
    const quality = (await readPurchase(ctx.db, order.shortcode))?.dataQuality;
    expect(quality?.gaps.map((gap) => gap.check)).not.toContain(
      "settlement_party_conflict",
    );
    expect(quality?.exceptions).toContainEqual(
      expect.objectContaining({
        check: "settlement_party_conflict",
        reason: "confirmed_shared_use",
        state: "active",
      }),
    );
  });

  it("refuses moving an allocated charge onto another member's account", async () => {
    const { buyerCard, otherCard, order, charge } = await world();
    const paid = await charge(buyerCard.id, 13.59);
    await allocate(paid.shortcode, order.shortcode, 13.59);
    await expect(
      updateFinancialTransaction(
        ctx.db,
        parseShortcodeFor("financialTransaction", paid.shortcode),
        financialTransactionUpdateData.parse({
          accountId: otherCard.shortcode,
        }),
        ctx.actor,
      ),
    ).rejects.toThrow(/order's member/);
  });

  it("refuses redating a charge outside the order member's card access", async () => {
    const { buyer, order, charge } = await world();
    const otherMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Card owner",
      kind: "member",
      userId: null,
    });
    const shared = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Card with an authorized user",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: otherMember.id,
      authorizedUsers: [
        {
          ledgerPartyId: buyer.shortcode,
          validFrom: "2026-09-01",
          validTo: null,
        },
      ],
    });
    const paid = await charge(shared.id, 13.59);
    await allocate(paid.shortcode, order.shortcode, 13.59);
    await expect(
      updateFinancialTransaction(
        ctx.db,
        parseShortcodeFor("financialTransaction", paid.shortcode),
        financialTransactionUpdateData.parse({ postedDate: "2026-08-15" }),
        ctx.actor,
      ),
    ).rejects.toThrow(/order's member/);
  });

  it("names the order's member by purchaser override, else by one member's Email", async () => {
    const { buyer, other, vendor, otherCard, charge } = await world();
    const accountless = (fields: { purchaserOverrideId?: typeof buyer.id }) =>
      createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-14",
        statedTotal: moneyToMinor(13.59),
        ...fields,
      });
    const asserted = await accountless({ purchaserOverrideId: buyer.id });
    await expect(
      allocate(
        (await charge(otherCard.id, 13.59)).shortcode,
        asserted.shortcode,
        13.59,
      ),
    ).rejects.toThrow(/order's member/);

    const mailed = await accountless({});
    const linkMail = async (
      party: typeof buyer,
      index: number,
      purchase: typeof mailed = mailed,
    ) => {
      const original = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: `synthetic-settle-${index}`,
        messageId: `synthetic-settle-message-${index}`,
        vendorId: vendor.id,
        sender: "receipts@example.test",
        subject: "Synthetic receipt",
        receivedAt: new Date("2026-09-14T12:00:00Z"),
        rawChecksum: "e".repeat(64),
        content: {
          bodyText: "Synthetic receipt",
          bodyHtml: null,
          snippet: null,
        },
      });
      const event = await insertAndReturn(ctx.db, orderMailEvent, {
        orderMailId: original.id,
        event: "placed",
        orderId: "SYN-1002",
        sourceKey: `synthetic-settle-event-${index}`,
      });
      return seedEmailLinkDecision(ctx.db, {
        eventId: event.id,
        purchaseId: purchase.id,
        decision: "linked",
        evidenceChecksum: "e".repeat(64),
        decidedByUserId: ctx.actor.userId,
        proposedBy: "member",
      });
    };
    const predecessor = await accountless({});
    const link = await linkMail(buyer, 0, predecessor);
    const q = getDb(ctx.db);
    const deletedAt = new Date();
    await q
      .update(entityIdentity)
      .set({ mergedIntoId: mailed.id, deletedAt })
      .where(eq(entityIdentity.id, predecessor.id));
    await q
      .update(purchase)
      .set({ deletedAt })
      .where(eq(purchase.id, predecessor.id));
    const requested = sql`SELECT id FROM unnest(${uuidArrayParam([mailed.id, asserted.id])}) AS requested(id)`;
    const projection = (
      links: ReturnType<typeof purchaseQualityLinkDecisionsSql>,
    ) =>
      sql`SELECT id, "purchaseId", "eventId", "emailId", decision, active
          FROM ${links} projected ORDER BY id, "eventId"`;
    const previous = projection(emailLinkDecisionsForPurchasesSql(requested));
    const scoped = projection(purchaseQualityLinkDecisionsSql(requested));
    type LinkFact = {
      id: string;
      purchaseId: string;
      eventId: string | null;
      emailId: string | null;
      decision: string | null;
      active: boolean | null;
    };
    const links = (await q.execute<LinkFact>(scoped)).rows;
    expect(links).toEqual((await q.execute<LinkFact>(previous)).rows);
    expect(links).toContainEqual(
      expect.objectContaining({
        id: link.id,
        purchaseId: mailed.id,
        active: true,
      }),
    );
    const wrong = await charge(otherCard.id, 13.59);
    await expect(
      allocate(wrong.shortcode, mailed.shortcode, 13.59),
    ).rejects.toThrow(/order's member/);
    // Email naming both members leaves the order's member unknown.
    await linkMail(other, 1);
    await allocate(wrong.shortcode, mailed.shortcode, 13.59);
    expect(await gaps(mailed.shortcode)).not.toContain(
      "settlement_party_conflict",
    );

    // An explicit override outranks Email naming another member.
    const overridden = await accountless({ purchaserOverrideId: buyer.id });
    await linkMail(other, 2, overridden);
    await expect(
      allocate(
        (await charge(otherCard.id, 13.59)).shortcode,
        overridden.shortcode,
        13.59,
      ),
    ).rejects.toThrow(/order's member/);

    // A household override names no member and stops the Email fallback.
    const household = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic household",
      kind: "household",
    });
    const shared = await accountless({ purchaserOverrideId: household.id });
    await linkMail(buyer, 3, shared);
    await allocate(
      (await charge(otherCard.id, 13.59)).shortcode,
      shared.shortcode,
      13.59,
    );
    expect(await gaps(shared.shortcode)).not.toContain(
      "settlement_party_conflict",
    );
  });

  it("derives an accountless order's gift-card account from its Email member", async () => {
    const { buyer, vendor, buyerCard, giftCard, charge } = await world();
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-14",
      statedTotal: moneyToMinor(13.59),
    });
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: buyer.id,
      mailboxId: "synthetic-gift-mailbox",
      messageId: "synthetic-gift-message",
      vendorId: vendor.id,
      sender: "receipts@example.test",
      subject: "Synthetic gift-card order",
      receivedAt: new Date("2026-09-14T12:00:00Z"),
      rawChecksum: "f".repeat(64),
      content: { bodyText: "Synthetic", bodyHtml: null, snippet: null },
    });
    const event = await insertAndReturn(ctx.db, orderMailEvent, {
      orderMailId: original.id,
      event: "placed",
      orderId: "SYN-1003",
      sourceKey: "synthetic-gift-event",
    });
    await seedEmailLinkDecision(ctx.db, {
      eventId: event.id,
      purchaseId: order.id,
      decision: "linked",
      evidenceChecksum: "f".repeat(64),
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
    });
    const [buyerAccount] = await getDb(ctx.db)
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(eq(vendorAccount.ledgerPartyId, buyer.id));
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: buyer.id,
      vendorAccountId: buyerAccount!.id,
    });
    const [claim] = await getDb(ctx.db)
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: buyer.id,
        kind: "browser_order",
        externalKey: "synthetic-gift-claim",
        checksum: "f".repeat(64),
        firstRunId: run.id,
        lastRunId: run.id,
      })
      .returning({ id: importSourceClaim.id });
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values({
        purchaseId: order.id,
        sourceClaimId: claim!.id,
        amountMinor: 1359n,
        chargedAt: new Date("2026-09-14T12:00:00Z"),
        tender: "stored_value",
        evidenceIndex: 0,
      });

    expect(
      await purchasePaymentAccountsRelationAdapter.list(
        ctx.db,
        order.shortcode,
      ),
    ).toEqual([
      expect.objectContaining({
        accountId: giftCard.shortcode,
        source: "evidence",
      }),
    ]);
    await expect(
      allocate(
        (await charge(buyerCard.id, 13.59)).shortcode,
        order.shortcode,
        13.59,
      ),
    ).rejects.toThrow(/accounts that paid the order/);
  });

  it("flags a conflicting allocation that predates the guard", async () => {
    const { order, charge } = await world();
    // No primary cardholder: the sole-user purchaser rule never applies, and
    // the conflict must still keep the vendor-account member from being inferred.
    const otherMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Bank member",
      kind: "member",
      userId: null,
    });
    const otherBank = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Other member bank",
      identity: {
        kind: "bank_account",

        accountType: "checking",
      },
      ledgerPartyId: otherMember.id,
    });
    const wrong = await charge(otherBank.id, 13.58);
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: wrong.id,
      purchaseId: order.id,
      amountMinor: moneyToMinor(13.58),
    });
    expect(await gaps(order.shortcode)).toContain("settlement_party_conflict");
    // The settling card's sole user is not the order's member: purchaser stays unknown.
    expect(
      (await readPurchase(ctx.db, order.shortcode))?.purchaserId,
    ).toBeNull();
  });

  it("refuses a card the order's linked payment accounts do not name, until the link changes", async () => {
    const { buyerCard, giftCard, order, charge } = await world();
    await purchasePaymentAccountsRelationAdapter.execute(
      { db: ctx.db, actorContext: ctx.actor },
      "attach",
      order.shortcode,
      [{ id: giftCard.shortcode }],
    );
    expect(
      await purchasePaymentAccountsRelationAdapter.list(
        ctx.db,
        order.shortcode,
      ),
    ).toEqual([
      expect.objectContaining({
        accountId: giftCard.shortcode,
        source: "link",
      }),
    ]);
    const cardCharge = await charge(buyerCard.id, 13.59);
    await expect(
      allocate(cardCharge.shortcode, order.shortcode, 13.59),
    ).rejects.toThrow(/accounts that paid the order/);

    const balanceDebit = await charge(giftCard.id, 13.59);
    await allocate(balanceDebit.shortcode, order.shortcode, 13.59);
    expect(await gaps(order.shortcode)).not.toContain(
      "settlement_tender_conflict",
    );
  });

  it("ranks a one-cent near miss below exact and a conflicting account last", async () => {
    const { buyerCard, otherCard, order, charge } = await world();
    const exact = await charge(buyerCard.id, 13.59);
    const near = await charge(buyerCard.id, 13.58);
    const conflicting = await charge(otherCard.id, 13.59);
    const ranked = await listPurchaseSettlementCandidates(
      ctx.db,
      parseShortcodeFor("purchase", order.shortcode),
    );
    const row = (id: string) =>
      ranked.find((candidate) => candidate.transactionId === id);
    expect(ranked.map((candidate) => candidate.transactionId)).toEqual([
      exact.shortcode,
      near.shortcode,
      conflicting.shortcode,
    ]);
    expect(row(exact.shortcode)).toMatchObject({
      exactAmount: true,
      nearAmount: false,
      conflicts: [],
    });
    expect(row(near.shortcode)).toMatchObject({
      exactAmount: false,
      nearAmount: true,
    });
    expect(row(conflicting.shortcode)?.conflicts).toEqual(["party"]);
  });
});
