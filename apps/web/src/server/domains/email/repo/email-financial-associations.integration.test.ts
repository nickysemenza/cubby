import { parseEntityId } from "@cubby/schemas/identifiers";
import { mailFinancialAssociation } from "@cubby/schemas/mailbox-research";
import { moneyToMinor } from "@cubby/shared";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { decision } from "~/server/db/kernel-schema";
import {
  financialAccount,
  financialTransaction,
  orderMail,
} from "~/server/db/schema";
import {
  hasAcceptedEmailAssociation,
  readEmailAssociations,
} from "~/server/domains/email/repo/email";
import { readEmailFinancialAssociations } from "~/server/domains/email/repo/email-financial-associations";
import { decideEmailFinancialAssociation } from "~/server/domains/email/repo/email-financial-decisions";
import { emailReviewReport } from "~/server/domains/email/repo/report-email";
import { updateBankTransactionsWhere } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import {
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
} from "~/server/domains/mail/repo/order-mail-content-storage";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { clearUnrelatedOriginal } from "~/server/domains/purchase-import/repo/gmail/persistence";
import { getConnectedRecords } from "~/server/generic/entity-links/repo/connected-records";

// Persisted-read failures: target deletion erases reviewed history/protection;
// an account move rewrites the reviewed account or hides current-account drift.
describe("reviewed Email financial evidence", () => {
  const ctx = withTestDb();

  it("preserves reviewed refund history and its original after account drift and target deletion", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic financial evidence owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const identity = {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-financial-mailbox",
      messageId: "synthetic-refund-message",
    };
    const originalId = crypto.randomUUID();
    const contentObjectKey = orderMailContentKey(
      originalId,
      crypto.randomUUID(),
    );
    await putOrderMailContent(
      productionOrderMailContentStorage,
      contentObjectKey,
      {
        snippet: null,
        bodyText: "Synthetic refund evidence",
        bodyHtml: null,
        headers: {},
      },
    );
    const [original] = await getDb(ctx.db)
      .insert(orderMail)
      .values({
        id: originalId,
        ledgerPartyId: party.id,
        rawChecksum: "a".repeat(64),
        contentObjectKey,
        hasRetainedText: true,
        hasRetainedBody: true,
      })
      .returning();
    if (!original) throw new Error("Synthetic original missing");
    const email = await insertWithShortcode(ctx.db, "email", {
      ...identity,
      orderMailId: original.id,
      checksum: original.rawChecksum,
      classification: "related",
      status: "completed",
    });
    const emailId = parseEntityId("email", email.id);
    const makeAccount = (name: string) =>
      insertWithShortcode(ctx.db, "financialAccount", {
        name,
        identity: { kind: "credit_card", network: "visa" },
      });
    const reviewed = await makeAccount("Synthetic reviewed card");
    const current = await makeAccount("Synthetic replacement card");
    const transaction = await insertWithShortcode(
      ctx.db,
      "financialTransaction",
      {
        accountId: reviewed.id,
        kind: "refund",
        status: "posted",
        amount: moneyToMinor(-12),
        postedDate: "2026-09-03",
      },
    );
    await decideEmailFinancialAssociation(ctx.db, ctx.actor, {
      emailId,
      evidenceChecksum: original.rawChecksum,
      transactionId: transaction.id,
      reviewedAccountId: reviewed.id,
      sourceAccountLabel: "Synthetic card ending 1234",
      reviewReason: "Matched refund and reviewed the statement account",
    });
    const [recorded] = await getDb(ctx.db)
      .select({ at: decision.at })
      .from(decision)
      .where(eq(decision.subject, `email:${emailId}`));
    if (!recorded) throw new Error("Synthetic financial decision missing");
    const reviewedAt = recorded.at;
    const expected = {
      transactionId: transaction.shortcode,
      reviewedAccountId: reviewed.shortcode,
      currentAccountId: reviewed.shortcode,
      sourceAccountLabel: "Synthetic card ending 1234",
      reviewReason: "Matched refund and reviewed the statement account",
      evidenceChecksum: original.rawChecksum,
      reviewedAt: reviewedAt.toISOString(),
      transactionDeleted: false,
      reviewedAccountDeleted: false,
      accountChanged: false,
    };
    const associations = () =>
      getConnectedRecords(ctx.db, {
        source: { entityKind: "email", entityId: email.shortcode },
        viewKey: "entity:financialTransaction",
      });
    expect(
      (await associations()).items.map((item) => item.target.entityId),
    ).toEqual([transaction.shortcode]);
    const inverse = await getConnectedRecords(ctx.db, {
      source: {
        entityKind: "financialTransaction",
        entityId: transaction.shortcode,
      },
      viewKey: "entity:email",
    });
    expect(inverse.items.map((item) => item.target.entityId)).toEqual([
      email.shortcode,
    ]);
    expect(await readEmailFinancialAssociations(ctx.db, emailId)).toEqual([
      expected,
    ]);
    expect(
      mailFinancialAssociation
        .array()
        .parse(await readEmailFinancialAssociations(ctx.db, emailId)),
    ).toEqual([expected]);
    expect(
      (await readEmailAssociations(ctx.db, email.shortcode, ctx.actor))
        .financialAssociations,
    ).toEqual([expected]);
    await updateBankTransactionsWhere(
      ctx.db,
      { accountId: current.id },
      eq(financialTransaction.id, transaction.id),
    );
    expect(await readEmailFinancialAssociations(ctx.db, emailId)).toEqual([
      {
        ...expected,
        currentAccountId: current.shortcode,
        accountChanged: true,
      },
    ]);
    await updateBankTransactionsWhere(
      ctx.db,
      { deletedAt: new Date() },
      eq(financialTransaction.id, transaction.id),
    );
    await getDb(ctx.db)
      .update(financialAccount)
      .set({ deletedAt: new Date() })
      .where(eq(financialAccount.id, reviewed.id));
    expect(await readEmailFinancialAssociations(ctx.db, emailId)).toEqual([
      {
        ...expected,
        currentAccountId: null,
        accountChanged: true,
        transactionDeleted: true,
        reviewedAccountDeleted: true,
      },
    ]);
    const blocks = await emailReviewReport(
      ctx.db,
      email.shortcode,
      null,
      ctx.actor,
    );
    expect((await associations()).items[0]?.target.label).toContain(
      "(deleted)",
    );
    const reviewedAccounts = await getConnectedRecords(ctx.db, {
      source: { entityKind: "email", entityId: email.shortcode },
      viewKey: "entity:financialAccount",
    });
    expect(reviewedAccounts.items.map((item) => item.target.entityId)).toEqual([
      reviewed.shortcode,
    ]);
    const rows = blocks.flatMap((block) =>
      block.kind === "records" ? block.rows : [],
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        entity: null,
        id: null,
        title: transaction.shortcode,
        at: reviewedAt.toISOString(),
        badges: expect.arrayContaining([
          expect.objectContaining({ tone: "warning" }),
        ]),
      }),
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        entity: null,
        id: null,
        title: reviewed.shortcode,
        badges: expect.arrayContaining([
          expect.objectContaining({ tone: "warning" }),
        ]),
      }),
    );
    expect(await hasAcceptedEmailAssociation(ctx.db, identity)).toBe(true);
    const storage = {
      put: async () => undefined,
      get: async () => new Uint8Array(),
      delete: async () => undefined,
    };
    expect(await clearUnrelatedOriginal(ctx.db, identity, storage)).toEqual({
      orderMailId: original.id,
      checksum: original.rawChecksum,
    });
    const [retained] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [party.id],
      mailboxId: identity.mailboxId,
      messageId: identity.messageId,
    });
    expect(retained?.content.bodyText).toBe("Synthetic refund evidence");
  });
});
