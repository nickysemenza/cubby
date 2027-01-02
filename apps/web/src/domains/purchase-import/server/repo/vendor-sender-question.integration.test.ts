import {
  parseEntityId,
  parseShortcodeFor,
  runEntityId,
  userId,
  type UserId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import {
  answerNeedsYouCluster,
  answerNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/answer-needs-you";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { settleMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { purchaseImportHandlers } from "~/domains/purchase-import/server/operations/purchase-import.server";
import {
  importPendingEmails,
  startMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-run";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import {
  setSenderAttribution,
  undoSenderAttribution,
} from "~/domains/purchase-import/server/repo/sender-attribution";
import {
  proposeVendorSenderQuestion,
  pruneInvalidOpenVendorSenderQuestions,
  reconcilePrimaryVendorSenderQuestion,
  syncVendorSenderNeedsYouForEmail,
  VENDOR_SENDER_CLUSTER_KEY,
  vendorSenderDedupeKey,
} from "~/domains/purchase-import/server/repo/vendor-sender-question";
import * as vendorSenderQuestionModule from "~/domains/purchase-import/server/repo/vendor-sender-question";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { senderProofVendors } from "~/domains/purchase-money/server/repo/sender-vendors";
import { vendorHandlers } from "~/domains/vendor/server/operations.server";
import { machineryHandlers } from "~/domains/work/server/operations/machinery.server";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { user } from "~/server/db/auth.schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { withMoneyLock, withMoneyScope } from "~/server/db/money-lock";
import {
  account,
  auditLog,
  email as emailTable,
  emailPurchaseLink,
  run,
  runOperation,
  vendor as vendorTable,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { AppError } from "~/server/errors/app-error";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { memberSessionAgent } from "~/server/lib/member-actor";
import { logTestDatabaseQueries } from "~/server/testing/log-database-queries";
import { createTestRequestContext } from "~/server/testing/request-context";
import * as backgroundJobs from "~/server/worker/background-jobs";

describe("typed vendor_sender Needs You questions and sender attribution undo", () => {
  const ctx = withTestDb();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function seedMemberAndMailbox(mailboxId = "synthetic-mailbox") {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Household Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    return { party, mailboxId };
  }

  async function seedSecondaryMemberAndMailbox(input: {
    name: string;
    email: string;
    mailboxId: string;
  }) {
    const q = getDb(ctx.db);
    const memberUserId = userId.parse(crypto.randomUUID());
    await q.insert(user).values({
      id: memberUserId,
      name: input.name,
      email: input.email,
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: input.name,
      kind: "member",
      userId: memberUserId,
    });
    await q.insert(account).values({
      id: crypto.randomUUID(),
      accountId: input.mailboxId,
      providerId: "google",
      userId: memberUserId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId: input.mailboxId, enabled: true });
    return { userId: memberUserId, party, mailboxId: input.mailboxId };
  }

  async function expectRejectedAndDismissed(
    questionId: typeof needsYouQuestion.$inferSelect.id,
    vendorId: typeof vendorTable.$inferSelect.id,
    partyId: ReturnType<typeof parseEntityId<"ledgerParty">>,
  ) {
    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId,
          actionId: `confirm_vendor_sender:${vendorId}`,
        },
        { memberPartyId: partyId },
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    expect(
      (
        await getDb(ctx.db)
          .select({ status: needsYouQuestion.status })
          .from(needsYouQuestion)
          .where(eq(needsYouQuestion.id, questionId))
      )[0]?.status,
    ).toBe("dismissed");
    expect(
      (
        await getDb(ctx.db)
          .select({ senders: vendorTable.orderEmailSenders })
          .from(vendorTable)
          .where(eq(vendorTable.id, vendorId))
      )[0]?.senders,
    ).toEqual([]);
  }

  async function settleUnresolvedIdentityEmail(input: {
    partyId: ReturnType<typeof parseEntityId<"ledgerParty">>;
    mailboxId: string;
    messageId: string;
    sender: string;
    subject: string;
    checksum: string;
    claimSenderVendor?: { id: string; name: string } | null;
    waitingOnVendorId?: string;
    /** The mailbox's member, when not the signed-in one. */
    userId?: UserId;
  }) {
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: input.partyId,
      mailboxId: input.mailboxId,
      messageId: input.messageId,
      sender: input.sender,
      subject: input.subject,
      receivedAt: new Date("2026-10-01T15:00:00Z"),
      checksum: input.checksum,
      content: {
        snippet: "Order confirmation",
        bodyText: "Synthetic order #1001 total $45.00",
        bodyHtml: null,
      },
    });
    const [started] = await startMailImport(ctx.db, {
      ledgerPartyId: input.partyId,
      userId: input.userId ?? ctx.actor.userId,
      mailboxId: input.mailboxId,
      messageIds: [mail.id],
    });
    if (!started) throw new Error("Expected mail_import Run");

    if (input.claimSenderVendor !== undefined) {
      await getDb(ctx.db)
        .insert(runOperation)
        .values({
          runId: started.runId,
          operationId: `claim:${input.messageId}`,
          kind: "claim_next_work",
          inputFingerprint: input.checksum,
          state: "completed",
          result: {
            email: {
              mailboxId: mail.mailboxId,
              messageId: mail.messageId,
              checksum: mail.rawChecksum,
            },
            known: {
              senderVendor: input.claimSenderVendor,
            },
          },
          completedAt: new Date(),
        });
    }

    await settleMail(ctx.db, {
      mail,
      importRunId: started.runId,
      status: "unsettled",
      detail: "Missing sender attribution proof for candidate retailer.",
      judgment: {
        kind: "unresolved",
        category: "identity_ambiguity",
        reason: "Missing sender attribution proof for candidate retailer.",
        waitingOn: input.waitingOnVendorId
          ? {
              kind: "order",
              vendorId: input.waitingOnVendorId,
              orderId: `ORD-${input.messageId}`,
            }
          : null,
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", endedAt: new Date() })
      .where(eq(run.id, started.runId));
    const [emailRow] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id))
      .limit(1);
    return { mail, runId: started.runId, emailRow: emailRow! };
  }

  it("produces one deduped vendor_sender question for unresolved identity_ambiguity holds, rejects bulk confirmation, confirms with after-commit wake, and re-admits eligible mail once", async () => {
    const discoverySpy = vi
      .spyOn(backgroundJobs, "enqueuePurchaseDiscovery")
      .mockResolvedValue(true);
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    const { party, mailboxId } = await seedMemberAndMailbox();
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Sporting Goods",
      website: "https://synthetic-sporting-goods.example",
      orderEmailSenders: [],
    });

    const first = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-sport-1",
      sender:
        "Synthetic Sporting Goods <from@notifications.synth-sport.example>",
      subject: "Your Synthetic Sporting Goods order #1001",
      checksum: "1".repeat(64),
      claimSenderVendor: null,
    });

    const second = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-sport-2",
      sender:
        "Synthetic Sporting Goods <from@notifications.synth-sport.example>",
      subject: "Your Synthetic Sporting Goods order #1002",
      checksum: "2".repeat(64),
      claimSenderVendor: null,
    });

    // Duplicate proposal dedupes to one open question with unblocksCount = 2.
    const dbRows = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(dbRows).toHaveLength(1);
    // Senders are the household's, whoever's mailbox raised the question.
    expect(dbRows[0]).toMatchObject({
      memberPartyId: null,
      primaryEntity: "email",
    });
    expect(dbRows[0]?.dedupeKey).toBe(
      vendorSenderDedupeKey(
        "from@notifications.synth-sport.example",
        seller.entityId,
      ),
    );

    const listed = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: party.id,
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
    });
    expect(listed.items).toHaveLength(1);
    const card = listed.items[0]!;
    expect(card.kind).toBe("vendor_sender");
    if (card.kind !== "vendor_sender")
      throw new Error("Expected vendor_sender");
    expect(card.senderAddress).toBe("from@notifications.synth-sport.example");
    expect(card.secondaryRef).toMatchObject({
      entity: "vendor",
      id: seller.output.id,
      label: "Synthetic Sporting Goods",
    });
    expect(card.missingFact?.unblocksCount).toBe(2);
    expect(card.actions.map((a) => a.kind)).toEqual([
      "confirm_vendor_sender",
      "dismiss",
    ]);

    const confirmAction = card.actions.find(
      (a) => a.kind === "confirm_vendor_sender",
    )!;
    const dismissAction = card.actions.find((a) => a.kind === "dismiss")!;

    // Bulk confirmation and bulk dismissal are strictly disabled for vendor_sender.
    await expect(
      answerNeedsYouCluster(
        ctx.db,
        ctx.actor,
        { memberPartyId: party.id },
        {
          clusterKey: VENDOR_SENDER_CLUSTER_KEY,
          actionId: confirmAction.id,
          questionIds: [card.id],
        },
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    await expect(
      answerNeedsYouCluster(
        ctx.db,
        ctx.actor,
        { memberPartyId: party.id },
        {
          clusterKey: VENDOR_SENDER_CLUSTER_KEY,
          actionId: dismissAction.id,
          questionIds: [card.id],
        },
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    const runsBeforeConfirm = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.purpose, "mail_import"));
    expect(runsBeforeConfirm).toHaveLength(2);

    // Per-card confirmation verifies the sender, logs full audit, wakes
    // purchase-discovery after commit, and does NOT synchronously admit mail.
    const answerResult = await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      { questionId: card.id, actionId: confirmAction.id },
      { memberPartyId: party.id },
    );
    expect(answerResult).toMatchObject({
      questionId: card.id,
      actionId: confirmAction.id,
      kind: "confirm_vendor_sender",
      notice:
        "Confirmed from@notifications.synth-sport.example for Synthetic Sporting Goods.",
    });
    expect(discoverySpy.mock.calls).toEqual([
      ["mail"],
      ["targeted", { delaySeconds: 300, at: expect.any(Number) }],
    ]);

    // No synchronous nested mail_import admission inside answerNeedsYouQuestion.
    const runsRightAfterConfirm = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.purpose, "mail_import"));
    expect(runsRightAfterConfirm).toHaveLength(2);

    const [updatedVendor] = await getDb(ctx.db)
      .select({
        senders: vendorTable.orderEmailSenders,
        policies: vendorTable.orderEmailSenderPolicies,
      })
      .from(vendorTable)
      .where(eq(vendorTable.id, seller.entityId));
    expect(updatedVendor).toEqual({
      senders: ["from@notifications.synth-sport.example"],
      policies: { "from@notifications.synth-sport.example": "confirmed" },
    });

    // Existing sender-revision recheck re-admits the waiting emails ONCE.
    await importPendingEmails(ctx.db);
    const runsAfterFirstRecheck = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.purpose, "mail_import"));
    expect(runsAfterFirstRecheck.length).toBeGreaterThan(2);

    const [firstAfter] = await getDb(ctx.db)
      .select({ runId: emailTable.runId })
      .from(emailTable)
      .where(eq(emailTable.id, first.emailRow.id));
    const [secondAfter] = await getDb(ctx.db)
      .select({ runId: emailTable.runId })
      .from(emailTable)
      .where(eq(emailTable.id, second.emailRow.id));
    expect(firstAfter?.runId).not.toBe(first.runId);
    expect(secondAfter?.runId).not.toBe(second.runId);

    // Second recheck pass does NOT re-admit either email again.
    const runCountAfterFirst = runsAfterFirstRecheck.length;
    await importPendingEmails(ctx.db);
    const runsAfterSecondRecheck = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.purpose, "mail_import"));
    expect(runsAfterSecondRecheck).toHaveLength(runCountAfterFirst);
  });

  it("rejects broadcast, free-mail, shared-platform, excluded, already-verified, and link-only emails in producer and answer handler", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox("box-reject");
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Reject Check Store",
      website: "https://synthetic-reject-store.example",
      orderEmailSenders: ["already@synth-verified.example"],
    });
    await getDb(ctx.db)
      .update(vendorTable)
      .set({
        orderEmailSenderPolicies: {
          "already@synth-verified.example": "confirmed",
          "blocked@synth-excluded.example": "excluded",
        },
      })
      .where(eq(vendorTable.id, seller.entityId));

    const blockedCases = [
      {
        id: "broadcast",
        sender: "Synthetic Reject Check Store <noreply@order.online>",
        checksum: "a".repeat(64),
      },
      {
        id: "freemail",
        sender: "Synthetic Reject Check Store <shopper@gmail.com>",
        checksum: "b".repeat(64),
      },
      {
        id: "shared-platform",
        sender: "Synthetic Reject Check Store <orders@shopifyemail.com>",
        checksum: "c".repeat(64),
      },
      {
        id: "excluded",
        sender: "Synthetic Reject Check Store <blocked@synth-excluded.example>",
        checksum: "d".repeat(64),
      },
      {
        id: "verified",
        sender: "Synthetic Reject Check Store <already@synth-verified.example>",
        checksum: "e".repeat(64),
      },
      {
        id: "link-only",
        sender: "Synthetic Reject Check Store <orders@synth-linkonly.example>",
        checksum: "f".repeat(64),
        claimSenderVendor: {
          id: seller.output.id,
          name: "Synthetic Reject Check Store",
        },
      },
    ];

    for (const item of blockedCases) {
      const settled = await settleUnresolvedIdentityEmail({
        partyId: party.id,
        mailboxId,
        messageId: `msg-${item.id}`,
        sender: item.sender,
        subject: "Synthetic Reject Check Store order",
        checksum: item.checksum,
        claimSenderVendor: item.claimSenderVendor ?? null,
      });
      const explicit = await proposeVendorSenderQuestion(ctx.db, {
        emailId: settled.emailRow.id,
        candidateVendorId: seller.entityId,
      });
      expect(explicit, `Expected no proposal for ${item.id}`).toBeNull();
    }

    expect(
      await getDb(ctx.db)
        .select()
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.kind, "vendor_sender")),
    ).toHaveLength(0);

    // Answer handler also refuses excluded & broadcast senders even on a pre-seeded row.
    const seedMail = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-stale-answer",
      sender: "Synthetic Reject Check Store <fresh@synth-guard.example>",
      subject: "Synthetic Reject Check Store order",
      checksum: "9".repeat(64),
      claimSenderVendor: null,
    });
    const openRow = await proposeVendorSenderQuestion(ctx.db, {
      emailId: seedMail.emailRow.id,
      candidateVendorId: seller.entityId,
    });
    expect(openRow).not.toBeNull();

    // Exclude the sender on another Vendor before the member clicks confirm.
    const otherVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Excluder Vendor",
    });
    await getDb(ctx.db)
      .update(vendorTable)
      .set({
        orderEmailSenderPolicies: {
          "fresh@synth-guard.example": "excluded",
        },
      })
      .where(eq(vendorTable.id, otherVendor.entityId));

    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: openRow!.id,
          actionId: `confirm_vendor_sender:${seller.entityId}`,
        },
        { memberPartyId: party.id },
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Broadcast sender row is also refused at answer time.
    const broadcastQuestion = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `vendor_sender:noreply@order.online:${seller.entityId}`,
      kind: "vendor_sender",
      urgency: "missing_fact",
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
      prompt: "Synthetic broadcast test",
      primaryEntity: "email",
      primaryEntityId: seedMail.emailRow.id,
      primaryShortcode: seedMail.emailRow.shortcode,
      secondaryEntity: "vendor",
      secondaryEntityId: seller.entityId,
      secondaryShortcode: seller.output.id,
      memberPartyId: party.id,
      actions: [
        {
          id: `confirm_vendor_sender:${seller.entityId}`,
          label: "Confirm",
          kind: "confirm_vendor_sender",
          payload: {
            sender: "noreply@order.online",
            vendorId: seller.output.id,
          },
        },
      ],
      metadata: { senderAddress: "noreply@order.online" },
    });
    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: broadcastQuestion!.id,
          actionId: `confirm_vendor_sender:${seller.entityId}`,
        },
        { memberPartyId: party.id },
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
  });

  it("refuses conflicting ownership when another Vendor claims the sender before confirmation", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox("box-conflict");
    const candidate = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Candidate Merchant",
      website: "https://candidate-merchant.example",
    });
    const rival = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Rival Merchant",
      website: "https://rival-merchant.example",
    });

    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-conflict-1",
      sender: "Synthetic Candidate Merchant <orders@synth-conflict.example>",
      subject: "Synthetic Candidate Merchant order",
      checksum: "3".repeat(64),
      claimSenderVendor: null,
    });

    const [question] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(question).toBeDefined();

    // Rival claims the sender before the member confirms the question.
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender: "orders@synth-conflict.example",
          vendorId: parseShortcodeFor("vendor", rival.output.id),
          expectedVendorIds: [],
        },
        ctx.actor,
      ),
    );

    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: question!.id,
          actionId: `confirm_vendor_sender:${candidate.entityId}`,
        },
        { memberPartyId: party.id },
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Rival keeps ownership, candidate remains unchanged, and stale question is closed.
    const [attribution] = await readSenderAttributions(ctx.db, [
      "orders@synth-conflict.example",
    ]);
    expect(attribution).toMatchObject({
      state: "verified",
      vendorId: rival.output.id,
    });
    const [closedQuestion] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(closedQuestion?.status).toBe("dismissed");
  });

  it("dismisses without attaching the sender and never re-opens the dismissed pair while allowing another Vendor", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox("box-dismiss");
    const wrongVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Wrong Retailer",
      website: "https://wrong-retailer.example",
    });
    const rightVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Right Retailer",
      website: "https://right-retailer.example",
    });

    const settled = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-dismiss-1",
      sender: "Synthetic Wrong Retailer <notices@synth-dismiss.example>",
      subject: "Synthetic Wrong Retailer order",
      checksum: "4".repeat(64),
      claimSenderVendor: null,
    });

    const [question] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(question).toBeDefined();

    const dismissed = await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: question!.id,
        actionId: `dismiss_vendor_sender:${wrongVendor.entityId}`,
      },
      { memberPartyId: party.id },
    );
    expect(dismissed).toMatchObject({
      kind: "dismiss",
      notice: "Dismissed without attaching the sender.",
    });

    const [vendorAfterDismiss] = await getDb(ctx.db)
      .select({
        senders: vendorTable.orderEmailSenders,
        policies: vendorTable.orderEmailSenderPolicies,
      })
      .from(vendorTable)
      .where(eq(vendorTable.id, wrongVendor.entityId));
    expect(vendorAfterDismiss).toEqual({ senders: [], policies: {} });

    const [dismissedRow] = await getDb(ctx.db)
      .select({
        status: needsYouQuestion.status,
        answeredByUserId: needsYouQuestion.answeredByUserId,
        answeredActionId: needsYouQuestion.answeredActionId,
      })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(dismissedRow).toEqual({
      status: "dismissed",
      answeredByUserId: ctx.actor.userId,
      answeredActionId: `dismiss_vendor_sender:${wrongVendor.entityId}`,
    });

    // Re-proposing the dismissed (sender, wrongVendor) pair does NOT re-open it.
    expect(
      await proposeVendorSenderQuestion(ctx.db, {
        emailId: settled.emailRow.id,
        candidateVendorId: wrongVendor.entityId,
      }),
    ).toBeNull();

    // Proposing a different live Vendor for the same sender DOES open cleanly.
    const alternate = await proposeVendorSenderQuestion(ctx.db, {
      emailId: settled.emailRow.id,
      candidateVendorId: rightVendor.entityId,
    });
    expect(alternate).not.toBeNull();
    expect(alternate?.secondaryEntityId).toBe(rightVendor.entityId);
  });

  it("audits and cleanly undoes both orderEmailSenders and orderEmailSenderPolicies, and refuses stale undo", async () => {
    const sender = "receipts@synth-undo.example";
    const alpha = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Undo Alpha",
      orderEmailSenders: [],
    });
    const beta = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Undo Beta",
      orderEmailSenders: [],
    });

    // 1. Confirm sender on Alpha from empty state, verify audit captures both fields, then undo.
    const firstReceipt = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender,
          vendorId: parseShortcodeFor("vendor", alpha.output.id),
          expectedVendorIds: [],
        },
        ctx.actor,
      ),
    );
    expect(firstReceipt.entries).toHaveLength(1);

    const [auditRow] = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "vendor"),
          eq(auditLog.entityId, alpha.entityId),
        ),
      )
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(1);
    expect(auditRow?.changes).toMatchObject({
      orderEmailSenders: { from: [], to: [sender] },
      orderEmailSenderPolicies: {
        from: {},
        to: { [sender]: "confirmed" },
      },
    });

    const undoneFirst = await withTransaction(ctx.db, (tx) =>
      undoSenderAttribution(
        tx,
        {
          sender,
          auditEntryKeys: firstReceipt.entries.map((e) => e.auditEntryKey),
        },
        ctx.actor,
      ),
    );
    expect(undoneFirst).toEqual({
      operationId: firstReceipt.operationId,
      sender,
      restoredVendorIds: [alpha.entityId],
      restoredVendorShortcodes: [parseShortcodeFor("vendor", alpha.output.id)],
      replayed: false,
    });

    const [alphaAfterFirstUndo] = await getDb(ctx.db)
      .select({
        senders: vendorTable.orderEmailSenders,
        policies: vendorTable.orderEmailSenderPolicies,
      })
      .from(vendorTable)
      .where(eq(vendorTable.id, alpha.entityId));
    expect(alphaAfterFirstUndo).toEqual({ senders: [], policies: {} });

    // Idempotent replay of an already-undone entry is a no-op.
    const replayed = await withTransaction(ctx.db, (tx) =>
      undoSenderAttribution(
        tx,
        {
          sender,
          auditEntryKeys: firstReceipt.entries.map((e) => e.auditEntryKey),
        },
        ctx.actor,
      ),
    );
    expect(replayed.replayed).toBe(true);

    // 2. Reassign from Alpha -> Beta, then undo restores BOTH Vendors' senders and policies.
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender,
          vendorId: parseShortcodeFor("vendor", alpha.output.id),
          expectedVendorIds: [],
        },
        ctx.actor,
      ),
    );
    const moveReceipt = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender,
          vendorId: parseShortcodeFor("vendor", beta.output.id),
          expectedVendorIds: [parseShortcodeFor("vendor", alpha.output.id)],
        },
        ctx.actor,
      ),
    );
    expect(moveReceipt.entries).toHaveLength(2);

    const undoneMove = await withTransaction(ctx.db, (tx) =>
      undoSenderAttribution(
        tx,
        {
          sender,
          auditEntryKeys: moveReceipt.entries.map((e) => e.auditEntryKey),
        },
        ctx.actor,
      ),
    );
    expect(undoneMove.replayed).toBe(false);

    const rowsAfterMoveUndo = await getDb(ctx.db)
      .select({
        id: vendorTable.id,
        senders: vendorTable.orderEmailSenders,
        policies: vendorTable.orderEmailSenderPolicies,
      })
      .from(vendorTable)
      .where(inArray(vendorTable.id, [alpha.entityId, beta.entityId]));
    const byId = new Map(rowsAfterMoveUndo.map((r) => [r.id, r]));
    expect(byId.get(alpha.entityId)).toEqual({
      id: alpha.entityId,
      senders: [sender],
      policies: { [sender]: "confirmed" },
    });
    expect(byId.get(beta.entityId)).toEqual({
      id: beta.entityId,
      senders: [],
      policies: {},
    });

    // 3. Dependency check: a later mutation makes undo fail with RECORD_WORK_STALE.
    const thirdReceipt = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender,
          vendorId: parseShortcodeFor("vendor", beta.output.id),
          expectedVendorIds: [parseShortcodeFor("vendor", alpha.output.id)],
        },
        ctx.actor,
      ),
    );
    // Subsequent write mutates Beta's sender list.
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender: "other@synth-undo.example",
          vendorId: parseShortcodeFor("vendor", beta.output.id),
          expectedVendorIds: [],
        },
        ctx.actor,
      ),
    );
    await expect(
      withTransaction(ctx.db, (tx) =>
        undoSenderAttribution(
          tx,
          {
            sender,
            auditEntryKeys: thirdReceipt.entries.map((e) => e.auditEntryKey),
          },
          ctx.actor,
        ),
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
  });

  it("auto-dismisses instead of re-pointing a settled primary Email to a purchaser-hold or different-vendor Email, and re-points only to an eligible same-vendor Email", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox("box-replace");
    const vendorA = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Alpine Supply",
      website: "https://alpine-supply.example",
    });
    await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Canyon Outfitters",
      website: "https://canyon-outfitters.example",
    });
    const sharedSender = "orders@notifications.shared-courier.example";

    // Primary Email E1: valid identity_ambiguity hold matching Vendor A via subject.
    const primary = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-replace-primary",
      sender: sharedSender,
      subject: "Your Synthetic Alpine Supply order #4001",
      checksum: "5".repeat(64),
      claimSenderVendor: null,
    });

    // Unrelated Email E2: same sender & subject, but held for purchaser (NOT missing sender proof).
    const purchaserMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-replace-purchaser",
      sender: sharedSender,
      subject: "Your Synthetic Alpine Supply order #4002",
      receivedAt: new Date("2026-10-02T15:00:00Z"),
      checksum: "6".repeat(64),
      content: {
        snippet: "Order confirmation",
        bodyText: "Synthetic order #4002 total $60.00",
        bodyHtml: null,
      },
    });
    const [purchaserRun] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId,
      messageIds: [purchaserMail.id],
    });
    await settleMail(ctx.db, {
      mail: purchaserMail,
      importRunId: purchaserRun!.runId,
      status: "unsettled",
      detail: "Multiple household members could have placed this order.",
      judgment: {
        kind: "unresolved",
        category: "member_decision",
        reason: "Multiple household members could have placed this order.",
        question: "purchaser",
        waitingOn: null,
      },
    });

    // Different-vendor Email E3: same sender, unresolved identity_ambiguity, but matches Vendor B.
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-replace-other-vendor",
      sender: sharedSender,
      subject: "Your Synthetic Canyon Outfitters order #4003",
      checksum: "7".repeat(64),
      claimSenderVendor: null,
    });

    const [openForA] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, vendorA.entityId),
        ),
      );
    expect(openForA).toBeDefined();
    expect(openForA?.primaryEntityId).toBe(primary.emailRow.id);
    expect(openForA?.metadata).toMatchObject({
      emailChecksum: primary.emailRow.checksum,
    });

    // Settling primary E1 must NOT pick E2 (purchaser hold) or E3 (Vendor B): Q must auto-dismiss.
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, primary.emailRow.id));
    await reconcileEmail(ctx.db, primary.emailRow.id);

    const [afterSettleA] = await getDb(ctx.db)
      .select({
        status: needsYouQuestion.status,
        primaryEntityId: needsYouQuestion.primaryEntityId,
      })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, openForA!.id));
    expect(afterSettleA?.status).toBe("dismissed");

    // Positive control: when a second eligible same-vendor Email exists, settling the primary re-points to it.
    const vendorC = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Harbor Gear",
      website: "https://harbor-gear.example",
    });
    const harborSender = "orders@notifications.harbor-mailer.example";
    const harbor1 = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-harbor-1",
      sender: harborSender,
      subject: "Your Synthetic Harbor Gear order #5001",
      checksum: "8".repeat(64),
      claimSenderVendor: null,
    });
    const harbor2 = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-harbor-2",
      sender: harborSender,
      subject: "Your Synthetic Harbor Gear order #5002",
      checksum: "c".repeat(64),
      claimSenderVendor: null,
    });
    const [openForC] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, vendorC.entityId),
        ),
      );
    expect(openForC?.primaryEntityId).toBe(harbor2.emailRow.id);

    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, harbor2.emailRow.id));
    await reconcileEmail(ctx.db, harbor2.emailRow.id);

    const [repointedC] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, openForC!.id));
    expect(repointedC?.status).toBe("open");
    expect(repointedC?.primaryEntityId).toBe(harbor1.emailRow.id);
    expect(repointedC?.metadata).toMatchObject({
      emailChecksum: harbor1.emailRow.checksum,
      emailSubject: "Your Synthetic Harbor Gear order #5001",
      missingFact: { unblocksCount: 1 },
    });
  });

  it("rejects and closes a stale vendor_sender question without attaching the sender when Email checksum, hold, links, or candidate changed", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox("box-stale");

    // 1. Checksum changed after question opened.
    const sellerChecksum = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Checksum Merchant",
    });
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-stale-checksum",
      sender: "Synthetic Checksum Merchant <orders@synth-checksum.example>",
      subject: "Synthetic Checksum Merchant order #1",
      checksum: "1".repeat(63) + "a",
      claimSenderVendor: null,
    });
    const [qChecksum] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerChecksum.entityId),
        ),
      );
    expect(qChecksum).toBeDefined();
    // Simulate a question opened against an earlier Email checksum before the Email refreshed.
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({
        metadata: {
          ...qChecksum!.metadata,
          emailChecksum: "1".repeat(63) + "0",
        },
      })
      .where(eq(needsYouQuestion.id, qChecksum!.id));
    await expectRejectedAndDismissed(
      qChecksum!.id,
      sellerChecksum.entityId,
      party.id,
    );

    // 2. Hold changed (newer outcome is purchaser hold instead of identity_ambiguity).
    const sellerHold = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Hold Merchant",
    });
    const mailHold = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-stale-hold",
      sender: "Synthetic Hold Merchant <orders@synth-hold.example>",
      subject: "Synthetic Hold Merchant order #2",
      checksum: "2".repeat(63) + "a",
      claimSenderVendor: null,
    });
    const [qHold] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerHold.entityId),
        ),
      );
    expect(qHold).toBeDefined();
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: mailHold.runId,
        operationId: "outcome:changed-to-purchaser",
        kind: "target_outcome",
        inputFingerprint: mailHold.emailRow.checksum,
        state: "completed",
        result: {
          target: { entityKind: "email", entityId: mailHold.emailRow.id },
          mailOutcome: {
            checksum: mailHold.emailRow.checksum,
            judgment: {
              kind: "unresolved",
              category: "member_decision",
              reason: "Purchaser ambiguous now.",
              question: "purchaser",
              waitingOn: null,
            },
          },
        },
        completedAt: new Date(Date.now() + 60_000),
      });
    await expectRejectedAndDismissed(qHold!.id, sellerHold.entityId, party.id);

    // 3. Links changed (Email became linked to a Purchase).
    const sellerLink = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Link Merchant",
    });
    const mailLink = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-stale-link",
      sender: "Synthetic Link Merchant <orders@synth-link.example>",
      subject: "Synthetic Link Merchant order #3",
      checksum: "3".repeat(63) + "a",
      claimSenderVendor: null,
    });
    const [qLink] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerLink.entityId),
        ),
      );
    expect(qLink).toBeDefined();
    const linkedPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: sellerLink.entityId,
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: mailLink.emailRow.id,
      purchaseId: linkedPurchase.id,
      kind: "linked",
      source: "member",
      ownerEligible: true,
    });
    await expectRejectedAndDismissed(qLink!.id, sellerLink.entityId, party.id);

    // 4. Candidate changed (another Vendor now claims the sender's browserDomain).
    const sellerCandidate = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Candidate Forge",
    });
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-stale-candidate",
      sender: "Synthetic Candidate Forge <orders@synth-candidate.example>",
      subject: "Synthetic Candidate Forge order #4",
      checksum: "4".repeat(63) + "a",
      claimSenderVendor: null,
    });
    const [qCandidate] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerCandidate.entityId),
        ),
      );
    expect(qCandidate).toBeDefined();
    await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Competing Forge",
      browserDomains: ["synth-candidate.example"],
    });
    await expectRejectedAndDismissed(
      qCandidate!.id,
      sellerCandidate.entityId,
      party.id,
    );
  });

  it("rejects partial A->B receipts and unrelated sender audit entries, and undoes via the production member endpoint", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    const { party, mailboxId } = await seedMemberAndMailbox("box-prod-undo");
    const opReq = <T>(data: T) => {
      const requestContext = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      return {
        data,
        request: {
          principal: systemPrincipal(requestContext),
          signal: new AbortController().signal,
          headers: new Headers(),
        },
      };
    };

    const vendorA = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Undo Origin",
      orderEmailSenders: [],
    });
    const vendorB = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Undo Destination",
      orderEmailSenders: [],
    });
    const sender = "orders@synth-move-undo.example";

    // (a) A -> B reassignment: partial receipt (only B or only A) MUST be rejected; full receipt restores both.
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender,
          vendorId: parseShortcodeFor("vendor", vendorA.output.id),
          expectedVendorIds: [],
        },
        ctx.actor,
      ),
    );
    const moveReceipt = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender,
          vendorId: parseShortcodeFor("vendor", vendorB.output.id),
          expectedVendorIds: [parseShortcodeFor("vendor", vendorA.output.id)],
        },
        ctx.actor,
      ),
    );
    expect(moveReceipt.entries).toHaveLength(2);
    expect(moveReceipt.fromVendorId).toBe(vendorA.entityId);
    expect(moveReceipt.toVendorId).toBe(vendorB.entityId);
    const onlyBKey = moveReceipt.entries.find(
      (entry) => entry.vendorId === vendorB.entityId,
    )!.auditEntryKey;
    const onlyAKey = moveReceipt.entries.find(
      (entry) => entry.vendorId === vendorA.entityId,
    )!.auditEntryKey;

    await expect(
      withTransaction(ctx.db, (tx) =>
        undoSenderAttribution(
          tx,
          { sender, auditEntryKeys: [onlyBKey] },
          ctx.actor,
        ),
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
    await expect(
      withTransaction(ctx.db, (tx) =>
        undoSenderAttribution(
          tx,
          { sender, auditEntryKeys: [onlyAKey] },
          ctx.actor,
        ),
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });

    // Neither A nor B was corrupted by the rejected partial undo.
    const stateBeforeFullUndo = await getDb(ctx.db)
      .select({
        id: vendorTable.id,
        senders: vendorTable.orderEmailSenders,
        policies: vendorTable.orderEmailSenderPolicies,
      })
      .from(vendorTable)
      .where(inArray(vendorTable.id, [vendorA.entityId, vendorB.entityId]));
    const beforeMap = new Map(stateBeforeFullUndo.map((r) => [r.id, r]));
    expect(beforeMap.get(vendorA.entityId)).toMatchObject({
      senders: [],
      policies: { [sender]: "excluded" },
    });
    expect(beforeMap.get(vendorB.entityId)).toMatchObject({
      senders: [sender],
      policies: { [sender]: "confirmed" },
    });

    // (b) An audit entry for ANOTHER sender on B (which still contains `sender` in before/after arrays) MUST be rejected.
    const unrelatedReceipt = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender: "unrelated@synth-move-undo.example",
          vendorId: parseShortcodeFor("vendor", vendorB.output.id),
          expectedVendorIds: [],
        },
        ctx.actor,
      ),
    );
    await expect(
      withTransaction(ctx.db, (tx) =>
        undoSenderAttribution(
          tx,
          {
            sender,
            auditEntryKeys: unrelatedReceipt.entries.map(
              (entry) => entry.auditEntryKey,
            ),
          },
          ctx.actor,
        ),
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });

    // Undo the unrelated sender cleanly via the production member endpoint (by operationId), then restore A->B atomically.
    const undoneUnrelated =
      await purchaseImportHandlers.operations.undoSenderAttribution(
        opReq({ operationId: unrelatedReceipt.operationId }),
      );
    expect(undoneUnrelated.ok).toBe(true);

    const undoneMove =
      await purchaseImportHandlers.operations.undoSenderAttribution(
        opReq({
          sender,
          operationId: moveReceipt.operationId,
          auditEntryKeys: moveReceipt.entries.map((e) => e.auditEntryKey),
        }),
      );
    expect(undoneMove.ok).toBe(true);
    if (!undoneMove.ok) throw new Error("Expected undoSenderAttribution ok");
    expect(undoneMove.data).toMatchObject({
      operationId: moveReceipt.operationId,
      sender,
      replayed: false,
    });
    expect([...undoneMove.data.restoredVendorIds].sort()).toEqual(
      [vendorA.output.id, vendorB.output.id].sort(),
    );

    const stateAfterFullUndo = await getDb(ctx.db)
      .select({
        id: vendorTable.id,
        senders: vendorTable.orderEmailSenders,
        policies: vendorTable.orderEmailSenderPolicies,
      })
      .from(vendorTable)
      .where(inArray(vendorTable.id, [vendorA.entityId, vendorB.entityId]));
    const afterMap = new Map(stateAfterFullUndo.map((r) => [r.id, r]));
    expect(afterMap.get(vendorA.entityId)).toMatchObject({
      senders: [sender],
      policies: { [sender]: "confirmed" },
    });
    expect(afterMap.get(vendorB.entityId)).toMatchObject({
      senders: [],
      policies: {},
    });

    // (c) Real production member-facing undo path after confirming a `vendor_sender` Needs You question.
    const sellerNeedsYou = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Member Undo Shop",
      orderEmailSenders: [],
    });
    const needsYouSender = "orders@synth-ny-undo.example";
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-ny-undo-1",
      sender: `Synthetic Member Undo Shop <${needsYouSender}>`,
      subject: "Synthetic Member Undo Shop order #9001",
      checksum: "e".repeat(64),
      claimSenderVendor: null,
    });
    const [question] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerNeedsYou.entityId),
        ),
      );
    expect(question).toBeDefined();

    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: question!.id,
        actionId: `confirm_vendor_sender:${sellerNeedsYou.entityId}`,
      },
      { memberPartyId: party.id },
    );

    const [answeredRow] = await getDb(ctx.db)
      .select({ metadata: needsYouQuestion.metadata })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(answeredRow?.metadata?.senderAttributionUndo).toMatchObject({
      sender: needsYouSender,
      toVendorId: sellerNeedsYou.entityId,
    });

    const undoneViaEndpoint =
      await purchaseImportHandlers.operations.undoSenderAttribution(
        opReq({ questionId: question!.id }),
      );
    expect(undoneViaEndpoint.ok).toBe(true);
    if (!undoneViaEndpoint.ok)
      throw new Error("Expected questionId undo to succeed");
    expect(undoneViaEndpoint.data).toMatchObject({
      sender: needsYouSender,
      restoredVendorIds: [sellerNeedsYou.output.id],
      replayed: false,
    });

    const [restoredSeller] = await getDb(ctx.db)
      .select({
        senders: vendorTable.orderEmailSenders,
        policies: vendorTable.orderEmailSenderPolicies,
      })
      .from(vendorTable)
      .where(eq(vendorTable.id, sellerNeedsYou.entityId));
    expect(restoredSeller).toEqual({ senders: [], policies: {} });

    // Replaying the same questionId undo is idempotent.
    const replayedViaEndpoint =
      await purchaseImportHandlers.operations.undoSenderAttribution(
        opReq({ questionId: question!.id }),
      );
    expect(replayedViaEndpoint.ok).toBe(true);
    if (!replayedViaEndpoint.ok) throw new Error("Expected replay ok");
    expect(replayedViaEndpoint.data.replayed).toBe(true);

    // Stale mutation after vendor.setSender makes the production member undo reject with RECORD_WORK_STALE.
    const setRes = await vendorHandlers.operations.setSender(
      opReq({
        sender: needsYouSender,
        vendorId: parseShortcodeFor("vendor", sellerNeedsYou.output.id),
        expectedVendorIds: [],
      }),
    );
    expect(setRes.ok).toBe(true);
    if (!setRes.ok) throw new Error("Expected vendor.setSender ok");
    expect(setRes.data.operationId).toBeTruthy();
    expect(setRes.data.auditEntryKeys).toHaveLength(1);

    await vendorHandlers.operations.setSender(
      opReq({
        sender: "extra@synth-ny-undo.example",
        vendorId: parseShortcodeFor("vendor", sellerNeedsYou.output.id),
        expectedVendorIds: [],
      }),
    );

    const staleUndo =
      await purchaseImportHandlers.operations.undoSenderAttribution(
        opReq({ operationId: setRes.data.operationId }),
      );
    expect(staleUndo.ok).toBe(false);
    if (staleUndo.ok) throw new Error("Expected stale undo failure");
    expect(staleUndo.error.reason).toBe("RECORD_WORK_STALE");
  });

  it("persists stale vendor_sender dismissal when machinery.decide runs with an idempotencyKey", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox("box-idemp-stale");
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Idempotent Stale Shop",
      orderEmailSenders: [],
    });
    const sender = "orders@synth-idemp-stale.example";
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-idemp-stale-1",
      sender: `Synthetic Idempotent Stale Shop <${sender}>`,
      subject: "Synthetic Idempotent Stale Shop order #501",
      checksum: "7".repeat(64),
      claimSenderVendor: null,
    });

    const [question] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, seller.entityId),
        ),
      );
    expect(question).toBeDefined();
    expect(question?.status).toBe("open");

    // Make the open question stale by introducing a competing Vendor claiming the sender domain.
    await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Competing Idempotent Shop",
      browserDomains: ["synth-idemp-stale.example"],
    });

    const decideWithKey = (idempotencyKey: string) => {
      const headers = new Headers({ "idempotency-key": idempotencyKey });
      const requestContext = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
          headers,
        }),
      );
      return machineryHandlers.operations.decide({
        data: {
          questionId: question!.id,
          actionId: `confirm_vendor_sender:${seller.entityId}`,
        },
        request: {
          principal: systemPrincipal(requestContext),
          signal: new AbortController().signal,
          headers,
        },
      });
    };

    const refused = await decideWithKey("stale-vendor-sender-idemp-1");
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("Expected stale confirmation refusal");
    expect(refused.error.reason).toBe("CONSTRAINT_VIOLATION");

    // Stale question dismissal MUST survive outer session-receipt rollback.
    const [afterQuestion] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(afterQuestion?.status).toBe("dismissed");

    // Sender MUST NOT have been attached.
    const [afterVendor] = await getDb(ctx.db)
      .select({ senders: vendorTable.orderEmailSenders })
      .from(vendorTable)
      .where(eq(vendorTable.id, seller.entityId));
    expect(afterVendor?.senders).toEqual([]);

    // Retrying with the same idempotencyKey sees the durably closed question.
    const retried = await decideWithKey("stale-vendor-sender-idemp-1");
    expect(retried.ok).toBe(false);
    if (retried.ok)
      throw new Error("Expected retry to fail on closed question");
    expect(retried.error.reason).toBe("JOB_NOT_FOUND");
  });

  it("lets another member confirm and undo a sender, and settle a purchaser, from a mailbox that is not theirs", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);
    const q = getDb(ctx.db);
    await seedMemberAndMailbox("box-sibling-viewer");

    const {
      userId: ownerId,
      party: owner,
      mailboxId,
    } = await seedSecondaryMemberAndMailbox({
      name: "Synthetic Mailbox Owner",
      email: "mailbox-owner@example.test",
      mailboxId: "box-sibling-owner",
    });
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Sibling Shop",
      orderEmailSenders: [],
    });
    const sender = "orders@synth-sibling.example";
    const { emailRow } = await settleUnresolvedIdentityEmail({
      partyId: owner.id,
      userId: ownerId,
      mailboxId,
      messageId: "msg-sibling-1",
      sender: `Synthetic Sibling Shop <${sender}>`,
      subject: "Synthetic Sibling Shop order #601",
      checksum: "6".repeat(64),
      claimSenderVendor: null,
    });
    const [question] = await q
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(question).toMatchObject({ status: "open", memberPartyId: null });

    const request = {
      principal: systemPrincipal(
        requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
      ),
      signal: new AbortController().signal,
      headers: new Headers(),
    };
    const senders = async () =>
      (
        await q
          .select({ senders: vendorTable.orderEmailSenders })
          .from(vendorTable)
          .where(eq(vendorTable.id, seller.entityId))
      )[0]?.senders;

    // A Worker from before this release may still have named the owner.
    await q
      .update(needsYouQuestion)
      .set({ memberPartyId: owner.id })
      .where(eq(needsYouQuestion.id, question!.id));
    expect(
      await machineryHandlers.operations.decide({
        data: {
          questionId: question!.id,
          actionId: `confirm_vendor_sender:${seller.entityId}`,
        },
        request,
      }),
    ).toMatchObject({ ok: true });
    expect(await senders()).toEqual([sender]);
    expect(
      await q
        .select({ userId: auditLog.userId })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityId, seller.entityId),
            eq(auditLog.action, "update"),
          ),
        )
        .limit(1),
    ).toEqual([{ userId: ctx.actor.userId }]);
    expect(
      await purchaseImportHandlers.operations.undoSenderAttribution({
        data: { questionId: question!.id },
        request,
      }),
    ).toMatchObject({ ok: true });
    expect(await senders()).toEqual([]);

    const asked = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `purchaser:email:${emailRow.id}`,
      kind: "ambiguous_purchaser",
      clusterKey: `purchaser:email:${emailRow.id}`,
      prompt: "Who bought this?",
      primaryEntity: "email",
      primaryEntityId: emailRow.id,
      primaryShortcode: emailRow.shortcode,
      memberPartyId: owner.id,
      actions: [
        {
          id: `purchaser:${owner.id}`,
          label: "Synthetic Mailbox Owner",
          kind: "set_purchaser",
          payload: { emailId: emailRow.id, partyId: owner.id },
        },
      ],
    });
    expect(
      await machineryHandlers.operations.decide({
        data: { questionId: asked!.id, actionId: `purchaser:${owner.id}` },
        request,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await q
        .select()
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.id, asked!.id)),
    ).toMatchObject([
      { status: "answered", answeredByUserId: ctx.actor.userId },
    ]);
    expect(
      await q
        .select()
        .from(decision)
        .where(
          and(
            eq(decision.subject, `email:${emailRow.id}`),
            eq(decision.slot, "purchaser"),
          ),
        ),
    ).toMatchObject([
      { actorId: ctx.actor.userId, value: { partyId: owner.id } },
    ]);
  });

  it("counts every member's waiting mail and keeps the question open for the next mailbox when one member's settles", async () => {
    const q = getDb(ctx.db);
    const mine = await seedMemberAndMailbox("box-shared-mine");
    const {
      userId: otherId,
      party: otherParty,
      mailboxId: otherMailbox,
    } = await seedSecondaryMemberAndMailbox({
      name: "Synthetic Other Member",
      email: "other-member@example.test",
      mailboxId: "box-shared-other",
    });
    await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Lantern Works",
      orderEmailSenders: [],
    });
    const waiting = {
      sender: "Synthetic Lantern Works <orders@synth-lantern.example>",
      claimSenderVendor: null,
    };
    const theirs = await settleUnresolvedIdentityEmail({
      ...waiting,
      partyId: otherParty.id,
      userId: otherId,
      mailboxId: otherMailbox,
      messageId: "msg-lantern-other",
      subject: "Synthetic Lantern Works order #701",
      checksum: "a".repeat(64),
    });
    const primary = await settleUnresolvedIdentityEmail({
      ...waiting,
      partyId: mine.party.id,
      mailboxId: mine.mailboxId,
      messageId: "msg-lantern-mine",
      subject: "Synthetic Lantern Works order #702",
      checksum: "b".repeat(64),
    });
    const questions = () =>
      q
        .select()
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.kind, "vendor_sender"));
    const settle = async (id: typeof primary.emailRow.id) => {
      await q
        .update(emailTable)
        .set({ status: "completed" })
        .where(eq(emailTable.id, id));
      await reconcileEmail(ctx.db, id);
    };

    const opened = await questions();
    expect(opened).toMatchObject([
      {
        status: "open",
        memberPartyId: null,
        primaryEntityId: primary.emailRow.id,
        metadata: { missingFact: { unblocksCount: 2 } },
      },
    ]);

    await settle(primary.emailRow.id);
    expect(await questions()).toMatchObject([
      {
        id: opened[0]!.id,
        status: "open",
        primaryEntityId: theirs.emailRow.id,
        primaryShortcode: theirs.emailRow.shortcode,
        metadata: {
          emailChecksum: theirs.emailRow.checksum,
          missingFact: { unblocksCount: 1 },
        },
      },
    ]);

    // With no member's mail waiting, it closes.
    await settle(theirs.emailRow.id);
    expect(await questions()).toMatchObject([{ status: "dismissed" }]);

    // Reverse settlement order: settling the non-primary member's Email first
    // keeps the primary Email in place and decrements unblocksCount from 2 to 1.
    await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Harbor Kettle",
      orderEmailSenders: [],
    });
    const reverseWaiting = {
      sender: "Synthetic Harbor Kettle <orders@synth-kettle.example>",
      claimSenderVendor: null,
    };
    const nonPrimary = await settleUnresolvedIdentityEmail({
      ...reverseWaiting,
      partyId: otherParty.id,
      userId: otherId,
      mailboxId: otherMailbox,
      messageId: "msg-kettle-other",
      subject: "Synthetic Harbor Kettle order #801",
      checksum: "c".repeat(64),
    });
    const keptPrimary = await settleUnresolvedIdentityEmail({
      ...reverseWaiting,
      partyId: mine.party.id,
      mailboxId: mine.mailboxId,
      messageId: "msg-kettle-mine",
      subject: "Synthetic Harbor Kettle order #802",
      checksum: "d".repeat(64),
    });
    const reverseQuestions = () =>
      q
        .select()
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.kind, "vendor_sender"),
            eq(needsYouQuestion.primaryEntityId, keptPrimary.emailRow.id),
          ),
        );

    const reverseOpened = await reverseQuestions();
    expect(reverseOpened).toMatchObject([
      {
        status: "open",
        primaryEntityId: keptPrimary.emailRow.id,
        metadata: { missingFact: { unblocksCount: 2 } },
      },
    ]);

    await settle(nonPrimary.emailRow.id);
    expect(await reverseQuestions()).toMatchObject([
      {
        id: reverseOpened[0]!.id,
        status: "open",
        primaryEntityId: keptPrimary.emailRow.id,
        metadata: {
          emailChecksum: keptPrimary.emailRow.checksum,
          missingFact: { unblocksCount: 1 },
        },
      },
    ]);

    await settle(keptPrimary.emailRow.id);
    expect(await reverseQuestions()).toMatchObject([{ status: "dismissed" }]);
  });

  it("blocks ABA sender attribution reversal (A->B, B->A, A->B) until newer operations are undone first", async () => {
    const vendorA = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic ABA Origin",
      orderEmailSenders: [],
    });
    const vendorB = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic ABA Destination",
      orderEmailSenders: [],
    });
    const sender = "orders@synth-aba-undo.example";
    const codeA = parseShortcodeFor("vendor", vendorA.output.id);
    const codeB = parseShortcodeFor("vendor", vendorB.output.id);

    // Initial assignment to A.
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        { sender, vendorId: codeA, expectedVendorIds: [] },
        ctx.actor,
      ),
    );
    // op1: A -> B
    const op1 = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        { sender, vendorId: codeB, expectedVendorIds: [codeA] },
        ctx.actor,
      ),
    );
    // op2: B -> A
    const op2 = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        { sender, vendorId: codeA, expectedVendorIds: [codeB] },
        ctx.actor,
      ),
    );
    // op3: A -> B (DB state now matches op1's after-state again!)
    const op3 = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        { sender, vendorId: codeB, expectedVendorIds: [codeA] },
        ctx.actor,
      ),
    );

    const readPair = async () => {
      const rows = await getDb(ctx.db)
        .select({
          id: vendorTable.id,
          senders: vendorTable.orderEmailSenders,
          policies: vendorTable.orderEmailSenderPolicies,
        })
        .from(vendorTable)
        .where(inArray(vendorTable.id, [vendorA.entityId, vendorB.entityId]));
      return new Map(rows.map((row) => [row.id, row]));
    };

    // Undoing op1 while op2/op3 are active MUST fail with RECORD_WORK_STALE.
    await expect(
      withTransaction(ctx.db, (tx) =>
        undoSenderAttribution(tx, { operationId: op1.operationId }, ctx.actor),
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });

    // op3 remains intact.
    const afterBlocked = await readPair();
    expect(afterBlocked.get(vendorA.entityId)).toMatchObject({
      senders: [],
      policies: { [sender]: "excluded" },
    });
    expect(afterBlocked.get(vendorB.entityId)).toMatchObject({
      senders: [sender],
      policies: { [sender]: "confirmed" },
    });

    // Undoing op3 succeeds and writes structured sender_attribution_undo metadata.
    const undone3 = await withTransaction(ctx.db, (tx) =>
      undoSenderAttribution(tx, { operationId: op3.operationId }, ctx.actor),
    );
    expect(undone3.replayed).toBe(false);

    const undoAuditRows = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "vendor"),
          eq(auditLog.action, "update"),
          sql`${auditLog.changes}->'senderAttribution'->'to'->>'kind' = 'sender_attribution_undo'`,
          sql`${auditLog.changes}->'senderAttribution'->'to'->>'undoneOperationId' = ${op3.operationId}`,
        ),
      );
    expect(undoAuditRows).toHaveLength(2);
    for (const row of undoAuditRows) {
      expect(row.changes?.senderAttribution?.to).toMatchObject({
        kind: "sender_attribution_undo",
        undoneOperationId: op3.operationId,
        senderAddress: sender,
      });
    }

    // Undoing op1 STILL fails while op2 is not undone.
    await expect(
      withTransaction(ctx.db, (tx) =>
        undoSenderAttribution(tx, { operationId: op1.operationId }, ctx.actor),
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });

    // Undoing op2 succeeds.
    const undone2 = await withTransaction(ctx.db, (tx) =>
      undoSenderAttribution(tx, { operationId: op2.operationId }, ctx.actor),
    );
    expect(undone2.replayed).toBe(false);

    // Now that both op3 and op2 were explicitly undone, undoing op1 succeeds!
    const undone1 = await withTransaction(ctx.db, (tx) =>
      undoSenderAttribution(tx, { operationId: op1.operationId }, ctx.actor),
    );
    expect(undone1.replayed).toBe(false);

    const afterUnwind = await readPair();
    expect(afterUnwind.get(vendorA.entityId)).toMatchObject({
      senders: [sender],
      policies: { [sender]: "confirmed" },
    });
    expect(afterUnwind.get(vendorB.entityId)).toMatchObject({
      senders: [],
      policies: {},
    });
  });

  it("enforces isDirectMember on purchaseImport.undoSenderAttribution", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    await seedMemberAndMailbox("box-direct-member-undo");
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Direct Member Guard Shop",
      orderEmailSenders: [],
    });
    const sender = "orders@synth-direct-member.example";
    const receipt = await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender,
          vendorId: parseShortcodeFor("vendor", seller.output.id),
          expectedVendorIds: [],
        },
        ctx.actor,
      ),
    );

    const callAs = (actorOverrides: Partial<typeof ctx.actor>) => {
      const base = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const requestContext = {
        ...base,
        actorContext: { ...base.actorContext, ...actorOverrides },
      };
      return purchaseImportHandlers.operations.undoSenderAttribution({
        data: { operationId: receipt.operationId },
        request: {
          principal: systemPrincipal(requestContext),
          signal: new AbortController().signal,
          headers: new Headers(),
        },
      });
    };

    // System actor must be refused.
    const systemRes = await callAs({ channel: "system" });
    expect(systemRes.ok).toBe(false);
    if (systemRes.ok) throw new Error("Expected system actor refusal");
    expect(systemRes.error.reason).toBe("HOUSEHOLD_MEMBER_REQUIRED");

    // Delegated run must be refused.
    const runRes = await callAs({
      runId: runEntityId.parse(crypto.randomUUID()),
    });
    expect(runRes.ok).toBe(false);
    if (runRes.ok) throw new Error("Expected delegated run refusal");
    expect(runRes.error.reason).toBe("HOUSEHOLD_MEMBER_REQUIRED");

    // Delegated generation must be refused.
    const generationRes = await callAs({ generation: "gen-synthetic-1" });
    expect(generationRes.ok).toBe(false);
    if (generationRes.ok)
      throw new Error("Expected delegated generation refusal");
    expect(generationRes.error.reason).toBe("HOUSEHOLD_MEMBER_REQUIRED");

    // Non-member agent (Cubby agent / in-app chat agent / mismatched OAuth client) must be refused.
    const piAgentRes = await callAs({ agentId: "pi:synthetic" });
    expect(piAgentRes.ok).toBe(false);
    if (piAgentRes.ok) throw new Error("Expected Cubby agent refusal");
    expect(piAgentRes.error.reason).toBe("HOUSEHOLD_MEMBER_REQUIRED");

    const chatAgentRes = await callAs({ agentId: "member-pi:synthetic" });
    expect(chatAgentRes.ok).toBe(false);
    if (chatAgentRes.ok) throw new Error("Expected chat agent refusal");
    expect(chatAgentRes.error.reason).toBe("HOUSEHOLD_MEMBER_REQUIRED");

    const mismatchedOAuthRes = await callAs({
      channel: "mcp",
      agentId: memberSessionAgent("client-a"),
      oauthClientId: "client-b",
    });
    expect(mismatchedOAuthRes.ok).toBe(false);
    if (mismatchedOAuthRes.ok)
      throw new Error("Expected mismatched OAuth client refusal");
    expect(mismatchedOAuthRes.error.reason).toBe("HOUSEHOLD_MEMBER_REQUIRED");

    // Sender attribution is untouched after all refused calls.
    const [stillOwned] = await getDb(ctx.db)
      .select({ senders: vendorTable.orderEmailSenders })
      .from(vendorTable)
      .where(eq(vendorTable.id, seller.entityId));
    expect(stillOwned?.senders).toEqual([sender]);

    // Direct household member succeeds.
    const memberRes = await callAs({ channel: "web" });
    expect(memberRes.ok).toBe(true);
    if (!memberRes.ok) throw new Error("Expected direct member undo ok");
    expect(memberRes.data).toMatchObject({
      operationId: receipt.operationId,
      sender,
      restoredVendorIds: [seller.output.id],
      replayed: false,
    });
  });

  it("uses a flat O(1) SQL query count and queries the Vendor table at most once for 2 vs 12 waiting Emails from the same sender", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox("box-flat-sql");
    // Seed extra unrelated Vendors to exercise full catalog resolution.
    for (let i = 1; i <= 5; i++) {
      await createRepoEntity(ctx, "vendor", {
        name: `Synthetic Unrelated Merchant ${i}`,
        website: `https://unrelated-merchant-${i}.example`,
      });
    }
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Flat Query Supply",
      website: "https://flat-query-supply.example",
      orderEmailSenders: [],
    });

    const sender =
      "Synthetic Flat Query Supply <orders@notifications.synth-flat-query.example>";

    const seedWaiting = async (index: number) =>
      settleUnresolvedIdentityEmail({
        partyId: party.id,
        mailboxId,
        messageId: `msg-flat-${index}`,
        sender,
        subject: `Your Synthetic Flat Query Supply order #${1000 + index}`,
        checksum: index.toString(16).padStart(64, "0"),
        claimSenderVendor: null,
      });

    const measure = async <T>(
      fn: (db: typeof ctx.db) => Promise<T>,
    ): Promise<{
      value: T;
      queryCount: number;
      vendorTableQueries: number;
    }> => {
      const { loggedDb, executedSql } = logTestDatabaseQueries(ctx.db);
      let queryCount = 0;
      const value = await withDatabaseOperationMetrics(async (metrics) => {
        const res = await fn(loggedDb);
        queryCount = metrics.queryCount;
        return res;
      });
      const vendorTableQueries = executedSql.filter((statement) =>
        /\bfrom\s+"Vendor"/iu.test(statement),
      ).length;
      return { value, queryCount, vendorTableQueries };
    };

    const seeded: Array<Awaited<ReturnType<typeof seedWaiting>>> = [];
    for (let i = 1; i <= 2; i++) {
      seeded.push(await seedWaiting(i));
    }
    const second = seeded[1]!;

    const syncContextFor = (
      row: (typeof seeded)[number]["emailRow"],
    ): Parameters<typeof syncVendorSenderNeedsYouForEmail>[2] => ({
      settled: false,
      classification: "related",
      linked: false,
      accepted: false,
      hasSuggestedLink: false,
      judgment: {
        kind: "unresolved",
        category: "identity_ambiguity",
        reason: "Missing sender attribution proof for candidate retailer.",
        waitingOn: null,
      },
      attributedVendorId: row.attributedVendorId,
    });

    const sync2 = await measure((db) =>
      syncVendorSenderNeedsYouForEmail(
        db,
        second.emailRow,
        syncContextFor(second.emailRow),
      ),
    );
    expect(sync2.value?.secondaryEntityId).toBe(seller.entityId);
    expect(sync2.value?.metadata?.missingFact).toMatchObject({
      unblocksCount: 2,
    });
    expect(sync2.vendorTableQueries).toBe(1);
    expect(sync2.queryCount).toBe(9);

    const reconcile2 = await measure((db) =>
      reconcileEmail(db, second.emailRow.id),
    );
    expect(reconcile2.vendorTableQueries).toBe(1);

    // Grow to 12 waiting Emails from the exact same sender.
    for (let i = 3; i <= 12; i++) {
      seeded.push(await seedWaiting(i));
    }
    const twelfth = seeded[11]!;

    const sync12 = await measure((db) =>
      syncVendorSenderNeedsYouForEmail(
        db,
        twelfth.emailRow,
        syncContextFor(twelfth.emailRow),
      ),
    );
    expect(sync12.value?.secondaryEntityId).toBe(seller.entityId);
    expect(sync12.value?.metadata?.missingFact).toMatchObject({
      unblocksCount: 12,
    });
    expect(sync12.vendorTableQueries).toBe(1);
    expect(sync12.queryCount).toBe(sync2.queryCount);

    const reconcile12 = await measure((db) =>
      reconcileEmail(db, twelfth.emailRow.id),
    );
    expect(reconcile12.vendorTableQueries).toBe(1);
    expect(reconcile12.queryCount).toBe(reconcile2.queryCount);

    // Replacement-email scan when settling the primary Email is also flat O(1)
    // and queries `"Vendor"` once (12 -> 11 vs 2 -> 1).
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, twelfth.emailRow.id));
    const settleFrom12 = await measure((db) =>
      reconcileEmail(db, twelfth.emailRow.id),
    );
    expect(settleFrom12.vendorTableQueries).toBe(1);

    const [afterSettle12] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, seller.entityId),
        ),
      );
    expect(afterSettle12?.status).toBe("open");
    expect(afterSettle12?.metadata?.missingFact).toMatchObject({
      unblocksCount: 11,
    });

    // Settle down to 2 remaining, then measure settling primary (2 -> 1).
    const middleIds = seeded.slice(2, 11).map((item) => item.emailRow.id);
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(inArray(emailTable.id, middleIds));
    await reconcileEmail(ctx.db, seeded[1]!.emailRow.id);
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, seeded[1]!.emailRow.id));
    const settleFrom2 = await measure((db) =>
      reconcileEmail(db, seeded[1]!.emailRow.id),
    );
    expect(settleFrom2.vendorTableQueries).toBe(1);
    expect(settleFrom12.queryCount).toBe(settleFrom2.queryCount);

    const [afterSettle2] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, seller.entityId),
        ),
      );
    expect(afterSettle2?.status).toBe("open");
    expect(afterSettle2?.primaryEntityId).toBe(seeded[0]!.emailRow.id);
    expect(afterSettle2?.metadata?.missingFact).toMatchObject({
      unblocksCount: 1,
    });
  });

  it("runs vendor_sender sync post-commit outside cubby:money under per-sender lock and handles concurrent multi-member settles cleanly", async () => {
    const q = getDb(ctx.db);
    const mine = await seedMemberAndMailbox("box-lock-mine");
    const {
      userId: otherId,
      party: otherParty,
      mailboxId: otherMailbox,
    } = await seedSecondaryMemberAndMailbox({
      name: "Synthetic Concurrent Member",
      email: "concurrent-member@example.test",
      mailboxId: "box-lock-other",
    });

    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Lockout Outfitters",
      orderEmailSenders: [],
    });
    const normalizedSender = "orders@notifications.synth-lockout.example";
    const sender = `Synthetic Lockout Outfitters <${normalizedSender}>`;

    const e1 = await settleUnresolvedIdentityEmail({
      partyId: mine.party.id,
      mailboxId: mine.mailboxId,
      messageId: "msg-lock-1",
      sender,
      subject: "Your Synthetic Lockout Outfitters order #9001",
      checksum: "a1".repeat(32),
      claimSenderVendor: null,
    });

    // 1. Delete the open question and prove reconcileEmail inside withMoneyScope
    //    defers vendor_sender sync until after commit and drops it on rollback.
    await q
      .delete(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));

    await expect(
      withMoneyScope(ctx.db, [`email:${e1.emailRow.id}`], async (txDb) => {
        await reconcileEmail(txDb, e1.emailRow.id);
        const insideTx = await getDb(txDb)
          .select({ id: needsYouQuestion.id })
          .from(needsYouQuestion)
          .where(eq(needsYouQuestion.kind, "vendor_sender"));
        expect(insideTx).toHaveLength(0);
        throw new Error("Synthetic money scope rollback");
      }),
    ).rejects.toThrow("Synthetic money scope rollback");

    expect(
      await q
        .select({ id: needsYouQuestion.id })
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.kind, "vendor_sender")),
    ).toHaveLength(0);

    await withMoneyScope(ctx.db, [`email:${e1.emailRow.id}`], async (txDb) => {
      await reconcileEmail(txDb, e1.emailRow.id);
      const insideCommittedTx = await getDb(txDb)
        .select({ id: needsYouQuestion.id })
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.kind, "vendor_sender"));
      expect(insideCommittedTx).toHaveLength(0);
    });

    const afterCommit = await q
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(afterCommit).toHaveLength(1);
    expect(afterCommit[0]).toMatchObject({
      status: "open",
      primaryEntityId: e1.emailRow.id,
      secondaryEntityId: seller.entityId,
      metadata: { missingFact: { unblocksCount: 1 } },
    });

    // 2. Hold the per-sender `"vendor-sender-question"` advisory lock on Conn 1.
    //    Conn 2 runs `withMoneyLock` + `reconcileEmail`: its `cubby:money`
    //    transaction commits immediately, then its post-commit sync blocks on
    //    `"vendor-sender-question"`. While Conn 2 is waiting on that lock, Conn 3
    //    acquires exclusive `withMoneyLock` immediately — proving `cubby:money`
    //    is NOT held during vendor_sender sync!
    const lockAcquired = Promise.withResolvers<void>();
    const releaseSenderLock = Promise.withResolvers<void>();
    const holder = withTransaction(ctx.db, async (tx) => {
      await advisoryXactLock(tx, "vendor-sender-question", normalizedSender);
      lockAcquired.resolve();
      await releaseSenderLock.promise;
    });
    await lockAcquired.promise;

    const moneyBodyFinished = Promise.withResolvers<void>();
    const reconciledWhileLocked = withMoneyLock(ctx.db, async (txDb) => {
      await reconcileEmail(txDb, e1.emailRow.id);
      moneyBodyFinished.resolve();
    });
    await moneyBodyFinished.promise;

    // Wait until Postgres shows Conn 2's post-commit transaction waiting on the
    // `"vendor-sender-question"` advisory lock.
    const deadline = Date.now() + 5_000;
    let waitingCount = 0;
    while (Date.now() < deadline) {
      const result = await q.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
      );
      waitingCount = result.rows[0]?.n ?? 0;
      if (waitingCount > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(waitingCount).toBeGreaterThan(0);

    // Exclusive `cubby:money` MUST be free while post-commit sync is waiting.
    const exclusiveCheck = await withMoneyLock(ctx.db, async () => "free");
    expect(exclusiveCheck).toBe("free");

    releaseSenderLock.resolve();
    await Promise.all([holder, reconciledWhileLocked]);

    // 3. Concurrent multi-member settles serialize cleanly via per-sender lock:
    //    re-point accurately when one Email remains, then dismiss when the last
    //    two Emails settle concurrently.
    const e2 = await settleUnresolvedIdentityEmail({
      partyId: otherParty.id,
      userId: otherId,
      mailboxId: otherMailbox,
      messageId: "msg-lock-2",
      sender,
      subject: "Your Synthetic Lockout Outfitters order #9002",
      checksum: "a2".repeat(32),
      claimSenderVendor: null,
    });
    const e3 = await settleUnresolvedIdentityEmail({
      partyId: otherParty.id,
      userId: otherId,
      mailboxId: otherMailbox,
      messageId: "msg-lock-3",
      sender,
      subject: "Your Synthetic Lockout Outfitters order #9003",
      checksum: "a3".repeat(32),
      claimSenderVendor: null,
    });

    const [beforeConcurrent] = await q
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(beforeConcurrent?.metadata?.missingFact).toMatchObject({
      unblocksCount: 3,
    });

    // Concurrently settle e1 (member A) and e3 (member B, current primary)
    // inside independent `withMoneyScope` transactions while e2 stays waiting.
    await Promise.all([
      withMoneyScope(ctx.db, [`email:${e1.emailRow.id}`], async (txDb) => {
        await getDb(txDb)
          .update(emailTable)
          .set({ status: "completed" })
          .where(eq(emailTable.id, e1.emailRow.id));
        await reconcileEmail(txDb, e1.emailRow.id);
      }),
      withMoneyScope(ctx.db, [`email:${e3.emailRow.id}`], async (txDb) => {
        await getDb(txDb)
          .update(emailTable)
          .set({ status: "completed" })
          .where(eq(emailTable.id, e3.emailRow.id));
        await reconcileEmail(txDb, e3.emailRow.id);
      }),
    ]);

    const [afterPartialConcurrent] = await q
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(afterPartialConcurrent).toMatchObject({
      status: "open",
      primaryEntityId: e2.emailRow.id,
      primaryShortcode: e2.emailRow.shortcode,
      metadata: {
        emailChecksum: e2.emailRow.checksum,
        missingFact: { unblocksCount: 1 },
      },
    });

    // Add e4 in member A's mailbox, then concurrently settle BOTH remaining
    // Emails (e2 + e4) -> question MUST dismiss with zero orphan left open.
    const e4 = await settleUnresolvedIdentityEmail({
      partyId: mine.party.id,
      mailboxId: mine.mailboxId,
      messageId: "msg-lock-4",
      sender,
      subject: "Your Synthetic Lockout Outfitters order #9004",
      checksum: "a4".repeat(32),
      claimSenderVendor: null,
    });

    await Promise.all([
      withMoneyScope(ctx.db, [`email:${e2.emailRow.id}`], async (txDb) => {
        await getDb(txDb)
          .update(emailTable)
          .set({ status: "completed" })
          .where(eq(emailTable.id, e2.emailRow.id));
        await reconcileEmail(txDb, e2.emailRow.id);
      }),
      withMoneyScope(ctx.db, [`email:${e4.emailRow.id}`], async (txDb) => {
        await getDb(txDb)
          .update(emailTable)
          .set({ status: "completed" })
          .where(eq(emailTable.id, e4.emailRow.id));
        await reconcileEmail(txDb, e4.emailRow.id);
      }),
    ]);

    const [afterAllConcurrent] = await q
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    expect(afterAllConcurrent?.status).toBe("dismissed");
  });

  it("re-points to an eligible sibling before confirming when the primary Email settled without the post-commit sync re-pointing yet, and durably dismisses when the outer transaction rolls back and no sibling exists", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    // Case 1: Eligible sibling exists — confirmation must re-point to it instead of dismissing.
    const siblingCtx = await seedMemberAndMailbox("box-race-sibling");
    const sellerRace = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Race Shop",
      orderEmailSenders: [],
    });
    const raceDisplay =
      "Synthetic Race Shop <orders@notifications.synth-race.example>";
    const raceSender = "orders@notifications.synth-race.example";

    const raceA = await settleUnresolvedIdentityEmail({
      partyId: siblingCtx.party.id,
      mailboxId: siblingCtx.mailboxId,
      messageId: "msg-race-a",
      sender: raceDisplay,
      subject: "Your Synthetic Race Shop order #1001",
      checksum: "a0".repeat(32),
      claimSenderVendor: null,
    });
    const raceB = await settleUnresolvedIdentityEmail({
      partyId: siblingCtx.party.id,
      mailboxId: siblingCtx.mailboxId,
      messageId: "msg-race-b",
      sender: raceDisplay,
      subject: "Your Synthetic Race Shop order #1002",
      checksum: "b0".repeat(32),
      claimSenderVendor: null,
    });

    const [raceQuestion] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerRace.entityId),
        ),
      );
    expect(raceQuestion).toBeDefined();
    // The latest seed's sync re-pointed the question to raceB.
    expect(raceQuestion?.primaryEntityId).toBe(raceB.emailRow.id);

    // Settle raceB directly in Postgres, simulating raceB's own outer transaction
    // having committed BEFORE its post-commit hook runs — the question is stale
    // at raceB and the hook has not yet re-pointed it to raceA.
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, raceB.emailRow.id));

    const confirmed = await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: raceQuestion!.id,
        actionId: `confirm_vendor_sender:${sellerRace.entityId}`,
      },
      { memberPartyId: siblingCtx.party.id },
    );
    expect(confirmed).toMatchObject({
      questionId: raceQuestion!.id,
      kind: "confirm_vendor_sender",
    });

    const [afterRace] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, raceQuestion!.id));
    expect(afterRace?.status).toBe("answered");
    // Validator re-pointed to the eligible sibling raceA before confirming.
    expect(afterRace?.primaryEntityId).toBe(raceA.emailRow.id);

    const [raceVendor] = await getDb(ctx.db)
      .select({ senders: vendorTable.orderEmailSenders })
      .from(vendorTable)
      .where(eq(vendorTable.id, sellerRace.entityId));
    expect(raceVendor?.senders).toEqual([raceSender]);

    // Case 1b: Same interleaving through idempotent `machinery.decide`
    // (`insideOuterTransaction === true`): reconciles to eligible sibling
    // via independent transaction without deadlocking or dismissing.
    const sellerIdemp = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Idemp Race Shop",
      orderEmailSenders: [],
    });
    const idempSender = "orders@notifications.synth-idemp-race.example";
    const idempDisplay = `Synthetic Idemp Race Shop <${idempSender}>`;
    const idempA = await settleUnresolvedIdentityEmail({
      partyId: siblingCtx.party.id,
      mailboxId: siblingCtx.mailboxId,
      messageId: "msg-idemp-race-a",
      sender: idempDisplay,
      subject: "Your Synthetic Idemp Race Shop order #1001",
      checksum: "e0".repeat(32),
      claimSenderVendor: null,
    });
    const idempB = await settleUnresolvedIdentityEmail({
      partyId: siblingCtx.party.id,
      mailboxId: siblingCtx.mailboxId,
      messageId: "msg-idemp-race-b",
      sender: idempDisplay,
      subject: "Your Synthetic Idemp Race Shop order #1002",
      checksum: "f0".repeat(32),
      claimSenderVendor: null,
    });
    const [idempQuestion] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerIdemp.entityId),
        ),
      );
    expect(idempQuestion?.primaryEntityId).toBe(idempB.emailRow.id);
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, idempB.emailRow.id));

    const idempHeaders = new Headers({
      "idempotency-key": "race-sibling-vendor-sender-idemp-1",
    });
    const idempRequestContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
        headers: idempHeaders,
      }),
    );
    const idempDecided = await machineryHandlers.operations.decide({
      data: {
        questionId: idempQuestion!.id,
        actionId: `confirm_vendor_sender:${sellerIdemp.entityId}`,
      },
      request: {
        principal: systemPrincipal(idempRequestContext),
        signal: new AbortController().signal,
        headers: idempHeaders,
      },
    });
    expect(idempDecided.ok).toBe(true);
    const [afterIdemp] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, idempQuestion!.id));
    expect(afterIdemp?.status).toBe("answered");
    expect(afterIdemp?.primaryEntityId).toBe(idempA.emailRow.id);

    // Case 2: No eligible sibling + outer idempotent transaction rolls back after
    // the refusal — the question's dismissal MUST be durably persisted on an
    // independent pooled connection so it survives the rollback.
    const {
      userId: soloUserId,
      party: soloParty,
      mailboxId: soloMailbox,
    } = await seedSecondaryMemberAndMailbox({
      name: "Synthetic Race Solo Member",
      email: "race-solo-member@example.test",
      mailboxId: "box-race-solo",
    });
    const sellerSolo = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Solo Race Shop",
      orderEmailSenders: [],
    });
    const soloSender = "orders@notifications.synth-solo-race.example";
    const solo = await settleUnresolvedIdentityEmail({
      partyId: soloParty.id,
      userId: soloUserId,
      mailboxId: soloMailbox,
      messageId: "msg-race-solo",
      sender: `Synthetic Solo Race Shop <${soloSender}>`,
      subject: "Your Synthetic Solo Race Shop order #2001",
      checksum: "c0".repeat(32),
      claimSenderVendor: null,
    });
    const [soloQuestion] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerSolo.entityId),
        ),
      );
    expect(soloQuestion).toBeDefined();

    // Directly settle the only eligible Email — no sibling remains.
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, solo.emailRow.id));

    const headers = new Headers({
      "idempotency-key": "race-solo-vendor-sender-idemp-1",
    });
    const requestContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
        headers,
      }),
    );
    const decided = await machineryHandlers.operations.decide({
      data: {
        questionId: soloQuestion!.id,
        actionId: `confirm_vendor_sender:${sellerSolo.entityId}`,
      },
      request: {
        principal: systemPrincipal(requestContext),
        signal: new AbortController().signal,
        headers,
      },
    });
    expect(decided.ok).toBe(false);
    if (decided.ok) throw new Error("Expected stale refusal");
    expect(decided.error.reason).toBe("CONSTRAINT_VIOLATION");

    // Dismissal MUST survive the outer session-receipt transaction rollback.
    const [afterSolo] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, soloQuestion!.id));
    expect(afterSolo?.status).toBe("dismissed");

    // Sender MUST NOT have been attached.
    const [soloVendor] = await getDb(ctx.db)
      .select({ senders: vendorTable.orderEmailSenders })
      .from(vendorTable)
      .where(eq(vendorTable.id, sellerSolo.entityId));
    expect(soloVendor?.senders).toEqual([]);
  });

  it("enqueues a durable vendor_sender_question_sync retry when the post-commit sync throws, and the dispatched retry converges the question", async () => {
    const q = getDb(ctx.db);
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    const enqueueSpy = vi
      .spyOn(backgroundJobs, "enqueueBackgroundJob")
      .mockResolvedValue(true);

    const { party, mailboxId } = await seedMemberAndMailbox("box-retry");
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Retry Shop",
      orderEmailSenders: [],
    });
    const senderAddr = "orders@notifications.synth-retry.example";
    const retry = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-retry-1",
      sender: `Synthetic Retry Shop <${senderAddr}>`,
      subject: "Your Synthetic Retry Shop order #7001",
      checksum: "d0".repeat(32),
      claimSenderVendor: null,
    });

    // Drop the question so the retry path exercises a fresh INSERT.
    await q
      .delete(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));
    enqueueSpy.mockClear();

    // Install a trigger that fails any INSERT on NeedsYouQuestion — simulates
    // a transient post-commit sync failure.
    await q.execute(sql`
      CREATE FUNCTION fail_synthetic_vsq_insert() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic transient failure'; END; $$;
    `);
    await q.execute(sql`
      CREATE TRIGGER fail_synthetic_vsq_insert
      BEFORE INSERT ON ${needsYouQuestion}
      FOR EACH ROW EXECUTE FUNCTION fail_synthetic_vsq_insert();
    `);

    // (a) `reconcileEmail` MUST NOT throw out of `flushAfterCommit` even though
    //     the post-commit sync throws.
    try {
      await reconcileEmail(ctx.db, retry.emailRow.id);
    } finally {
      await q.execute(
        sql`DROP TRIGGER fail_synthetic_vsq_insert ON ${needsYouQuestion}`,
      );
      await q.execute(sql`DROP FUNCTION fail_synthetic_vsq_insert()`);
    }

    // No question yet — the retry has not been dispatched.
    expect(
      await q
        .select()
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.kind, "vendor_sender")),
    ).toHaveLength(0);

    // (b) `vendor_sender_question_sync` message enqueued with emailId + sender.
    const retryCall = enqueueSpy.mock.calls.find(
      ([msg]) => msg.kind === "vendor_sender_question_sync",
    );
    expect(retryCall).toBeDefined();
    expect(retryCall![0]).toMatchObject({
      kind: "vendor_sender_question_sync",
      emailId: retry.emailRow.id,
      sender: retry.emailRow.sender,
    });
    expect(retryCall![1]).toMatchObject({ delaySeconds: 15 });

    // (c) Dispatching the retry through `executeBackgroundJobV4` converges the
    //     question — proves `vendor_sender_question_sync` is wired up and
    //     idempotent.
    enqueueSpy.mockRestore();
    const { executeBackgroundJobV4 } =
      await import("~/server/workflows/background-tasks/dispatch-v4");
    await executeBackgroundJobV4(ctx.db, retryCall![0]);

    const [converged] = await q
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, seller.entityId),
        ),
      );
    expect(converged?.status).toBe("open");
    expect(converged?.primaryEntityId).toBe(retry.emailRow.id);
  });

  it("ignores cross-member wrong-owner EmailPurchaseLink rows when evaluating vendor_sender eligibility", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    const { party, mailboxId } = await seedMemberAndMailbox("box-cross-owner");
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Cross Owner Shop",
      orderEmailSenders: [],
    });

    const seed = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-cross-owner-1",
      sender:
        "Synthetic Cross Owner Shop <orders@notifications.synth-cross.example>",
      subject: "Your Synthetic Cross Owner Shop order #8001",
      checksum: "e0".repeat(32),
      claimSenderVendor: null,
    });

    // Clear the open question so we re-run the batched producer from a clean
    // state with the cross-owner link in place.
    await getDb(ctx.db)
      .delete(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));

    // A wrong-owner purchase link (ownerEligible = false) must not suppress a
    // valid vendor_sender question. Seed one for this email pointing at a
    // sibling-member Purchase of the same candidate Vendor.
    const otherMemberPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.entityId,
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: seed.emailRow.id,
      purchaseId: otherMemberPurchase.id,
      kind: "linked",
      source: "member",
      ownerEligible: false,
    });

    // Re-run the producer; the wrong-owner link MUST be ignored and the
    // question MUST open on the email.
    await reconcileEmail(ctx.db, seed.emailRow.id);

    const [opened] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, seller.entityId),
        ),
      );
    expect(opened?.status).toBe("open");
    expect(opened?.primaryEntityId).toBe(seed.emailRow.id);

    // Direct producer call must also see the question — confirms
    // `loadVendorSenderEmailContextsBatch` filters the wrong-owner link out.
    const [emailFresh] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.id, seed.emailRow.id));
    const direct = await proposeVendorSenderQuestion(ctx.db, {
      emailId: emailFresh!.id,
    });
    expect(direct?.id).toBe(opened!.id);
    expect(direct?.status).toBe("open");
  });

  it("locks every open vendor_sender question for a sender in ORDER BY id ASC so concurrent confirmation + sibling reconciliation never deadlocks when two open questions exist for the same sender", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    const { party, mailboxId } = await seedMemberAndMailbox("box-two-vendor");
    const sender = "orders@notifications.synth-twovendor.example";
    const display = `Synthetic Two Vendor Shop <${sender}>`;

    // Two Vendors sharing this sender so we can land two open questions.
    const sellerA = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Alpha Vendor",
      orderEmailSenders: [],
    });
    const sellerB = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Beta Vendor",
      orderEmailSenders: [],
    });

    const mailA = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-two-vendor-a",
      sender: display,
      subject: "Synthetic Alpha Vendor order #7001",
      checksum: "aa".repeat(32),
      claimSenderVendor: null,
    });
    const mailB = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-two-vendor-b",
      // Display-name tier, so Beta wins consensus over Alpha's subject match.
      sender: `Synthetic Beta Vendor <${sender}>`,
      subject: "Synthetic Beta Vendor order #7002",
      checksum: "bb".repeat(32),
      claimSenderVendor: null,
    });

    // Wipe anything the natural producer opened and seed two explicit questions
    // for the same normalized sender, one per Vendor, so the deadlock scenario
    // is deterministic (two rows with `metadata.senderAddress = sender`).
    await getDb(ctx.db)
      .delete(needsYouQuestion)
      .where(eq(needsYouQuestion.kind, "vendor_sender"));

    const qA = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: vendorSenderDedupeKey(sender, sellerA.entityId),
      kind: "vendor_sender",
      urgency: "missing_fact",
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
      prompt: "Confirm sender for Alpha?",
      primaryEntity: "email",
      primaryEntityId: mailA.emailRow.id,
      primaryShortcode: mailA.emailRow.shortcode,
      secondaryEntity: "vendor",
      secondaryEntityId: sellerA.entityId,
      secondaryShortcode: sellerA.output.id,
      memberPartyId: null,
      actions: [
        {
          id: `confirm_vendor_sender:${sellerA.entityId}`,
          label: "Confirm for Alpha",
          kind: "confirm_vendor_sender",
          payload: {
            sender,
            vendorId: sellerA.output.id,
            vendorEntityId: sellerA.entityId,
            standing: true,
          },
        },
      ],
      metadata: {
        senderAddress: sender,
        emailChecksum: mailA.emailRow.checksum,
        emailSubject: mailA.emailRow.subject,
        missingFact: {
          fact: "Confirm Alpha",
          searchesTried: [],
          supplier: "member",
          unblocksCount: 1,
          materialityMinor: 0,
        },
      },
    });
    const qB = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: vendorSenderDedupeKey(sender, sellerB.entityId),
      kind: "vendor_sender",
      urgency: "missing_fact",
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
      prompt: "Confirm sender for Beta?",
      primaryEntity: "email",
      primaryEntityId: mailB.emailRow.id,
      primaryShortcode: mailB.emailRow.shortcode,
      secondaryEntity: "vendor",
      secondaryEntityId: sellerB.entityId,
      secondaryShortcode: sellerB.output.id,
      memberPartyId: null,
      actions: [
        {
          id: `confirm_vendor_sender:${sellerB.entityId}`,
          label: "Confirm for Beta",
          kind: "confirm_vendor_sender",
          payload: {
            sender,
            vendorId: sellerB.output.id,
            vendorEntityId: sellerB.entityId,
            standing: true,
          },
        },
      ],
      metadata: {
        senderAddress: sender,
        emailChecksum: mailB.emailRow.checksum,
        emailSubject: mailB.emailRow.subject,
        missingFact: {
          fact: "Confirm Beta",
          searchesTried: [],
          supplier: "member",
          unblocksCount: 1,
          materialityMinor: 0,
        },
      },
    });

    expect(qA).toBeDefined();
    expect(qB).toBeDefined();

    // Run concurrent rounds covering BOTH direct `answerNeedsYouQuestion` and
    // idempotent `machinery.decide` (`insideOuterTransaction === true`) against
    // `reconcilePrimaryVendorSenderQuestion`. Reset sender attribution between
    // rounds and assert BOTH paths actually succeed through ordered locking +
    // attribution + sender-wide dismissal (no silent refusal masking a bug or
    // wrapped PostgreSQL deadlock `40P01`).
    let directSuccesses = 0;
    let idempotentSuccesses = 0;
    for (let round = 0; round < 6; round++) {
      const useIdempotentPath = round % 2 === 1;
      const confirmTask = useIdempotentPath
        ? (async () => {
            const headers = new Headers({
              "idempotency-key": `multi-q-deadlock-round-${round}`,
            });
            const requestContext = requireActor(
              createTestRequestContext(ctx.db, {
                auth: { userId: ctx.actor.userId },
                headers,
              }),
            );
            const decided = await machineryHandlers.operations.decide({
              data: {
                questionId: qB!.id,
                actionId: `confirm_vendor_sender:${sellerB.entityId}`,
              },
              request: {
                principal: systemPrincipal(requestContext),
                signal: new AbortController().signal,
                headers,
              },
            });
            if (decided.ok) {
              idempotentSuccesses += 1;
              return;
            }
            if (
              decided.error.reason !== "JOB_NOT_FOUND" ||
              /deadlock|40P01|serialize/i.test(decided.error.message)
            ) {
              throw new Error(
                `Unexpected decide failure: ${decided.error.reason}: ${decided.error.message}`,
              );
            }
          })()
        : answerNeedsYouQuestion(
            ctx.db,
            ctx.actor,
            {
              questionId: qB!.id,
              actionId: `confirm_vendor_sender:${sellerB.entityId}`,
            },
            { memberPartyId: party.id },
          )
            .then(() => {
              directSuccesses += 1;
            })
            .catch((error: unknown) => {
              if (
                error instanceof AppError &&
                error.reason === "JOB_NOT_FOUND" &&
                !/deadlock|40P01|serialize/i.test(error.message)
              ) {
                return;
              }
              throw error;
            });

      await Promise.all([
        confirmTask,
        // Independent transaction mimicking the post-commit reconcile hook
        // for mailA's sender — must lock questions in the same id ASC order.
        withTransactionDatabase(ctx.db, async (tx) => {
          await reconcilePrimaryVendorSenderQuestion(tx, {
            id: mailA.emailRow.id,
            sender: display,
          });
        }),
      ]);

      // Reset sender attribution and reopen both questions so every round
      // genuinely exercises confirmation + ordered locking + sender dismissal
      // instead of failing early on `sender_already_verified`.
      await getDb(ctx.db)
        .update(vendorTable)
        .set({ orderEmailSenders: [] })
        .where(inArray(vendorTable.id, [sellerA.entityId, sellerB.entityId]));
      await getDb(ctx.db)
        .update(needsYouQuestion)
        .set({
          status: "open",
          answeredActionId: null,
          answeredByUserId: null,
          answeredAt: null,
          updatedAt: new Date(),
        })
        .where(inArray(needsYouQuestion.id, [qA!.id, qB!.id]));
    }
    expect(directSuccesses).toBeGreaterThan(0);
    expect(idempotentSuccesses).toBeGreaterThan(0);
  });

  it("reconciles a candidate-ambiguous primary Email to a still-unique sibling and confirms cleanly instead of dismissing the deduped question", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    const { party, mailboxId } = await seedMemberAndMailbox("box-ambig");
    const sender = "orders@notifications.synth-ambig.example";
    // Use a generic sender display name that matches ZERO Vendors so the
    // catalog falls through to the subject-match tier (where we can make the
    // primary subject ambiguous without also making the sibling ambiguous).
    const display = `Orders Processing Service <${sender}>`;

    const sellerPrimary = await createRepoEntity(ctx, "vendor", {
      name: "Syntheticambigprimaryshop",
      orderEmailSenders: [],
    });

    // Primary email's subject contains BOTH Vendor names as whole words. Once
    // the Collision Vendor is added below, subject-tier resolution returns two
    // matches → ambiguous.
    const primary = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-ambig-primary",
      sender: display,
      subject:
        "Your Syntheticambigprimaryshop order including a Syntheticcollisionbrand gift card",
      checksum: "c1".repeat(32),
      claimSenderVendor: null,
    });
    // Sibling email's subject uniquely contains only the primary Vendor's name.
    const sibling = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-ambig-sibling",
      sender: display,
      subject: "Your Syntheticambigprimaryshop order #4002",
      checksum: "c2".repeat(32),
      claimSenderVendor: null,
    });

    const [question] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, sellerPrimary.entityId),
        ),
      );
    expect(question).toBeDefined();

    // Pin the primary to the ambiguous Email so the natural producer's re-point
    // doesn't hide the scenario we're testing.
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({
        primaryEntityId: primary.emailRow.id,
        primaryShortcode: primary.emailRow.shortcode,
        metadata: {
          ...question!.metadata,
          emailChecksum: primary.emailRow.checksum,
          emailSubject: primary.emailRow.subject,
        },
      })
      .where(eq(needsYouQuestion.id, question!.id));

    // Add the Collision Vendor whose name also appears in primary's subject.
    // After this, catalog.resolveCandidate on primary returns null (two Vendors
    // match the subject) → eligibility reason `candidate_mismatch_or_ambiguous`.
    // The sibling's subject still uniquely matches the Primary Shop.
    await createRepoEntity(ctx, "vendor", {
      name: "Syntheticcollisionbrand",
      orderEmailSenders: [],
    });

    const confirmed = await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: question!.id,
        actionId: `confirm_vendor_sender:${sellerPrimary.entityId}`,
      },
      { memberPartyId: party.id },
    );
    expect(confirmed).toMatchObject({
      questionId: question!.id,
      kind: "confirm_vendor_sender",
    });

    const [after] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(after?.status).toBe("answered");
    // Re-pointed to the unambiguous sibling rather than dismissed.
    expect(after?.primaryEntityId).toBe(sibling.emailRow.id);

    const [vRow] = await getDb(ctx.db)
      .select({ senders: vendorTable.orderEmailSenders })
      .from(vendorTable)
      .where(eq(vendorTable.id, sellerPrimary.entityId));
    expect(vRow?.senders).toEqual([sender]);
  });

  it("preserves refreshed vendor_sender metadata when the question is re-pointed between validation and markNeedsYouAnswered", async () => {
    vi.spyOn(backgroundJobs, "enqueuePurchaseDiscovery").mockResolvedValue(
      true,
    );
    vi.spyOn(backgroundJobs, "enqueueBackgroundJob").mockResolvedValue(true);

    const { party, mailboxId } = await seedMemberAndMailbox("box-race-meta");
    const sender = "orders@notifications.synth-racemeta.example";
    const display = `Synthetic Race Meta Shop <${sender}>`;

    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Race Meta Shop",
      orderEmailSenders: [],
    });

    const primary = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-race-meta-primary",
      sender: display,
      subject: "Synthetic Race Meta Shop order #5001",
      checksum: "d1".repeat(32),
      claimSenderVendor: null,
    });
    const refreshed = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-race-meta-refreshed",
      sender: display,
      subject: "Synthetic Race Meta Shop order #5002",
      checksum: "d2".repeat(32),
      claimSenderVendor: null,
    });

    const [question] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.secondaryEntityId, seller.entityId),
        ),
      );
    expect(question).toBeDefined();

    // Pin question to the primary email so we can observe a controlled re-point.
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({
        primaryEntityId: primary.emailRow.id,
        primaryShortcode: primary.emailRow.shortcode,
        metadata: {
          ...question!.metadata,
          emailChecksum: primary.emailRow.checksum,
          emailSubject: primary.emailRow.subject,
        },
      })
      .where(eq(needsYouQuestion.id, question!.id));

    // Intercept the validator: let it run normally, then on its first ok result
    // re-point the question row to the refreshed sibling in a separate
    // transaction — simulating a concurrent post-commit sync landing between
    // validation and `markNeedsYouAnswered` when `insideOuterTransaction` holds
    // no FOR UPDATE on the question row.
    let injected = false;
    const originalValidate =
      vendorSenderQuestionModule.validateVendorSenderQuestionForConfirmation;
    const validateSpy = vi.spyOn(
      vendorSenderQuestionModule,
      "validateVendorSenderQuestionForConfirmation",
    );
    validateSpy.mockImplementation(async (tx, row, input) => {
      const result = await originalValidate(tx, row, input);
      if (!injected && result.eligible) {
        injected = true;
        await withTransactionDatabase(ctx.db, async (indepTx) => {
          await getDb(indepTx)
            .update(needsYouQuestion)
            .set({
              primaryEntityId: refreshed.emailRow.id,
              primaryShortcode: refreshed.emailRow.shortcode,
              metadata: {
                ...row.metadata,
                emailChecksum: refreshed.emailRow.checksum,
                emailSubject: refreshed.emailRow.subject,
              },
              updatedAt: new Date(),
            })
            .where(eq(needsYouQuestion.id, question!.id));
        });
      }
      return result;
    });

    // Drive confirmation through machinery.decide with an idempotency key so
    // `insideOuterTransaction === true` and the validator holds no row lock.
    const headers = new Headers({
      "idempotency-key": "race-meta-vendor-sender-idemp-1",
    });
    const requestContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
        headers,
      }),
    );
    const decided = await machineryHandlers.operations.decide({
      data: {
        questionId: question!.id,
        actionId: `confirm_vendor_sender:${seller.entityId}`,
      },
      request: {
        principal: systemPrincipal(requestContext),
        signal: new AbortController().signal,
        headers,
      },
    });
    validateSpy.mockRestore();
    expect(decided.ok).toBe(true);

    const [after] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(after?.status).toBe("answered");
    // Metadata must reflect the REFRESHED email, not the stale primary the
    // validator originally captured.
    expect(after?.primaryEntityId).toBe(refreshed.emailRow.id);
    expect(after?.metadata?.emailChecksum).toBe(refreshed.emailRow.checksum);
    expect(after?.metadata?.emailSubject).toBe(refreshed.emailRow.subject);
    // And `senderAttributionUndo` must be recorded on top of that fresh metadata.
    expect(after?.metadata?.senderAttributionUndo).toBeDefined();
  });

  it("rejects generic package-tracking services, shipping-label platforms, relay subdomains, and multi-vendor unmapped senders, and prunes stale open rows", async () => {
    const { party, mailboxId } = await seedMemberAndMailbox(
      "box-generic-trackers",
    );
    const orchard = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Orchard Devices",
      website: "https://synth-orchard.example/store",
    });
    const botanical = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Botanical Seeds",
      website: "https://synth-botanical.example",
    });
    const hardware = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Hardware Works",
      website: "https://synth-hardware.example",
    });
    const parentCorp = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Parent Corp",
      website: "https://www.synth-parent.example/",
    });
    const parentCloud = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Parent Cloud",
      browserDomains: ["cloud.synth-parent.example"],
    });
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ website: "https://cloud.synth-parent.example/" })
      .where(eq(vendorTable.id, parentCloud.entityId));
    const validBrand = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Denim Co",
      website: "https://synth-denim.example",
    });

    // 1. Generic package-tracking, shipping-label, delivery logistics, and
    //    multi-party relay senders must NEVER open vendor_sender questions.
    const blockedCases = [
      {
        id: "packagetrackr-track",
        sender: "Packagetrackr Track Service <track@packagetrackr.com>",
        subject:
          'RE: Your SynthStore.example order of "Synthetic Orchard Devices Keyboard..." has shipped!',
        checksum: "11".repeat(32),
        vendorId: orchard.entityId,
      },
      {
        id: "packagetrackr-team",
        sender: "Packagetrackr Team <team@packagetrackr.com>",
        subject:
          "Packagetrackr: Update [Out for Delivery] via Synthetic Hardware Works!",
        checksum: "12".repeat(32),
        vendorId: hardware.entityId,
      },
      {
        id: "endicia",
        sender: "Synthetic Botanical Seeds <no-reply@endicia.com>",
        subject: "Your package is estimated to arrive Friday",
        checksum: "13".repeat(32),
        vendorId: botanical.entityId,
      },
      {
        id: "grasshopper",
        sender:
          "Synthetic Freight <dispatch-100001@synth-carrier.grasshopperlabs.co>",
        subject: "Your Synthetic Hardware Works Delivery is Scheduled!",
        checksum: "14".repeat(32),
        vendorId: hardware.entityId,
      },
      {
        id: "ebay-members",
        sender: '"eBay - synth_user" <member_synth@members.ebay.com>',
        subject:
          "synth_user sent a message about Synthetic Hardware Works module",
        checksum: "15".repeat(32),
        vendorId: hardware.entityId,
      },
      {
        id: "google-voice-sms",
        sender:
          '"(555) 010-0100" <10000000001.10000000002.abc@txt.voice.google.com>',
        subject: "New text message from (555) 010-0100",
        checksum: "16".repeat(32),
        vendorId: parentCloud.entityId,
      },
    ];

    const blockedEmails = [];
    for (const item of blockedCases) {
      const settled = await settleUnresolvedIdentityEmail({
        partyId: party.id,
        mailboxId,
        messageId: `msg-${item.id}`,
        sender: item.sender,
        subject: item.subject,
        checksum: item.checksum,
        claimSenderVendor: null,
      });
      blockedEmails.push({ ...item, emailRow: settled.emailRow });
      expect(
        await proposeVendorSenderQuestion(ctx.db, {
          emailId: settled.emailRow.id,
          candidateVendorId: item.vendorId,
        }),
        `Expected no proposal for ${item.id}`,
      ).toBeNull();
    }

    // 2. Subdomain browserDomains (`cloud.synth-parent.example`) must NOT match
    //    bare `@synth-parent.example` or sibling `@wallet.synth-parent.example`,
    //    and Tier 3 subject matching must NOT propose an unrelated brand
    //    (`Synthetic Botanical Seeds`) on a domain already owned by live Vendors.
    const parentProtectionMail = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-parent-protection",
      sender: "Synthetic Trusted Stores <ts-noreply@synth-parent.example>",
      subject: "Your Synthetic Botanical Seeds Order is Protected",
      checksum: "17".repeat(32),
      claimSenderVendor: null,
    });
    const parentWalletMail = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-parent-wallet",
      sender: "Synthetic Wallet <noreply@wallet.synth-parent.example>",
      subject: "You ordered a Synthetic Parent Corp Card",
      checksum: "18".repeat(32),
      claimSenderVendor: null,
    });

    // `ts-noreply@synth-parent.example` must open ZERO questions (neither Cloud nor Botanical).
    expect(
      await getDb(ctx.db)
        .select()
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.kind, "vendor_sender"),
            eq(
              needsYouQuestion.primaryEntityId,
              parentProtectionMail.emailRow.id,
            ),
          ),
        ),
    ).toHaveLength(0);

    // `noreply@wallet.synth-parent.example` must match `Synthetic Parent Corp`
    // (which owns `synth-parent.example`), NOT `Synthetic Parent Cloud`.
    const [walletQuestion] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.primaryEntityId, parentWalletMail.emailRow.id),
        ),
      );
    expect(walletQuestion?.secondaryEntityId).toBe(parentCorp.entityId);

    // 3. An unlisted unmapped sender whose unsettled emails match 2+ distinct
    //    Vendors must auto-dismiss its previously opened question and open none.
    const unknownTracker = "updates@unlisted-tracker.example";
    const trackerMail1 = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-unlisted-1",
      sender: `Unlisted Tracker <${unknownTracker}>`,
      subject: "Shipment update for Synthetic Orchard Devices order",
      checksum: "19".repeat(32),
      claimSenderVendor: null,
    });
    const [openedBeforeSecondVendor] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.primaryEntityId, trackerMail1.emailRow.id),
        ),
      );
    expect(openedBeforeSecondVendor?.status).toBe("open");

    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-unlisted-2",
      sender: `Unlisted Tracker <${unknownTracker}>`,
      subject: "Shipment update for Synthetic Botanical Seeds order",
      checksum: "1a".repeat(32),
      claimSenderVendor: null,
    });
    const afterSecondVendor = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          sql`${needsYouQuestion.metadata}->>'senderAddress' = ${unknownTracker}`,
        ),
      );
    expect(afterSecondVendor.every((row) => row.status === "dismissed")).toBe(
      true,
    );

    // 4. Merchant-specific tracking subdomain (`no-reply@synth-denim.narvar.com`)
    //    still opens normally and survives pruning.
    const validNarvarMail = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-valid-narvar",
      sender: "Synthetic Denim Co <no-reply@synth-denim.narvar.com>",
      subject: "Your order has arrived!",
      checksum: "1b".repeat(32),
      claimSenderVendor: null,
    });
    const [validNarvarQuestion] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.primaryEntityId, validNarvarMail.emailRow.id),
        ),
      );
    expect(validNarvarQuestion?.status).toBe("open");
    expect(validNarvarQuestion?.secondaryEntityId).toBe(validBrand.entityId);

    // 5. Seed pre-existing stale open rows (simulating rows opened before this
    //    fix) and verify `pruneInvalidOpenVendorSenderQuestions` dismisses only
    //    the stale ones while preserving the valid merchant-subdomain question.
    const stalePackagetrackr = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: vendorSenderDedupeKey(
        "track@packagetrackr.com",
        orchard.entityId,
      ),
      kind: "vendor_sender",
      urgency: "missing_fact",
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
      prompt:
        "Confirm track@packagetrackr.com as a sender for Synthetic Orchard Devices?",
      primaryEntity: "email",
      primaryEntityId: blockedEmails[0]!.emailRow.id,
      primaryShortcode: blockedEmails[0]!.emailRow.shortcode,
      secondaryEntity: "vendor",
      secondaryEntityId: orchard.entityId,
      secondaryShortcode: orchard.output.id,
      memberPartyId: null,
      actions: [
        {
          id: `confirm_vendor_sender:${orchard.entityId}`,
          label: "Confirm",
          kind: "confirm_vendor_sender",
          payload: {
            sender: "track@packagetrackr.com",
            vendorId: orchard.output.id,
            vendorEntityId: orchard.entityId,
          },
        },
      ],
      metadata: {
        senderAddress: "track@packagetrackr.com",
        emailChecksum: blockedEmails[0]!.emailRow.checksum,
      },
    });
    const staleCloud = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: vendorSenderDedupeKey(
        "ts-noreply@synth-parent.example",
        parentCloud.entityId,
      ),
      kind: "vendor_sender",
      urgency: "missing_fact",
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
      prompt:
        "Confirm ts-noreply@synth-parent.example as a sender for Synthetic Parent Cloud?",
      primaryEntity: "email",
      primaryEntityId: parentProtectionMail.emailRow.id,
      primaryShortcode: parentProtectionMail.emailRow.shortcode,
      secondaryEntity: "vendor",
      secondaryEntityId: parentCloud.entityId,
      secondaryShortcode: parentCloud.output.id,
      memberPartyId: null,
      actions: [
        {
          id: `confirm_vendor_sender:${parentCloud.entityId}`,
          label: "Confirm",
          kind: "confirm_vendor_sender",
          payload: {
            sender: "ts-noreply@synth-parent.example",
            vendorId: parentCloud.output.id,
            vendorEntityId: parentCloud.entityId,
          },
        },
      ],
      metadata: {
        senderAddress: "ts-noreply@synth-parent.example",
        emailChecksum: parentProtectionMail.emailRow.checksum,
      },
    });
    const staleWalletCloud = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: vendorSenderDedupeKey(
        "noreply@wallet.synth-parent.example",
        parentCloud.entityId,
      ),
      kind: "vendor_sender",
      urgency: "missing_fact",
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
      prompt:
        "Confirm noreply@wallet.synth-parent.example as a sender for Synthetic Parent Cloud?",
      primaryEntity: "email",
      primaryEntityId: parentWalletMail.emailRow.id,
      primaryShortcode: parentWalletMail.emailRow.shortcode,
      secondaryEntity: "vendor",
      secondaryEntityId: parentCloud.entityId,
      secondaryShortcode: parentCloud.output.id,
      memberPartyId: null,
      actions: [
        {
          id: `confirm_vendor_sender:${parentCloud.entityId}`,
          label: "Confirm",
          kind: "confirm_vendor_sender",
          payload: {
            sender: "noreply@wallet.synth-parent.example",
            vendorId: parentCloud.output.id,
            vendorEntityId: parentCloud.entityId,
          },
        },
      ],
      metadata: {
        senderAddress: "noreply@wallet.synth-parent.example",
        emailChecksum: parentWalletMail.emailRow.checksum,
      },
    });

    const pruned = await pruneInvalidOpenVendorSenderQuestions(ctx.db);
    expect(pruned).toBe(3);

    const remainingOpen = await getDb(ctx.db)
      .select({
        id: needsYouQuestion.id,
        status: needsYouQuestion.status,
      })
      .from(needsYouQuestion)
      .where(
        inArray(needsYouQuestion.id, [
          stalePackagetrackr!.id,
          staleCloud!.id,
          staleWalletCloud!.id,
          validNarvarQuestion!.id,
          walletQuestion!.id,
        ]),
      );
    const statusById = new Map(remainingOpen.map((r) => [r.id, r.status]));
    expect(statusById.get(stalePackagetrackr!.id)).toBe("dismissed");
    expect(statusById.get(staleCloud!.id)).toBe("dismissed");
    expect(statusById.get(staleWalletCloud!.id)).toBe("dismissed");
    expect(statusById.get(validNarvarQuestion!.id)).toBe("open");
    expect(statusById.get(walletQuestion!.id)).toBe("open");

    // 6. A direct-to-consumer postage Vendor (`stamps.com`) still proves its
    //    own receipts via website domain even though `stamps.com` is blocked
    //    from generic `vendor_sender` proposals.
    const postageVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Postage Direct",
      website: "https://www.stamps.com/",
    });
    const postageProofs = await senderProofVendors(ctx.db, [
      "receipts@stamps.com",
    ]);
    expect(postageProofs.get("receipts@stamps.com")?.id).toBe(
      postageVendor.entityId,
    );

    // 7. Symmetric tier comparison: a weaker Tier 3 subject match NEVER
    //    dismisses or blocks a stronger Tier 2 display-name question (in either
    //    arrival order), while equal-tier conflicting emails (e.g. two display
    //    names or two direct matches) still dismiss.
    const reseller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Reseller Co",
    });
    const resellerSenderA = "orders@mail.synth-reseller-a.example";
    // Order A: strong display-name email arrives first, weak subject email second.
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-tier-a-strong",
      sender: `Synthetic Reseller Co <${resellerSenderA}>`,
      subject: "Your order #9001 shipped",
      checksum: "1c".repeat(32),
      claimSenderVendor: null,
    });
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-tier-a-weak",
      sender: `Orders <${resellerSenderA}>`,
      subject: "Your order of Synthetic Botanical Seeds shipped",
      checksum: "1d".repeat(32),
      claimSenderVendor: null,
    });
    const resellerAQuestions = await getDb(ctx.db)
      .select({
        secondaryEntityId: needsYouQuestion.secondaryEntityId,
        status: needsYouQuestion.status,
      })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          sql`${needsYouQuestion.metadata}->>'senderAddress' = ${resellerSenderA}`,
        ),
      );
    expect(resellerAQuestions).toEqual([
      { secondaryEntityId: reseller.entityId, status: "open" },
    ]);

    // Order B: weak subject email arrives first, strong display-name email second.
    const resellerSenderB = "orders@mail.synth-reseller-b.example";
    const resellerBWeakMail = await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-tier-b-weak",
      sender: `Orders <${resellerSenderB}>`,
      subject: "Your order of Synthetic Botanical Seeds shipped",
      checksum: "1e".repeat(32),
      claimSenderVendor: null,
    });
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-tier-b-strong",
      sender: `Synthetic Reseller Co <${resellerSenderB}>`,
      subject: "Your order #9002 shipped",
      checksum: "1f".repeat(32),
      claimSenderVendor: null,
    });
    const resellerBQuestions = await getDb(ctx.db)
      .select({
        secondaryEntityId: needsYouQuestion.secondaryEntityId,
        status: needsYouQuestion.status,
      })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          sql`${needsYouQuestion.metadata}->>'senderAddress' = ${resellerSenderB}`,
        ),
      );
    expect(resellerBQuestions.filter((row) => row.status === "open")).toEqual([
      { secondaryEntityId: reseller.entityId, status: "open" },
    ]);

    // A weaker question left open beside the winner (e.g. from before this rule)
    // closes when its own weaker Email re-syncs, without touching the winner.
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ status: "open" })
      .where(
        eq(
          needsYouQuestion.dedupeKey,
          vendorSenderDedupeKey(resellerSenderB, botanical.entityId),
        ),
      );
    await vendorSenderQuestionModule.syncVendorSenderNeedsYouForEmailPostCommit(
      ctx.db,
      { emailId: resellerBWeakMail.emailRow.id, sender: resellerSenderB },
    );
    expect(
      await getDb(ctx.db)
        .select({ secondaryEntityId: needsYouQuestion.secondaryEntityId })
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.status, "open"),
            sql`${needsYouQuestion.metadata}->>'senderAddress' = ${resellerSenderB}`,
          ),
        ),
    ).toEqual([{ secondaryEntityId: reseller.entityId }]);

    // Order C (three-email arrival orders: strong+w1+w2, w1+strong+w2, w1+w2+strong):
    // two conflicting weak subject matches must NEVER dismiss a stronger display-name
    // question, and only the stronger Vendor's question may remain open.
    for (const [label, order] of [
      ["strong-w1-w2", ["strong", "w1", "w2"]],
      ["w1-strong-w2", ["w1", "strong", "w2"]],
      ["w1-w2-strong", ["w1", "w2", "strong"]],
    ] as const) {
      const sender = `orders@mail.synth-reseller-${label}.example`;
      const messages = {
        strong: {
          messageId: `msg-3-${label}-strong`,
          sender: `Synthetic Reseller Co <${sender}>`,
          subject: "Your order #9100 shipped",
          checksum: `30${label.length}`.padEnd(64, "a"),
        },
        w1: {
          messageId: `msg-3-${label}-w1`,
          sender: `Orders <${sender}>`,
          subject: "Your order of Synthetic Botanical Seeds shipped",
          checksum: `31${label.length}`.padEnd(64, "b"),
        },
        w2: {
          messageId: `msg-3-${label}-w2`,
          sender: `Orders <${sender}>`,
          subject: "Your order of Synthetic Orchard Devices shipped",
          checksum: `32${label.length}`.padEnd(64, "c"),
        },
      };
      for (const step of order) {
        await settleUnresolvedIdentityEmail({
          partyId: party.id,
          mailboxId,
          ...messages[step],
          claimSenderVendor: null,
        });
      }
      const openRows = await getDb(ctx.db)
        .select({
          secondaryEntityId: needsYouQuestion.secondaryEntityId,
          status: needsYouQuestion.status,
        })
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.kind, "vendor_sender"),
            eq(needsYouQuestion.status, "open"),
            sql`${needsYouQuestion.metadata}->>'senderAddress' = ${sender}`,
          ),
        );
      expect(openRows).toEqual([
        { secondaryEntityId: reseller.entityId, status: "open" },
      ]);
    }

    // Equal-tier conflict: two direct (`waitingOn.vendorId`) matches for
    // different Vendors on the same unmapped sender dismiss all open questions.
    const directMultiSender = "notify@unlisted-direct-tracker.example";
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-direct-multi-1",
      sender: `Direct Tracker <${directMultiSender}>`,
      subject: "Package update 1",
      checksum: "20".repeat(32),
      claimSenderVendor: null,
      waitingOnVendorId: orchard.entityId,
    });
    await settleUnresolvedIdentityEmail({
      partyId: party.id,
      mailboxId,
      messageId: "msg-direct-multi-2",
      sender: `Direct Tracker <${directMultiSender}>`,
      subject: "Package update 2",
      checksum: "21".repeat(32),
      claimSenderVendor: null,
      waitingOnVendorId: botanical.entityId,
    });

    const directMultiQuestions = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          sql`${needsYouQuestion.metadata}->>'senderAddress' = ${directMultiSender}`,
        ),
      );
    expect(directMultiQuestions.length).toBeGreaterThan(0);
    expect(
      directMultiQuestions.every((row) => row.status === "dismissed"),
    ).toBe(true);
  });

  /**
   * Two Vendors and the waiting Emails that can name them from one sender:
   * `aName` at the display-name tier, `aSubject` / `bSubject` at the subject tier.
   */
  async function seedConsensusSender(label: string) {
    const { party, mailboxId } = await seedMemberAndMailbox(`box-${label}`);
    const vendorA = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Maple Goods",
      orderEmailSenders: [],
    });
    const vendorB = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Cedar Tools",
      orderEmailSenders: [],
    });
    const mailFor = (sender: string) => ({
      aName: {
        sender: `Synthetic Maple Goods <${sender}>`,
        subject: "Your order shipped",
      },
      aSubject: {
        sender: `Orders <${sender}>`,
        subject: "Your Synthetic Maple Goods order",
      },
      bSubject: {
        sender: `Orders <${sender}>`,
        subject: "Your Synthetic Cedar Tools order",
      },
    });
    let sequence = 0;
    const arrive = async (
      sender: string,
      step: keyof ReturnType<typeof mailFor>,
    ) => {
      sequence += 1;
      const { emailRow } = await settleUnresolvedIdentityEmail({
        partyId: party.id,
        mailboxId,
        messageId: `msg-${label}-${sequence}`,
        ...mailFor(sender)[step],
        checksum: sequence.toString(16).padStart(64, "0"),
        claimSenderVendor: null,
      });
      return emailRow;
    };
    const questionFor = async (sender: string, vendorId: string) => {
      const [row] = await getDb(ctx.db)
        .select()
        .from(needsYouQuestion)
        .where(
          eq(
            needsYouQuestion.dedupeKey,
            vendorSenderDedupeKey(sender, parseEntityId("vendor", vendorId)),
          ),
        );
      return row;
    };
    const openVendorIds = async (sender: string) =>
      (
        await getDb(ctx.db)
          .select({ vendorId: needsYouQuestion.secondaryEntityId })
          .from(needsYouQuestion)
          .where(
            and(
              eq(needsYouQuestion.kind, "vendor_sender"),
              eq(needsYouQuestion.status, "open"),
              sql`${needsYouQuestion.metadata}->>'senderAddress' = ${sender}`,
            ),
          )
      ).map((row) => row.vendorId);
    return { party, vendorA, vendorB, arrive, questionFor, openVendorIds };
  }

  it("opens the consensus Vendor's question in every arrival order, re-opening a system dismissal but never a member's", async () => {
    const { party, vendorA, arrive, questionFor, openVendorIds } =
      await seedConsensusSender("consensus-order");

    for (const [index, order] of (
      [
        ["aSubject", "bSubject", "aName"],
        ["bSubject", "aSubject", "aName"],
        ["aName", "bSubject", "aSubject"],
      ] as const
    ).entries()) {
      const sender = `orders@mail.synth-consensus-${index}.example`;
      for (const step of order) await arrive(sender, step);
      expect({ order, open: await openVendorIds(sender) }).toEqual({
        order,
        open: [vendorA.entityId],
      });
    }

    // A member's "Not this vendor" outlives the same stronger evidence.
    const sender = "orders@mail.synth-consensus-member.example";
    await arrive(sender, "aSubject");
    const question = await questionFor(sender, vendorA.entityId);
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: question!.id,
        actionId: `dismiss_vendor_sender:${vendorA.entityId}`,
      },
      { memberPartyId: party.id },
    );
    await arrive(sender, "bSubject");
    await arrive(sender, "aName");
    expect(await openVendorIds(sender)).toEqual([]);
    expect(await questionFor(sender, vendorA.entityId)).toMatchObject({
      status: "dismissed",
      answeredByUserId: ctx.actor.userId,
    });
  });

  it("dismisses instead of re-pointing when the Emails left after the primary settles tie between Vendors", async () => {
    const { vendorA, arrive, questionFor, openVendorIds } =
      await seedConsensusSender("consensus-replace");
    const sender = "orders@mail.synth-consensus-replace.example";
    await arrive(sender, "aSubject");
    await arrive(sender, "bSubject");
    const named = await arrive(sender, "aName");
    expect(await openVendorIds(sender)).toEqual([vendorA.entityId]);
    expect((await questionFor(sender, vendorA.entityId))?.primaryEntityId).toBe(
      named.id,
    );

    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.id, named.id));
    await reconcileEmail(ctx.db, named.id);

    expect(await openVendorIds(sender)).toEqual([]);
    expect(await questionFor(sender, vendorA.entityId)).toMatchObject({
      status: "dismissed",
      answeredByUserId: null,
      answeredActionId: null,
    });
  });

  it("refuses to confirm a sender that a not-yet-synced Email contests, and closes the question", async () => {
    const { party, vendorA, arrive, questionFor } =
      await seedConsensusSender("consensus-confirm");
    const sender = "orders@mail.synth-consensus-confirm.example";
    await arrive(sender, "aSubject");
    const question = await questionFor(sender, vendorA.entityId);
    expect(question?.status).toBe("open");
    await arrive(sender, "bSubject");
    // Put the question back as it stood before B's post-commit sync ran.
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ status: "open" })
      .where(eq(needsYouQuestion.id, question!.id));

    await expectRejectedAndDismissed(question!.id, vendorA.entityId, party.id);
  });
});
