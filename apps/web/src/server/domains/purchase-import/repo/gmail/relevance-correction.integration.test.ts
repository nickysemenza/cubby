/** Member correction must retain only the exact reviewed original, preserve prediction
 * history and disposition, refuse authority/content races, and clean only new cache keys. */
import { emailId } from "@cubby/schemas/identifiers";
import { runEntityId } from "@cubby/schemas/identifiers";
import { MAIL_ATTACHMENT_MAX_BYTES } from "@cubby/schemas/mailbox-research";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as choices from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { account } from "~/server/db/auth.schema";
import {
  getDb,
  withTransaction,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import {
  email as emailTable,
  emailClassificationObservation,
  emailCandidateObservation,
  orderMail,
  orderMailAttachment,
  importSourceClaim,
  aiUsage,
  run,
  image,
} from "~/server/db/schema";
import { emailReviewsRead as emailReview } from "~/server/domains/email/repo/email-decision-sql";
import { resolveOrderMailContent } from "~/server/domains/mail/repo/retained-mail";
import { readEmailProtectingIntent } from "~/server/domains/purchase-import/repo/email-review-intent";
import { reviewEmailEvidence } from "~/server/domains/purchase-import/repo/mail-decision-review";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { kernelCtx } from "~/server/domains/run/service/suggestion-sweep.fixtures";

import { withEmailEvidenceWrite } from "../email-evidence-write-scope";
import { productionOrderMailAttachmentStorage } from "./attachment-storage";
import { originalChecksum } from "./checksum";
import { normalizeMessage } from "./normalize";
import { recordEmailClassificationObservation } from "./observations";
import * as providers from "./provider";
import {
  correctEmailRelevance,
  prepareEmailRelevanceCorrection,
  publishPreparedEmailRelevanceCorrection,
  discardPreparedEmailRelevanceCorrection,
  withEmailRelevancePreparation,
} from "./relevance-correction";
import type { GmailMessage, GmailProvider } from "./types";

const mailboxId = "synthetic-correction-mailbox";
const messageId = "synthetic-correction-message";
const pdf = Buffer.from("Synthetic reviewed attachment bytes");
describe("member-only exact original relevance correction", () => {
  const ctx = withTestDb();
  afterEach(() => vi.restoreAllMocks());
  async function fixture(sameChecksum = false) {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic correction member",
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
    let message: GmailMessage = {
      id: messageId,
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            partId: "body",
            mimeType: "text/plain",
            body: {
              data: Buffer.from("Synthetic reviewed original body").toString(
                "base64url",
              ),
            },
          },
          {
            partId: "pdf",
            filename: "synthetic.pdf",
            mimeType: "application/pdf",
            body: { attachmentId: "synthetic-pdf", size: pdf.length },
          },
        ],
      },
    };
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId,
      messageId,
      checksum: sameChecksum
        ? await originalChecksum(normalizeMessage(mailboxId, message))
        : "a".repeat(64),
      classification: "unrelated",
      classificationStage: null,
      classificationReason: null,
      classificationVersion: "synthetic-history",
      status: "completed",
      contentClearedAt: new Date(),
      executionPolicy: "classification_only",
    });
    const getMessage = vi.fn<GmailProvider["getMessage"]>(async () => message);
    const getAttachment = vi.fn<GmailProvider["getAttachment"]>(async () => ({
      data: pdf.toString("base64url"),
      size: pdf.length,
    }));
    const provider: GmailProvider = {
      getMessage,
      getAttachment,
      listMessages: async () => ({}),
      listHistory: async () => ({}),
      getProfile: async () => ({ historyId: "1" }),
    };
    const factory = vi
      .spyOn(providers, "gmailProviderForUser")
      .mockResolvedValue(provider);
    const objects = new Map<string, Uint8Array>();
    const put = vi
      .spyOn(productionOrderMailAttachmentStorage, "put")
      .mockImplementation(async (key, bytes) => {
        objects.set(key, bytes);
      });
    const remove = vi
      .spyOn(productionOrderMailAttachmentStorage, "delete")
      .mockImplementation(async (key) => {
        objects.delete(key);
      });
    const model = vi
      .spyOn(choices, "runDecisionChoice")
      .mockImplementation(async () => {
        throw new Error("Correction cannot invoke a model");
      });
    const expectedChanges: Partial<typeof emailTable.$inferSelect> = {};
    const input = {
      id: email.shortcode,
      expectedChecksum: email.checksum,
      reviewedChecksum: await originalChecksum(
        normalizeMessage(mailboxId, message),
      ),
      classification: "related" as const,
      reason: "Synthetic member reviewed this original",
    };
    return {
      email,
      expectedChanges,
      party,
      input,
      getMessage,
      getAttachment,
      factory,
      put,
      remove,
      objects,
      model,
      message: () => message,
      setMessage: (value: GmailMessage) => {
        message = value;
      },
    };
  }
  async function sharedReviewFixture() {
    const f = await fixture(true);

    const observation = await recordEmailClassificationObservation(ctx.db, {
      emailId: f.email.id,
      checksum: f.input.reviewedChecksum,
      classification: "related",
      stage: "decision",
      reason: "Synthetic reviewed prediction",
      classificationVersion: "synthetic",
      model: "typesafe/jev",
    });
    const review = {
      kind: "email_relevance" as const,
      id: observation.id,
      checksum: observation.checksum,
      operationId: "synthetic-prepared-review",
      verdict: "wrong" as const,
      intent: "apply" as const,
      expectedFingerprint: f.input.reviewedChecksum,
      correction: { present: true as const, value: "uncertain" },
    };
    return { ...f, review };
  }
  async function replaceConnectedAccount() {
    await getDb(ctx.db).delete(account).where(eq(account.accountId, mailboxId));
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
  }
  it("refuses account replacement after staging and cleans only its unadopted bytes", async () => {
    const f = await fixture();
    const before = await evidence();
    const prepared = await prepareEmailRelevanceCorrection(
      ctx.db,
      f.input,
      ctx.actor,
    );
    await replaceConnectedAccount();
    await expect(
      withEmailRelevancePreparation(ctx.db, prepared, (value) =>
        withEmailEvidenceWrite(ctx.db, (tx, scope) =>
          publishPreparedEmailRelevanceCorrection(tx, value, ctx.actor, scope),
        ),
      ),
    ).rejects.toThrow("identity changed during retrieval");
    expect(await evidence()).toEqual(before);
    expect(f.objects.size).toBe(0);
  });
  it("refuses routing changed during retrieval before staging another upload", async () => {
    const f = await fixture(true);

    const input = { ...f.input, expectedChecksum: f.input.reviewedChecksum };
    f.getMessage.mockImplementationOnce(async () => {
      await correctEmailRelevance(
        ctx.db,
        {
          ...input,
          classification: "uncertain",
          reason: "Synthetic newer correction during retrieval",
        },
        ctx.actor,
      );
      return f.message();
    });
    await expect(
      prepareEmailRelevanceCorrection(ctx.db, input, ctx.actor),
    ).rejects.toThrow(
      "Email routing or source changed during correction preparation",
    );
    expect(f.put).toHaveBeenCalledTimes(1);
    expect(f.objects.size).toBe(1);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(emailTable)
          .where(eq(emailTable.id, f.email.id))
      )[0],
    ).toMatchObject({
      classification: "uncertain",
      classificationReason: "Synthetic newer correction during retrieval",
    });
  });
  it("refuses older prepared routing after a newer same-original correction publishes", async () => {
    const f = await fixture(true);
    // Both corrections review the same retained bytes; checksum equality cannot order them.

    const input = { ...f.input, expectedChecksum: f.input.reviewedChecksum };
    const prepared = await prepareEmailRelevanceCorrection(
      ctx.db,
      input,
      ctx.actor,
    );
    await correctEmailRelevance(
      ctx.db,
      {
        ...input,
        classification: "uncertain",
        reason: "Synthetic newer member correction",
      },
      ctx.actor,
    );
    const [newer] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.id, f.email.id));
    const observations = await getDb(ctx.db)
      .select()
      .from(emailClassificationObservation);
    await expect(
      withEmailRelevancePreparation(ctx.db, prepared, (value) =>
        withEmailEvidenceWrite(ctx.db, (tx, scope) =>
          publishPreparedEmailRelevanceCorrection(tx, value, ctx.actor, scope),
        ),
      ),
    ).rejects.toThrow(
      "Email routing or source changed during correction preparation",
    );
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(emailTable)
          .where(eq(emailTable.id, f.email.id))
      )[0],
    ).toEqual(newer);
    expect(
      await getDb(ctx.db).select().from(emailClassificationObservation),
    ).toEqual(observations);
    expect(f.objects.size).toBe(1);
  });
  it("replays a successful shared application without consulting an unavailable provider", async () => {
    const f = await sharedReviewFixture();
    const first = await reviewEmailEvidence(ctx.db, kernelCtx(ctx), f.review);
    const application = (
      await getDb(ctx.db)
        .select()
        .from(emailReview)
        .where(eq(emailReview.subjectId, f.review.id))
    ).find(
      (event) =>
        event.operationId === `command-application:${f.review.operationId}`,
    );
    expect(application).toBeDefined();
    const frontier = await readEmailProtectingIntent(
      ctx.db,
      emailId.parse(f.email.id),
    );
    expect(frontier).toMatchObject({
      status: "captured",
      feedbackIds: expect.arrayContaining([first.feedbackId]),
    });
    if (frontier.status !== "captured") throw new Error(frontier.reason);
    expect(frontier.feedbackIds).not.toContain(application?.id);
    f.factory.mockRejectedValue(
      new Error("Synthetic provider unavailable after success"),
    );
    expect(await reviewEmailEvidence(ctx.db, kernelCtx(ctx), f.review)).toEqual(
      first,
    );
    expect(f.factory).toHaveBeenCalledTimes(1);
    expect(f.getMessage).toHaveBeenCalledTimes(1);
    expect(f.put).toHaveBeenCalledTimes(1);
  });
  it("refuses a correction capability from another transaction before changing evidence", async () => {
    const f = await fixture();
    const prepared = await prepareEmailRelevanceCorrection(
      ctx.db,
      f.input,
      ctx.actor,
    );
    const before = await evidence();
    await withEmailEvidenceWrite(ctx.db, async (_db, scope) => {
      await expect(
        withTransaction(ctx.db, (tx) =>
          publishPreparedEmailRelevanceCorrection(
            databaseForTransaction(tx),
            prepared,
            ctx.actor,
            scope,
          ),
        ),
      ).rejects.toThrow("not active for this transaction");
    });
    expect(await evidence()).toEqual(before);
    await discardPreparedEmailRelevanceCorrection(ctx.db, prepared);
    expect(f.objects.size).toBe(0);
  });

  it("rolls back publication and discards only unadopted staged bytes", async () => {
    const f = await fixture();
    const before = await evidence();
    const prepared = await prepareEmailRelevanceCorrection(
      ctx.db,
      f.input,
      ctx.actor,
    );
    await expect(
      withEmailRelevancePreparation(ctx.db, prepared, (prepared) =>
        withEmailEvidenceWrite(ctx.db, async (tx, scope) => {
          await publishPreparedEmailRelevanceCorrection(
            tx,
            prepared,
            ctx.actor,
            scope,
          );
          throw new Error("Synthetic caller receipt failure");
        }),
      ),
    ).rejects.toThrow("Synthetic caller receipt failure");
    expect(await evidence()).toEqual(before);
    expect(f.objects.size).toBe(0);
  });
  it("applies a domain-supported relevance correction through shared review", async () => {
    const f = await fixture(true);

    const observation = await recordEmailClassificationObservation(ctx.db, {
      emailId: f.email.id,
      checksum: f.input.reviewedChecksum,
      classification: "related",
      stage: "decision",
      reason: "Synthetic reviewed prediction",
      classificationVersion: "synthetic",
      model: "typesafe/jev",
    });
    expect(
      await reviewEmailEvidence(ctx.db, kernelCtx(ctx), {
        kind: "email_relevance" as const,
        id: observation.id,
        checksum: observation.checksum,
        operationId: "synthetic-valid-relevance",
        verdict: "wrong",
        intent: "apply",
        expectedFingerprint: f.input.reviewedChecksum,
        correction: { present: true, value: "uncertain" },
      }),
    ).toMatchObject({ applied: true });
    const [stored] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.id, f.email.id));
    expect(stored).toMatchObject({
      checksum: f.input.reviewedChecksum,
      classification: "uncertain",
      classificationStage: "resolution",
    });
    expect(f.getMessage).toHaveBeenCalledTimes(1);
    expect(f.model).not.toHaveBeenCalled();
  });
  async function configureContentFailure(
    f: Awaited<ReturnType<typeof fixture>>,
    input: Awaited<ReturnType<typeof fixture>>["input"],
    failure: string,
  ) {
    if (failure === "changed_id")
      f.setMessage({ ...f.message(), id: "different-synthetic-message" });
    if (failure === "spam")
      f.setMessage({ ...f.message(), labelIds: ["SPAM"] });
    if (failure === "unavailable") f.setMessage({ id: messageId });
    if (failure === "oversize_body")
      f.setMessage({
        id: messageId,
        payload: {
          mimeType: "text/plain",
          body: {
            data: Buffer.from(
              "x".repeat(MAIL_ATTACHMENT_MAX_BYTES + 1),
            ).toString("base64url"),
          },
        },
      });
    if (failure === "aggregate_body")
      f.setMessage({
        id: messageId,
        payload: {
          mimeType: "multipart/alternative",
          parts: ["text/plain", "text/html"].map((mimeType) => ({
            mimeType,
            body: {
              data: Buffer.from("x".repeat(2 * 1024 * 1024)).toString(
                "base64url",
              ),
            },
          })),
        },
      });
    if (
      failure === "oversize_attachment" ||
      failure === "aggregate_attachments"
    ) {
      const size =
        failure === "oversize_attachment"
          ? MAIL_ATTACHMENT_MAX_BYTES + 1
          : 2 * 1024 * 1024;
      f.setMessage({
        id: messageId,
        payload: {
          mimeType: "multipart/mixed",
          parts: Array.from(
            { length: failure === "oversize_attachment" ? 1 : 2 },
            (_, index) => ({
              partId: `part-${index}`,
              filename: `synthetic-${index}.pdf`,
              mimeType: "application/pdf",
              body: { attachmentId: `synthetic-${index}`, size },
            }),
          ),
        },
      });
      f.getAttachment.mockResolvedValue({
        data: Buffer.alloc(size).toString("base64url"),
        size,
      });
    }
    if (
      [
        "oversize_body",
        "aggregate_body",
        "oversize_attachment",
        "aggregate_attachments",
        "unavailable",
      ].includes(failure)
    )
      input = {
        ...input,
        reviewedChecksum: await originalChecksum(
          normalizeMessage(mailboxId, f.message()),
        ),
      };
    if (failure === "changed_attachment_size")
      f.getAttachment.mockResolvedValue({
        data: Buffer.from("wrong").toString("base64url"),
        size: pdf.length,
      });
    if (failure === "owner_transfers_during_fetch") {
      const foreign = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic transferred member",
        kind: "member",
      });
      f.expectedChanges.ledgerPartyId = foreign.id;
      f.getMessage.mockImplementation(async () => {
        const [changed] = await getDb(ctx.db)
          .update(emailTable)
          .set({ ledgerPartyId: foreign.id })
          .where(eq(emailTable.id, f.email.id))
          .returning({ updatedAt: emailTable.updatedAt });
        if (!changed) throw new Error("Synthetic ownership race Email missing");
        f.expectedChanges.updatedAt = changed.updatedAt;
        return f.message();
      });
    }
    if (failure === "account_removed_during_fetch")
      f.getMessage.mockImplementation(async () => {
        await getDb(ctx.db)
          .delete(account)
          .where(eq(account.accountId, mailboxId));
        return f.message();
      });
    return input;
  }
  async function evidence() {
    return {
      emails: await getDb(ctx.db).select().from(emailTable),
      predictions: await getDb(ctx.db)
        .select()
        .from(emailClassificationObservation),
      originals: await getDb(ctx.db).select().from(orderMail),
      attachments: await getDb(ctx.db).select().from(orderMailAttachment),
      candidates: await getDb(ctx.db).select().from(emailCandidateObservation),
      claims: await getDb(ctx.db).select().from(importSourceClaim),
      usage: await getDb(ctx.db).select().from(aiUsage),
      runs: await getDb(ctx.db).select().from(run),
    };
  }
  it.each(["related", "uncertain"] as const)(
    "retains the reviewed discarded original with %s resolution without admission",
    async (classification) => {
      const f = await fixture();
      await getDb(ctx.db).execute(sql`
        INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, attempts, "availableAt")
        VALUES (${"emailState"}, ${f.email.id}, ${"money"}, 'synthetic exhaustion', 5, now() + interval '1 hour')
        ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET attempts = 5, "availableAt" = excluded."availableAt"
      `);
      const corrected = await correctEmailRelevance(
        ctx.db,
        { ...f.input, classification },
        ctx.actor,
      );
      expect(corrected).toEqual({
        id: f.email.shortcode,
        checksum: f.email.checksum,
        classification,
        originalAvailable: true,
      });
      const [immediate] = await getDb(ctx.db)
        .select({ classification: emailTable.classification })
        .from(emailTable)
        .where(eq(emailTable.id, f.email.id));
      expect(immediate?.classification).toBe(classification);
      // The returned identity remains usable for another correction of the same bytes.
      expect(
        await correctEmailRelevance(
          ctx.db,
          {
            ...f.input,
            classification,
            expectedChecksum: corrected.checksum,
          },
          ctx.actor,
        ),
      ).toEqual(corrected);
      const after = await evidence();
      expect(after.emails).toHaveLength(1);
      expect(after.emails[0]).toMatchObject({
        classification,
        classificationStage: "resolution",
        classificationReason: f.input.reason,
        checksum: f.email.checksum,
        status: "completed",
        runId: null,
        contentClearedAt: null,
      });
      expect(after.originals).toHaveLength(1);
      expect(after.originals[0]).toMatchObject({
        rawChecksum: f.input.reviewedChecksum,
        content: null,
        hasRetainedText: true,
        hasRetainedBody: true,
      });
      expect(
        after.originals[0]
          ? await resolveOrderMailContent(after.originals[0])
          : null,
      ).toMatchObject({
        bodyText: "Synthetic reviewed original body",
      });
      const resolution = after.predictions.find(
        (prediction) => prediction.stage === "resolution",
      );
      if (!resolution) throw new Error("Synthetic resolution missing");
      expect(resolution.publication).toMatchObject({
        originalCapture: {
          status: "complete",
          binding: {
            ledgerPartyId: f.email.ledgerPartyId,
            mailboxId,
            messageId,
          },
        },
      });
      expect(after.predictions).toHaveLength(2);
      expect(after.predictions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            classification: "unrelated",
            checksum: f.email.checksum,
            stage: null,
            reason: null,
            model: null,
          }),
          expect.objectContaining({
            classification,
            stage: "resolution",
            reason: f.input.reason,
            model: null,
            promptVersion: null,
            operation: null,
            usageId: null,
          }),
        ]),
      );
      expect(after.attachments).toHaveLength(1);
      const attachment = after.attachments[0];
      if (!attachment?.pendingObjectKey)
        throw new Error("Synthetic correction cache missing");
      expect(
        Array.from(f.objects.get(attachment.pendingObjectKey) ?? []),
      ).toEqual(Array.from(pdf));
      expect(after.candidates).toEqual([]);
      expect(after.claims).toEqual([]);
      expect(after.usage).toEqual([]);
      expect(after.runs).toEqual([]);
      expect(f.model).not.toHaveBeenCalled();
      expect(f.remove).not.toHaveBeenCalled();
    },
  );
  it.each([
    "stale_expected",
    "stale_reviewed",
    "foreign_owner",
    "disconnected_account",
    "pi_actor",
    "frozen_assignment",
    "ambiguous_assignment",
    "changed_id",
    "spam",
    "unavailable",
    "oversize_body",
    "aggregate_body",
    "oversize_attachment",
    "aggregate_attachments",
    "changed_attachment_size",
    "owner_transfers_during_fetch",
    "account_removed_during_fetch",
  ] as const)(
    "refuses %s without retaining content or replacing prediction",
    async (failure) => {
      const f = await fixture();
      let input = f.input;
      let actor = ctx.actor;
      if (failure === "stale_expected")
        input = { ...input, expectedChecksum: "b".repeat(64) };
      if (failure === "stale_reviewed")
        input = { ...input, reviewedChecksum: "b".repeat(64) };
      if (failure === "foreign_owner")
        await getDb(ctx.db)
          .update(emailTable)
          .set({
            ledgerPartyId: (
              await insertWithShortcode(ctx.db, "ledgerParty", {
                name: "Synthetic foreign member",
                kind: "member",
              })
            ).id,
          })
          .where(eq(emailTable.id, f.email.id));
      if (failure === "disconnected_account")
        await getDb(ctx.db)
          .delete(account)
          .where(eq(account.accountId, mailboxId));
      if (failure === "pi_actor")
        actor = {
          ...actor,
          agentId: "pi:synthetic",
          runId: runEntityId.parse(crypto.randomUUID()),
        };
      if (
        failure === "frozen_assignment" ||
        failure === "ambiguous_assignment"
      ) {
        const [shell] = await getDb(ctx.db)
          .insert(orderMail)
          .values({
            ledgerPartyId: f.party.id,
            rawChecksum: f.email.checksum,
            content: {
              snippet: null,
              bodyText: "Synthetic frozen accepted evidence",
              bodyHtml: null,
            },
            hasRetainedText: true,
            hasRetainedBody: true,
          })
          .returning();
        if (!shell) throw new Error("Synthetic frozen shell missing");
        const runId = await ensureRun(ctx.db, ctx.actor, {
          purpose: "mail_import",
          trigger: "manual",
          status: "running",
          input: {
            kind: "mail_research",
            sources: [
              {
                orderMailId: shell.id,
                checksum:
                  failure === "frozen_assignment"
                    ? f.email.checksum
                    : "b".repeat(64),
              },
            ],
          },
        });
        await getDb(ctx.db)
          .update(emailTable)
          .set({
            runId: runEntityId.parse(runId),
            orderMailId: shell.id,
            status: "unsettled",
          })
          .where(eq(emailTable.id, f.email.id));
      }
      input = await configureContentFailure(f, input, failure);
      const before = await evidence();
      await expect(correctEmailRelevance(ctx.db, input, actor)).rejects.toThrow(
        /Email|member|Run|checksum|original|attachment|size|bound|excluded|bytes|account/iu,
      );
      const after = await evidence();
      const expectedEmails = before.emails.map((row) =>
        row.id === f.email.id ? { ...row, ...f.expectedChanges } : row,
      );
      expect(after.emails).toEqual(expectedEmails);
      expect(after.predictions).toEqual(before.predictions);
      expect(after.originals).toEqual(before.originals);
      expect(after.attachments).toEqual(before.attachments);
      expect(after.candidates).toEqual(before.candidates);
      expect(after.claims).toEqual(before.claims);
      expect(f.put).not.toHaveBeenCalled();
      expect(f.model).not.toHaveBeenCalled();
      const fetchAllowed = ![
        "stale_expected",
        "foreign_owner",
        "disconnected_account",
        "pi_actor",
        "frozen_assignment",
        "ambiguous_assignment",
      ].includes(failure);
      expect(f.factory.mock.calls.length).toBe(fetchAllowed ? 1 : 0);
    },
  );
  it("rolls back failed cache retention and removes only newly created objects while preserving existing promoted media", async () => {
    const f = await fixture();
    const normalized = normalizeMessage(mailboxId, f.message());
    const existingPart = normalized.attachments[0];
    if (!existingPart) throw new Error("Synthetic promoted descriptor missing");
    const [shell] = await getDb(ctx.db)
      .insert(orderMail)
      .values({
        ledgerPartyId: f.party.id,
        rawChecksum: f.email.checksum,
        content: { snippet: null, bodyText: null, bodyHtml: null },
      })
      .returning();
    if (!shell) throw new Error("Synthetic correction shell missing");
    await getDb(ctx.db)
      .update(emailTable)
      .set({ orderMailId: shell.id })
      .where(eq(emailTable.id, f.email.id));
    const promoted = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic-promoted-original",
      filename: "synthetic.pdf",
      size: pdf.length,
      contentType: "application/pdf",
      status: "UPLOADED",
      sha256: "d".repeat(64),
    });
    await getDb(ctx.db)
      .insert(orderMailAttachment)
      .values({
        orderMailId: shell.id,
        providerAttachmentId: existingPart.sourceKey,
        filename: existingPart.filename,
        mimeType: existingPart.mimeType,
        checksum: "d".repeat(64),
        pendingObjectKey: "synthetic-existing-cache",
        imageId: promoted.id,
      });
    f.objects.set("synthetic-existing-cache", new Uint8Array(pdf));
    f.objects.set("synthetic-promoted-original", new Uint8Array(pdf));
    const oldMessage = f.message();
    f.setMessage({
      ...oldMessage,
      payload: {
        ...oldMessage.payload,
        parts: [
          ...(oldMessage.payload?.parts ?? []),
          ...["new-a", "new-b"].map((id) => ({
            partId: id,
            filename: `synthetic-${id}.pdf`,
            mimeType: "application/pdf",
            body: { attachmentId: id, size: pdf.length },
          })),
        ],
      },
    });
    const input = {
      ...f.input,
      reviewedChecksum: await originalChecksum(
        normalizeMessage(mailboxId, f.message()),
      ),
    };
    const before = await evidence();
    const storedKeys: string[] = [];
    f.put.mockImplementation(async (key, bytes) => {
      storedKeys.push(key);
      f.objects.set(key, bytes);
      if (storedKeys.length === 2)
        throw new Error("Synthetic object write failure");
    });
    await expect(
      correctEmailRelevance(ctx.db, input, ctx.actor),
    ).rejects.toThrow("Synthetic object write failure");
    expect(await evidence()).toEqual(before);
    expect(await getDb(ctx.db).select().from(image)).toEqual([promoted]);
    expect(storedKeys).toHaveLength(2);
    expect([...f.objects.keys()].sort()).toEqual([
      "synthetic-existing-cache",
      "synthetic-promoted-original",
    ]);
    expect(f.remove.mock.calls.map(([key]) => key).sort()).toEqual(
      storedKeys.sort(),
    );
  });
});
