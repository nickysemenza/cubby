import { buildActorContext } from "@cubby/schemas/context";
import { parseEntityId, userId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  MAILBOX_RESEARCH_VERSION,
  mailFinancialAssociation,
} from "@cubby/schemas/mailbox-research";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  hasAcceptedEmailAssociation,
  readEmailAssociations,
} from "~/domains/email/server/repo/email";
import { emailFinancialAssociationsReadForTargets } from "~/domains/email/server/repo/email-decision-sql";
import { readEmailFinancialAssociations } from "~/domains/email/server/repo/email-financial-associations";
import { decideEmailFinancialAssociation } from "~/domains/email/server/repo/email-financial-decisions";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { emailReviewReport } from "~/domains/email/server/repo/report-email";
import { updateBankTransactionsWhere } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import { readRetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { recordDeletedHistoryEvent } from "~/domains/purchase-import/server/operations/gmail/discovery";
import { originalChecksum } from "~/domains/purchase-import/server/repo/gmail/checksum";
import { loadMailDiscoveryRead } from "~/domains/purchase-import/server/repo/gmail/discovery-run-read";
import { normalizeMessage } from "~/domains/purchase-import/server/repo/gmail/normalize";
import { clearUnrelatedOriginal } from "~/domains/purchase-import/server/repo/gmail/persistence";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/domains/purchase-import/server/repo/mail-source-identity";
import { ingestGmailMessages } from "~/domains/purchase-import/server/service/gmail/ingest";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  financialAccount,
  financialTransaction,
  mailHandlingReceipt,
  orderMail,
  run,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { getConnectedRecords } from "~/server/generic/entity-links/repo/connected-records";

// Reused verdicts need membership in every handling Run; later Email writes cannot rewrite those outcomes.
// Audit reads must page stored evidence, expose historical gaps, and refuse a foreign member.
const ctx = withTestDb();
function discoveryOwner(
  party: {
    id: NonNullable<typeof run.$inferSelect.ledgerPartyId>;
    shortcode: NonNullable<typeof run.$inferSelect.actorLedgerPartyShortcode>;
  },
  mailboxId: string,
) {
  return insertWithShortcode(ctx.db, "run", {
    purpose: "mail_discovery",
    trigger: "manual",
    status: "running",
    actorUserId: ctx.actor.userId,
    actorName: "Synthetic owner",
    actorEmail: "synthetic@example.invalid",
    actorLedgerPartyShortcode: party.shortcode,
    ledgerPartyId: party.id,
    input: mailboxDiscoveryInput.parse({
      mailboxId,
      scopedQueries: [],
      executionPolicy: "classification_only",
      emailAuditVersion: 1,
    }),
  });
}

it("retains reused discovery decisions without consuming queued reclassification or invoking inference", async () => {
  const party = await insertWithShortcode(ctx.db, "ledgerParty", {
    name: "Synthetic discovery owner",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const mailboxId = "synthetic-audit-mailbox";
  const message = {
    id: "synthetic-audit-message",
    threadId: "synthetic-audit-thread",
    payload: {
      mimeType: "text/plain",
      headers: [{ name: "From", value: "news@example.invalid" }],
      body: { data: Buffer.from("Synthetic newsletter").toString("base64url") },
    },
  };
  const checksum = await originalChecksum(normalizeMessage(mailboxId, message));
  const selected = await insertWithShortcode(ctx.db, "email", {
    ledgerPartyId: party.id,
    mailboxId,
    messageId: message.id,
    checksum,
    classification: "unrelated",
    classificationStage: "rule",
    classificationReason: "Synthetic newsletter rule",
    classificationVersion: MAILBOX_RESEARCH_VERSION,
    executionPolicy: "classification_only",
    status: "completed",
  });
  const frozen = await insertWithShortcode(ctx.db, "email", {
    ledgerPartyId: party.id,
    mailboxId,
    messageId: "synthetic-historical-message",
    checksum: "synthetic-historical-checksum",
    classification: "uncertain",
    classificationStage: "rule",
    classificationVersion: HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
    executionPolicy: "classification_only",
    status: "pending",
  });
  const reclassificationId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "mail_reclassify",
    trigger: "manual",
    execution: false,
    input: {
      kind: "mail_reclassify",
      mode: "relevance",
      mailboxId,
      emails: [{ emailId: selected.id, checksum }],
    },
  });
  const [initialReclassification] = await getDb(ctx.db)
    .select({ status: run.status })
    .from(run)
    .where(eq(run.id, reclassificationId));
  const owners = [];
  for (let index = 0; index < 2; index++) {
    const owner = await discoveryOwner(party, mailboxId);
    owners.push(owner);
    await ingestGmailMessages(
      ctx.db,
      {
        getMessage: async (id) => {
          expect(id).toBe(message.id);
          return message;
        },
        getAttachment: async () => ({}),
        listMessages: async () => ({}),
        listHistory: async () => ({}),
        getProfile: async () => ({ historyId: "1" }),
      },
      {
        ledgerPartyId: party.id,
        mailboxId,
        messageIds: [frozen.messageId, message.id],
        runId: owner.id,
        triage: async () => {
          throw new Error("Reused evidence must not invoke a model");
        },
      },
    );
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, owner.id));
  }
  const requests = await getDb(ctx.db)
    .select()
    .from(mailHandlingReceipt)
    .where(
      inArray(mailHandlingReceipt.runId, [
        ...owners.map((owner) => owner.id),
        reclassificationId,
      ]),
    );
  expect(requests.some((row) => row.runId === reclassificationId)).toBe(false);
  const [finalReclassification] = await getDb(ctx.db)
    .select({ status: run.status })
    .from(run)
    .where(eq(run.id, reclassificationId));
  expect(initialReclassification).toBeDefined();
  expect(finalReclassification).toEqual(initialReclassification);
  for (const owner of owners) {
    const handled = requests.filter((request) => request.runId === owner.id);
    expect(handled).toHaveLength(2);
    expect(handled.every((request) => request.receipt != null)).toBe(true);
  }
  await appendDecisionFixtures(ctx.db, ctx.actor, [
    {
      channel: "assignment",
      kind: "set",
      subject: `email:${selected.id}`,
      field: "classification",
      value: "related",
    },
    {
      channel: "assignment",
      kind: "set",
      subject: `email:${selected.id}`,
      field: "classificationReason",
      value: "Synthetic later member decision",
    },
  ]);
  await reconcileEmail(ctx.db, selected.id);
  await appendDecisionFixtures(ctx.db, ctx.actor, [
    {
      channel: "assignment",
      kind: "none",
      subject: `email:${frozen.id}`,
      field: "classification",
    },
    {
      channel: "assignment",
      kind: "none",
      subject: `email:${frozen.id}`,
      field: "classificationStage",
    },
  ]);
  await reconcileEmail(ctx.db, frozen.id);
  for (const owner of owners) {
    const ownerRef = { userId: ctx.actor.userId, ledgerPartyId: party.id };
    const read = await loadMailDiscoveryRead(
      ctx.db,
      owner.shortcode,
      ownerRef,
      { cursor: 0, limit: 1 },
    );
    expect(read?.emails).toMatchObject({
      coverage: "complete",
      total: 2,
      nextCursor: 1,
    });
    const next = await loadMailDiscoveryRead(
      ctx.db,
      owner.shortcode,
      ownerRef,
      { cursor: 1, limit: 1 },
    );
    expect(next?.emails.nextCursor).toBeNull();
    const items = [...read!.emails.items, ...next!.emails.items];
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: selected.shortcode,
          outcome: "reused",
          classification: "unrelated",
          ownershipAtExecution: { memberId: party.shortcode, mailboxId },
          current: expect.objectContaining({
            classification: "related",
            stage: "resolution",
          }),
        }),
        expect.objectContaining({
          id: frozen.shortcode,
          outcome: "frozen",
          classification: "uncertain",
          current: expect.objectContaining({
            classification: null,
            stage: null,
          }),
        }),
      ]),
    );
    expect(JSON.stringify(items)).not.toContain(selected.id);
    expect(JSON.stringify(items)).not.toContain(frozen.id);
  }
  const historicalId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "mail_discovery",
    trigger: "manual",
    execution: false,
    input: mailboxDiscoveryInput.parse({
      mailboxId,
      scopedQueries: [],
      executionPolicy: "classification_only",
      emailAuditVersion: 1,
    }),
  });
  await getDb(ctx.db)
    .update(run)
    .set({ status: "completed" })
    .where(eq(run.id, historicalId));
  const [historical] = await getDb(ctx.db)
    .select()
    .from(run)
    .where(eq(run.id, historicalId));
  expect(
    (
      await loadMailDiscoveryRead(ctx.db, historical!.shortcode, {
        userId: ctx.actor.userId,
        ledgerPartyId: party.id,
      })
    )?.emails,
  ).toMatchObject({ coverage: "complete", total: 0, items: [] });
  await expect(
    loadMailDiscoveryRead(ctx.db, owners[0]!.shortcode, {
      userId: userId.parse("synthetic-foreign"),
      ledgerPartyId: party.id,
    }),
  ).rejects.toThrow("does not belong");
});

it("records exact deleted history handling without inventing an Email, and preserves frozen skips", async () => {
  const party = await insertWithShortcode(ctx.db, "ledgerParty", {
    name: "Synthetic deletion owner",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const mailboxId = "synthetic-deletion-mailbox";
  const owner = await discoveryOwner(party, mailboxId);
  const current = await insertWithShortcode(ctx.db, "email", {
    ledgerPartyId: party.id,
    mailboxId,
    messageId: "synthetic-existing-deletion",
    checksum: "a".repeat(64),
    classification: "related",
    classificationStage: "rule",
    classificationVersion: MAILBOX_RESEARCH_VERSION,
    executionPolicy: "classification_only",
    status: "completed",
  });
  const frozen = await insertWithShortcode(ctx.db, "email", {
    ledgerPartyId: party.id,
    mailboxId,
    messageId: "synthetic-frozen-deletion",
    checksum: "b".repeat(64),
    classification: "uncertain",
    classificationStage: "rule",
    classificationVersion: HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
    executionPolicy: "classification_only",
    status: "pending",
  });
  for (const messageId of [
    current.messageId,
    frozen.messageId,
    "synthetic-never-saved",
  ])
    await recordDeletedHistoryEvent(ctx.db, {
      runId: owner.id,
      ledgerPartyId: party.id,
      mailboxId,
      messageId,
    });

  const rows = await getDb(ctx.db)
    .select()
    .from(email)
    .where(eq(email.mailboxId, mailboxId));
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.id === current.id)?.status).toBe("deleted");
  expect(rows.find((row) => row.id === frozen.id)?.status).toBe("pending");
  const read = await loadMailDiscoveryRead(ctx.db, owner.shortcode, {
    userId: ctx.actor.userId,
    ledgerPartyId: party.id,
  });
  expect(read?.emails.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: current.shortcode, outcome: "removed" }),
      expect.objectContaining({ id: frozen.shortcode, outcome: "frozen" }),
    ]),
  );
  expect(read?.emails.total).toBe(2);
});

it("does not count candidate extraction publication as another handled Email", async () => {
  const party = await insertWithShortcode(ctx.db, "ledgerParty", {
    name: "Synthetic preview owner",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const mailboxId = "synthetic-preview-mailbox";
  const owner = await discoveryOwner(party, mailboxId);
  const message = {
    id: "synthetic-preview-message",
    payload: {
      mimeType: "text/html",
      headers: [{ name: "From", value: "shop@example.invalid" }],
      body: {
        data: Buffer.from(
          '<script type="application/ld+json">{"@type":"Order","orderNumber":"SYNTHETIC-ORDER","seller":{"name":"Synthetic shop"},"priceCurrency":"USD","price":"8.00","orderedItem":{"name":"Synthetic basil","offers":{"price":"8.00","priceCurrency":"USD"}}}</script>',
        ).toString("base64url"),
      },
    },
  };
  await ingestGmailMessages(
    ctx.db,
    {
      getMessage: async () => message,
      getAttachment: async () => ({}),
      listMessages: async () => ({}),
      listHistory: async () => ({}),
      getProfile: async () => ({ historyId: "1" }),
    },
    {
      ledgerPartyId: party.id,
      mailboxId,
      messageIds: [message.id],
      runId: owner.id,
      triage: async () => "related",
      candidateChoice: async () => ({
        selectedIndex: 0,
        confidence: "high",
        probability: 0.95,
      }),
    },
  );
  const requests = await getDb(ctx.db)
    .select()
    .from(mailHandlingReceipt)
    .where(eq(mailHandlingReceipt.runId, owner.id));
  expect(requests).toHaveLength(1);
  expect(requests[0]?.receipt).toMatchObject({ outcome: "classified" });
});

// Persisted-read failures: target deletion erases reviewed history/protection;
// an account move rewrites the reviewed account or hides current-account drift.
describe("reviewed Email financial evidence", () => {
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
    const emailRecord = await insertWithShortcode(ctx.db, "email", {
      ...identity,
      orderMailId: original.id,
      checksum: original.rawChecksum,
      classification: "related",
      status: "completed",
    });
    const emailId = parseEntityId("email", emailRecord.id);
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
    const automatic = await insertWithShortcode(
      ctx.db,
      "financialTransaction",
      {
        accountId: current.id,
        kind: "refund",
        status: "posted",
        amount: moneyToMinor(-12),
        postedDate: "2026-09-03",
      },
    );
    await decideEmailFinancialAssociation(
      ctx.db,
      buildActorContext(ctx.actor.userId, "system"),
      {
        emailId,
        evidenceChecksum: original.rawChecksum,
        transactionId: automatic.id,
        matchedAccountId: current.id,
        sourceAccountLabel: "Synthetic automatic guess",
        proposedBy: "agent",
        authority: "automatic",
        match: {
          amountMinor: 1200,
          currency: "USD",
          paymentDate: "2026-09-03",
          accountRule: "card_last_four",
        },
      },
    );
    const claims = emailFinancialAssociationsReadForTargets([
      { field: "transactionId", ids: [transaction.id, automatic.id] },
      { field: "accountId", id: sql`${reviewed.id}::uuid` },
    ]);
    const readClaims = () =>
      getDb(ctx.db)
        .select({
          transactionId: claims.transactionId,
          reviewedAccountId: claims.reviewedAccountId,
        })
        .from(claims)
        .where(eq(claims.emailId, emailId));
    expect(await readClaims()).toEqual([
      { transactionId: automatic.id, reviewedAccountId: null },
    ]);
    await decideEmailFinancialAssociation(ctx.db, ctx.actor, {
      emailId,
      evidenceChecksum: original.rawChecksum,
      transactionId: transaction.id,
      reviewedAccountId: reviewed.id,
      sourceAccountLabel: "Synthetic card ending 1234",
      reviewReason: "Matched refund and reviewed the statement account",
    });
    expect(await readClaims()).toEqual([
      { transactionId: transaction.id, reviewedAccountId: reviewed.id },
    ]);
    const [recorded] = await getDb(ctx.db)
      .select({ at: decision.at })
      .from(decision)
      .where(
        and(
          eq(decision.subject, `email:${emailId}`),
          eq(
            decision.field,
            `financial:${original.rawChecksum}:${transaction.id}`,
          ),
        ),
      );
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
        source: { entityKind: "email", entityId: emailRecord.shortcode },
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
      emailRecord.shortcode,
    ]);
    const projected = await readEmailFinancialAssociations(ctx.db, emailId);
    expect(projected).toEqual([expected]);
    expect(mailFinancialAssociation.array().parse(projected)).toEqual([
      expected,
    ]);
    expect(
      (await readEmailAssociations(ctx.db, emailRecord.shortcode, ctx.actor))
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
      emailRecord.shortcode,
      null,
      ctx.actor,
    );
    expect((await associations()).items[0]?.target.label).toContain(
      "(deleted)",
    );
    const reviewedAccounts = await getConnectedRecords(ctx.db, {
      source: { entityKind: "email", entityId: emailRecord.shortcode },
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
