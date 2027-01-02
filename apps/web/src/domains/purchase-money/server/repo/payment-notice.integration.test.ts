import { randomUUID } from "node:crypto";

import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, desc, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { emailFinancialAssociationsReadForEmail } from "~/domains/email/server/repo/email-decision-sql";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { decision, email, runOperation } from "~/server/db/schema";

import {
  admitBankPaymentNotice,
  publishBankPaymentNotice,
} from "./payment-notice";

describe("publishBankPaymentNotice atomicity", () => {
  const ctx = withTestDb();

  it("rolls back association and email status on mid-publish failure so a retry completes all steps", async () => {
    const db = getDb(ctx.db);
    const occurredOn = "2026-07-15";
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Notice Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const issuer = await insert(ctx.db, "vendor", {
      name: "Synthetic Card Bank",
      website: "https://cardbank.example.test",
    });
    const cardAccount = await insert(ctx.db, "financialAccount", {
      name: "Synthetic Card 4242",
      providerVendorId: issuer.id,
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    const bankAccount = await insert(ctx.db, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: member.id,
    });

    await seedBankTransaction(ctx.db, {
      accountId: cardAccount.id,
      kind: "credit_card_payment",
      status: "posted",
      amount: -12_500n,
      transactionDate: occurredOn,
      postedDate: occurredOn,
      merchant: "Payment Thank You",
    });
    await seedBankTransaction(ctx.db, {
      accountId: bankAccount.id,
      kind: "credit_card_payment",
      status: "posted",
      amount: 12_500n,
      transactionDate: occurredOn,
      postedDate: occurredOn,
      merchant: "Synthetic Card Payment",
    });

    const checksum = "e".repeat(64);
    const retained = await retainedMailFixture(ctx.db, {
      ledgerPartyId: member.id,
      vendorId: issuer.id,
      messageId: "msg-payment-notice-1",
      checksum,
      sender: '"Synthetic Card Bank" <alerts@cardbank.example.test>',
      subject: "Payment received for card ending in 4242",
      receivedAt: new Date(`${occurredOn}T15:00:00.000Z`),
      orderKeys: [],
      content: {
        snippet: null,
        bodyText: "We received your $125.00 payment on 2026-07-15 for 4242.",
        bodyHtml: null,
      },
    });
    await db
      .update(email)
      .set({ classification: "related", status: "unsettled" })
      .where(eq(email.id, retained.emailId));

    // Prior non-member outcome decision that publishBankPaymentNotice must release.
    const outcomeField = `outcome:${checksum}`;
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: `email:${retained.emailId}`,
      slot: outcomeField,
      field: outcomeField,
      value: { kind: "unresolved", reason: "waiting for posting" },
      actorKind: "agent",
      actorId: ctx.actor.userId,
    });

    // Admit pointing at a Run ID that does not exist yet so writeMailOutcomeReceipt
    // fails with an FK violation AFTER decideEmailFinancialAssociation runs.
    const deferredRunId = randomUUID();
    await admitBankPaymentNotice(
      ctx.db,
      ctx.actor,
      retained.emailId,
      {
        checksum,
        event: {
          kind: "card_repayment",
          sourceAccountLabel: "Synthetic Card ending in 4242",
          providerEventId: null,
          occurredOn,
          counterpartyLabel: null,
          amount: { minor: 12_500, currency: "USD" },
        },
        emailRunId: null,
        importRunId: null,
        receiptRunId: deferredRunId,
        memberSessionReceipt: true,
        expectedCard: null,
      },
      null,
    );

    await expect(
      publishBankPaymentNotice(ctx.db, retained.emailId),
    ).rejects.toThrow(/Failed query|RunOperation/i);

    // Everything in the failed publish must have rolled back atomically.
    const associations = emailFinancialAssociationsReadForEmail(
      sql`${retained.emailId}::uuid`,
    );
    const assocBeforeRetry = await db
      .select({ id: associations.id })
      .from(associations);
    expect(assocBeforeRetry).toHaveLength(0);
    const [mailAfterFail] = await db
      .select({ status: email.status })
      .from(email)
      .where(eq(email.id, retained.emailId));
    expect(mailAfterFail?.status).toBe("unsettled");

    // Now create the missing Run row and retry publishBankPaymentNotice.
    await insert(ctx.db, "run", {
      id: parseEntityId("run", deferredRunId),
      purpose: "member_session",
      status: "completed",
      trigger: "manual",
      ledgerPartyId: member.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic Tester",
      actorEmail: "synthetic@example.test",
    });

    const retryResult = await publishBankPaymentNotice(
      ctx.db,
      retained.emailId,
    );
    expect(retryResult).toBeNull();

    const assocAfterRetry = await db
      .select({ id: associations.id })
      .from(associations);
    expect(assocAfterRetry).toHaveLength(1);
    const [mailAfterRetry] = await db
      .select({ status: email.status })
      .from(email)
      .where(eq(email.id, retained.emailId));
    expect(mailAfterRetry?.status).toBe("completed");
    const receipts = await db
      .select({ id: runOperation.id })
      .from(runOperation)
      .where(eq(runOperation.runId, parseEntityId("run", deferredRunId)));
    expect(receipts).toHaveLength(1);
    const [latestOutcome] = await db
      .select({ kind: decision.kind })
      .from(decision)
      .where(
        and(
          eq(decision.subject, `email:${retained.emailId}`),
          eq(decision.slot, outcomeField),
        ),
      )
      .orderBy(desc(decision.at), desc(decision.id))
      .limit(1);
    expect(latestOutcome?.kind).toBe("release");
  });
});
