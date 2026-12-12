import { emailClassificationPublicationEvidence } from "@cubby/schemas/email-observations";
import { parseEntityId } from "@cubby/schemas/identifiers";
/** Predictions remain immutable after member labels; accepted content survives
 * contradictory predictions, and retrieval failures never invent classifications. */
import { eq } from "drizzle-orm";
import {
  listEmailReviewsByKind,
  seedEmailClassificationFeedback,
} from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { withAiInputs } from "~/server/ai/evaluation-inputs";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  emailClassificationObservation,
  emailRetrievalFailure,
  email as emailTable,
  runOperation,
} from "~/server/db/schema";
import { orderMailEvent } from "~/server/db/schema";
import { emailLinkDecisionsRead } from "~/server/domains/email/repo/email-decision-sql";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import { listEmailDecisions } from "~/server/domains/purchase-import/repo/email-decisions";
import { productionMailTriage } from "~/server/domains/purchase-import/service/gmail/triage-model";

import { ingestGmailMessages } from "../../service/gmail/ingest";
import { importedPurchaseFixture } from "../../service/import-run.fixtures";
import { recordEmailClassificationObservation } from "./observations";
import { captureGmailOriginal } from "./original-capture";
import { GmailApiError, type GmailProvider } from "./types";
const storage = {
  put: async () => undefined,
  get: async () => new Uint8Array(),
  delete: async () => undefined,
};
const gmail: GmailProvider = {
  getProfile: async () => ({ historyId: "100" }),
  listMessages: async () => ({}),
  listHistory: async () => ({}),
  getAttachment: async () => ({}),
  getMessage: async (id) => ({
    id,
    payload: {
      mimeType: "text/plain",
      headers: [{ name: "Subject", value: "Synthetic evidence" }],
      body: { data: Buffer.from("Synthetic body").toString("base64url") },
    },
  }),
};
describe("immutable Email observations", () => {
  const ctx = withTestDb();
  const publicationOf = async (id: string) =>
    (
      await getDb(ctx.db)
        .select({ publication: emailClassificationObservation.publication })
        .from(emailClassificationObservation)
        .where(eq(emailClassificationObservation.id, id))
    )[0]?.publication;
  // Event-only authority can predate a retained Email. Audit expansion must
  // recover the Email through the original, alongside the current Purchase.
  it("finds an automatic event-only link from either later-retained endpoint", async () => {
    const fixture = await importedPurchaseFixture(ctx.db, ctx.actor);
    await ingestGmailMessages(ctx.db, gmail, {
      ledgerPartyId: fixture.party.id,
      mailboxId: "synthetic-link-mailbox",
      messageIds: ["synthetic-link-message"],
      storage,
      searchActor: ctx.actor,
    });
    const [mail] = await getDb(ctx.db).select().from(emailTable);
    if (!mail?.orderMailId) throw new Error("Synthetic retained Email missing");
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.orderMailId,
        event: "placed",
        orderId: "SYNTHETIC-LINK",
        amount: 5,
        currency: "USD",
        sourceKey: `synthetic:${mail.orderMailId}`,
      })
      .returning();
    if (!event) throw new Error("Synthetic retained event missing");
    const prediction = await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: event.id,
        purchaseId: fixture.order.id,
        decision: "linked",
        evidenceChecksum: mail.checksum!,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "heuristic",
      },
      "automatic",
    );
    await getDb(ctx.db)
      .update(emailTable)
      .set({ deletedAt: new Date() })
      .where(eq(emailTable.id, mail.id));
    const [detached] = await getDb(ctx.db)
      .select()
      .from(emailLinkDecisionsRead)
      .where(eq(emailLinkDecisionsRead.id, prediction.id));
    expect(detached?.emailId).toBeNull();
    await getDb(ctx.db)
      .update(emailTable)
      .set({ deletedAt: null })
      .where(eq(emailTable.id, mail.id));
    const outcomeId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: parseEntityId("run", fixture.parent.id),
        operationId: `synthetic-mail-outcome:${mail.id}`,
        kind: "target_outcome",
        state: "completed",
        inputFingerprint: "synthetic",
        completedAt: new Date(),
        result: {
          mailOutcome: {
            id: outcomeId,
            judgment: {
              kind: "imported",
              lines: [{ name: "Synthetic packet", cost: 5 }],
              total: 5,
            },
            producer: null,
            checksum: mail.checksum,
            fingerprint: mail.checksum,
            createdAt: new Date().toISOString(),
          },
          target: {
            entityKind: "email",
            entityId: mail.id,
            workKey: mail.id,
            state: "completed",
            outcome: "verified",
            warning: null,
            diff: null,
            completedAt: new Date().toISOString(),
            targetFingerprint: mail.checksum,
          },
        },
      });
    // A prediction from before routing recorded whether it was used.
    const [legacy] = await getDb(ctx.db)
      .insert(emailClassificationObservation)
      .values({
        emailId: mail.id,
        checksum: mail.checksum,
        classification: "unrelated",
        stage: "decision",
        application: "unverified",
      })
      .returning();
    if (!legacy) throw new Error("Synthetic legacy prediction missing");
    const legacyHistory = await listEmailDecisions(ctx.db, {
      kind: "email_relevance",
      recordIds: [mail.shortcode],
    });
    expect(
      legacyHistory.items.find((row) => row.id === legacy.id),
    ).toMatchObject({
      applicationVerified: false,
      judgment: { classification: "unrelated", stage: "decision" },
    });
    for (const codes of [
      [mail.shortcode],
      [fixture.order.shortcode],
      [mail.shortcode, fixture.order.shortcode],
    ]) {
      const audit = await listEmailDecisions(ctx.db, {
        kind: "email_link",
        recordIds: codes,
      });
      expect(
        audit.items.find((row) => row.id === prediction.id)?.records,
      ).toEqual(
        expect.arrayContaining([
          { entity: "email", id: mail.shortcode },
          { entity: "purchase", id: fixture.order.shortcode },
        ]),
      );
      const outcomes = await listEmailDecisions(ctx.db, {
        kind: "mail_import_outcome",
        recordIds: codes,
      });
      expect(outcomes.items.filter((row) => row.id === outcomeId)).toHaveLength(
        1,
      );
      expect(
        outcomes.items.find((row) => row.id === outcomeId)?.records,
      ).toEqual(
        expect.arrayContaining([
          { entity: "email", id: mail.shortcode },
          { entity: "purchase", id: fixture.order.shortcode },
        ]),
      );
    }
  });
  it("captures external bytes obtained by existing retention staging", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic staged member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    let fetched = 0;
    const payload = Buffer.from("Synthetic staged bytes");
    await ingestGmailMessages(
      ctx.db,
      {
        ...gmail,
        getMessage: async (id) => ({
          id,
          payload: {
            mimeType: "multipart/mixed",
            parts: [
              {
                mimeType: "text/plain",
                body: {
                  data: Buffer.from("Synthetic receipt").toString("base64url"),
                },
              },
              {
                mimeType: "application/pdf",
                filename: "synthetic.pdf",
                body: {
                  attachmentId: "synthetic-attachment",
                  size: payload.length,
                },
              },
            ],
          },
        }),
        getAttachment: async () => {
          fetched += 1;
          return { data: payload.toString("base64url"), size: payload.length };
        },
      },
      {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-staged-mailbox",
        messageIds: ["synthetic-staged-message"],
        storage,
        triage: async (content) => {
          await withAiInputs(
            true,
            () =>
              productionMailTriage(
                ctx.db,
                "11111111-2222-4333-8444-555555555555",
              )(content),
            { providerFree: true },
          );
          return "related";
        },
      },
    );
    const [observation] = await getDb(ctx.db)
      .select()
      .from(emailClassificationObservation);
    if (!observation) throw new Error("Synthetic staged observation missing");
    expect(await publicationOf(observation.id)).toMatchObject({
      originalCapture: { status: "complete" },
      logicalInputCapture: {
        version: "gmail-logical-inputs-v1",
        inputs: [expect.objectContaining({ operation: "mailbox-triage" })],
      },
    });
    expect(fetched).toBe(1);
  });
  it("keeps new original proof immutable and rejects a different publication binding", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic capture member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mail = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId: "synthetic-capture-mailbox",
      messageId: "synthetic-capture-message",
      checksum: "synthetic-legacy-checksum",
      status: "pending",
    });
    const input = {
      emailId: mail.id,
      checksum: "synthetic-legacy-checksum",
      classification: "uncertain" as const,
      stage: "decision" as const,
      reason: "Synthetic observation",
      classificationVersion: "synthetic-v1",
    };
    const legacy = await recordEmailClassificationObservation(ctx.db, input);
    const legacyPublication = await publicationOf(legacy.id);
    const originalCapture = await captureGmailOriginal({
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
      message: await gmail.getMessage(mail.messageId),
    });
    const captured = await recordEmailClassificationObservation(
      ctx.db,
      input,
      undefined,
      { originalCapture },
    );
    expect(captured.id).not.toBe(legacy.id);
    expect(await publicationOf(legacy.id)).toEqual(legacyPublication);
    expect(await publicationOf(captured.id)).toMatchObject({ originalCapture });
    expect(
      (
        await recordEmailClassificationObservation(ctx.db, input, undefined, {
          originalCapture,
        })
      ).id,
    ).toBe(captured.id);
    const logicalInputCapture = {
      version: "gmail-logical-inputs-v1",
      inputs: [
        {
          feature: "mailbox-triage",
          promptVersion: "synthetic-v1",
          operation: "mailbox-triage",
          model: "synthetic-model",
          fingerprint: "a".repeat(64),
        },
      ],
    } satisfies NonNullable<
      import("@cubby/schemas/email-observations").EmailClassificationPublicationEvidence["logicalInputCapture"]
    >;
    // Presence changes are new observations; neither source nor request proof is inherited.
    for (const publication of [
      { originalCapture, logicalInputCapture },
      { logicalInputCapture },
      {},
      { originalCapture },
    ]) {
      const before = await publicationOf(captured.id);
      const next = await recordEmailClassificationObservation(
        ctx.db,
        input,
        undefined,
        publication,
      );
      expect(next.id).not.toBe(captured.id);
      expect(
        (
          await recordEmailClassificationObservation(
            ctx.db,
            input,
            undefined,
            publication,
          )
        ).id,
      ).toBe(next.id);
      const retained = await publicationOf(next.id);
      const proof = emailClassificationPublicationEvidence.parse(retained);
      expect(retained).toMatchObject(publication);
      expect("originalCapture" in proof).toBe("originalCapture" in publication);
      expect("logicalInputCapture" in proof).toBe(
        "logicalInputCapture" in publication,
      );
      expect(await publicationOf(captured.id)).toEqual(before);
    }
    await expect(
      recordEmailClassificationObservation(ctx.db, input, undefined, {
        originalCapture: {
          ...originalCapture,
          binding: {
            ...originalCapture.binding,
            mailboxId: "synthetic-other-mailbox",
          },
        },
      }),
    ).rejects.toThrow("does not match");
    expect(
      await getDb(ctx.db)
        .select()
        .from(emailClassificationObservation)
        .where(eq(emailClassificationObservation.emailId, mail.id)),
    ).toHaveLength(6);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(emailTable)
          .where(eq(emailTable.id, mail.id))
      )[0]?.classification,
    ).toBeNull();
  });
  it("persists prediction before a label and keeps raw retrieval failures separate", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageIds: ["synthetic-message"],
      storage,
      triage: async () => "uncertain" as const,
      relevance: async () => ({ classification: "uncertain" as const }),
    };
    await ingestGmailMessages(ctx.db, gmail, input);
    const [email] = await getDb(ctx.db).select().from(emailTable);
    const predictions = await getDb(ctx.db)
      .select()
      .from(emailClassificationObservation);
    expect(predictions).toHaveLength(1);
    const prediction = predictions[0];
    if (!email || !prediction) throw new Error("Synthetic prediction missing");
    expect(await publicationOf(prediction.id)).toMatchObject({
      originalCapture: {
        status: "complete",
        version: "gmail-original-v1",
        binding: {
          ledgerPartyId: party.id,
          mailboxId: input.mailboxId,
          messageId: input.messageIds[0],
        },
      },
    });
    // A saved prediction alone cannot establish that routing used it. Ingest
    // must record application in the same publication transaction.
    expect(prediction.application).toBe("applied");
    expect(
      (
        await listEmailDecisions(ctx.db, {
          kind: "email_relevance",
          recordIds: [email.shortcode],
        })
      ).items,
    ).toEqual([
      expect.objectContaining({
        applicationVerified: true,
        judgment: { classification: "uncertain", stage: "model" },
      }),
    ]);
    expect(prediction).toMatchObject({
      emailId: email.id,
      classification: "uncertain",
      stage: "model",
      checksum: email.checksum,
      runId: null,
      model: null,
      usageId: null,
      conflict: null,
    });
    await seedEmailClassificationFeedback(ctx.db, {
      predictionId: prediction.id,
      classification: "related",
      reason: "Synthetic member correction",
      actorUserId: ctx.actor.userId,
    });
    await ingestGmailMessages(ctx.db, gmail, input);
    expect(
      await getDb(ctx.db).select().from(emailClassificationObservation),
    ).toEqual(predictions);
    expect(
      await listEmailReviewsByKind(ctx.db, "email_classification_review"),
    ).toHaveLength(1);
    const raw = "404 Not Found: Synthetic upstream response";
    await ingestGmailMessages(
      ctx.db,
      {
        ...gmail,
        getMessage: async () => {
          throw new GmailApiError({ message: raw, status: 404 });
        },
      },
      input,
    );
    expect(
      await getDb(ctx.db).select().from(emailClassificationObservation),
    ).toEqual(predictions);
    expect(
      await getDb(ctx.db).select().from(emailRetrievalFailure),
    ).toMatchObject([
      { emailId: email.id, httpStatus: 404, error: raw, runId: null },
    ]);
  });
});
