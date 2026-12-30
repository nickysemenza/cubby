import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  answerNeedsYouCluster,
  answerNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/answer-needs-you";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { settleMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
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
  VENDOR_SENDER_CLUSTER_KEY,
  vendorSenderDedupeKey,
} from "~/domains/purchase-import/server/repo/vendor-sender-question";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  account,
  auditLog,
  email as emailTable,
  run,
  runOperation,
  vendor as vendorTable,
} from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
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

  async function settleUnresolvedIdentityEmail(input: {
    partyId: ReturnType<typeof parseEntityId<"ledgerParty">>;
    mailboxId: string;
    messageId: string;
    sender: string;
    subject: string;
    checksum: string;
    claimSenderVendor?: { id: string; name: string } | null;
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
      userId: ctx.actor.userId,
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
        waitingOn: null,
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
    expect(discoverySpy).toHaveBeenCalledWith("repair");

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

    // Rival keeps ownership and candidate remains unchanged; question stayed open.
    const [attribution] = await readSenderAttributions(ctx.db, [
      "orders@synth-conflict.example",
    ]);
    expect(attribution).toMatchObject({
      state: "verified",
      vendorId: rival.output.id,
    });
    const [stillOpen] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(stillOpen?.status).toBe("open");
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
      sender,
      restoredVendorIds: [alpha.entityId],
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
});
