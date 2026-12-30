/** Plausible boundary failures: unrelated content/attachments persist; interrupted
 * attachment upload becomes completed; legacy checksums skip new routing; mailbox
 * identities collide; provider/auth failures become negative classifications;
 * persisted classification-only retries escalate uncertainty to Luna or lose headers. */
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { productionOrderMailContentStorage } from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  readRetainedMail,
  resolveOrderMailContent,
} from "~/domains/mail/server/repo/retained-mail";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  imageProcessingOrphan,
  orderMail,
  orderMailAttachment,
  orderMailEvent,
  importSourceClaim,
  importSourceOrder,
  emailClassificationObservation,
  run,
} from "~/server/db/schema";
import { activeEmailPurchaseDecision as orderMailCandidateDecision } from "~/server/testing/email-link.fixtures";

import { settleMail } from "../../operations/mail-tool";
import { syntheticMailImportRun } from "../../service/gmail/execution.fixtures";
import { ingestGmailMessages } from "../../service/gmail/ingest";
import { syntheticRetainedMail } from "../../service/gmail/retained-mail.fixtures";
import { importedPurchaseFixture } from "../../service/import-run.fixtures";
import { admitMailImport } from "../mail-import-run";
import { readMailRunRoster } from "../mail-run-membership";
import type { OrderMailAttachmentStorage } from "./attachment-storage";
import { loadCandidateSource } from "./candidate-source";
import { createBetterAuthGmailAccountStore } from "./persistence";
import { clearUnrelatedOriginal } from "./persistence";
import { GmailAuthorizationError } from "./tokens";
import { GmailApiError, type GmailProvider } from "./types";

const provider = (overrides: Partial<GmailProvider> = {}): GmailProvider => ({
  getProfile: async () => ({ historyId: "100" }),
  listMessages: async () => ({}),
  listHistory: async () => ({}),
  getAttachment: async () => ({ data: "cGRm" }),
  getMessage: async (id) => ({
    id,
    internalDate: "1788220800000",
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "shared@platform.example" },
        { name: "Subject", value: "Synthetic notice" },
      ],
      body: {
        data: Buffer.from("A synthetic original message").toString("base64url"),
      },
      parts: [
        {
          partId: "pdf",
          filename: "receipt.pdf",
          mimeType: "application/pdf",
          body: { attachmentId: "attachment", size: 3 },
        },
      ],
    },
  }),
  ...overrides,
});

describe("Gmail acquisition retention and replay", () => {
  const ctx = withTestDb();
  const member = () =>
    insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mail member",
      kind: "member",
      userId: ctx.actor.userId,
    });
  const storage = {
    put: vi.fn(async () => undefined),
    get: async () => new Uint8Array(),
    delete: async () => undefined,
  };
  const ordinaryImportRun = () =>
    syntheticMailImportRun(ctx.db, ctx.actor, {
      mailboxId: "google-one",
    });
  const captureDiscoveryWakes = () => {
    const wakes: unknown[] = [];
    const recordWakes = <T>(work: () => Promise<T>) =>
      withCfEnv(
        fromPartial<Env>({
          BACKGROUND_QUEUE: {
            sendBatch: async (
              batch: Iterable<{ body: { jobKey?: string; cursor?: unknown } }>,
            ) => {
              for (const { body } of batch)
                if (body.jobKey === "purchase-discovery")
                  wakes.push(body.cursor);
            },
          },
        }),
        work,
      );
    return { wakes, recordWakes };
  };
  it("reports progress for new sent mail and missing history originals", async () => {
    const party = await member();
    const onMessage = vi.fn(async (_handled: number) => undefined);
    const runId = await ordinaryImportRun();
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      runId,
      onMessage,
      triage: async () => "uncertain" as const,
    };
    const sent = await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async (id) => ({ id, labelIds: ["SENT"] }),
      }),
      { ...input, messageIds: ["sent"] },
    );
    expect(sent.excluded).toEqual(["sent"]);
    expect(onMessage.mock.calls).toEqual([[1]]);

    onMessage.mockClear();
    await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async () => {
          throw new GmailApiError({
            status: 404,
            message: "Synthetic missing original",
          });
        },
      }),
      {
        ...input,
        historyAcquisition: true,
        messageIds: ["missing", "another-missing"],
      },
    );
    expect(onMessage.mock.calls).toEqual([[1], [2]]);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
  });

  it("runs relevance fallback and discards unrelated content on classification-only retries", async () => {
    const party = await member();
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      input: {
        mailboxId: "google-one",
        scopedQueries: [],
        executionPolicy: "classification_only",
      },
    });
    const relevance = vi.fn(async () => ({
      classification: "unrelated" as const,
    }));
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["classification-only-retry"],
      runId,
      triage: async () => "uncertain" as const,
      relevance,
      storage,
    };
    await ingestGmailMessages(ctx.db, provider(), input);
    await ingestGmailMessages(ctx.db, provider(), input);
    expect(relevance).toHaveBeenCalledOnce();
    const [email] = await getDb(ctx.db).select().from(emailTable);
    expect(email).toMatchObject({
      classification: "unrelated",
      classificationStage: "model",
      executionPolicy: "classification_only",
      sender: "shared@platform.example",
      subject: "Synthetic notice",
      receivedAt: new Date("2026-09-01T00:00:00.000Z"),
    });
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(0);
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toHaveLength(
      0,
    );
  });
  it("keeps unrelated headers and original identity while discarding body and attachment bytes", async () => {
    const party = await member();
    const gmail = provider({
      getMessage: async (id) => ({
        id,
        threadId: "synthetic-thread",
        historyId: "120",
        internalDate: "1788220800000",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "newsletter@example.test" },
            { name: "Subject", value: "Synthetic weekly news" },
          ],
          body: {
            data: Buffer.from(
              "Unrelated synthetic newsletter content",
            ).toString("base64url"),
          },
        },
      }),
    });
    await ingestGmailMessages(ctx.db, gmail, {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["headers-only"],
      triage: async () => "unrelated",
      storage,
    });
    const [email] = await getDb(ctx.db).select().from(emailTable);
    expect(email).toMatchObject({
      messageId: "headers-only",
      sender: "newsletter@example.test",
      subject: "Synthetic weekly news",
      threadId: "synthetic-thread",
      historyId: "120",
      receivedAt: new Date("2026-09-01T00:00:00.000Z"),
      classification: "unrelated",
      orderMailId: null,
      executionPolicy: "classification_only",
    });
    expect(email?.checksum).toMatch(/^[a-f0-9]{64}$/u);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    expect(JSON.stringify(email)).not.toContain(
      "Unrelated synthetic newsletter content",
    );
  });
  it("clears an unaccepted original's content while preserving its checksum and historical event identity", async () => {
    const party = await member();
    await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["clear-content-shell"],
      triage: async () => "related",
      storage,
    });
    const [original] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [party.id],
    });
    if (!original) throw new Error("Synthetic content missing");
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: original.id,
        event: "placed",
        sourceKey: "synthetic-clear-event",
        payload: {},
      })
      .returning();
    const deleted: string[] = [];
    await clearUnrelatedOriginal(
      ctx.db,
      {
        ledgerPartyId: party.id,
        mailboxId: original.mailboxId,
        messageId: original.messageId,
      },
      {
        ...storage,
        delete: async (key) => {
          deleted.push(key);
        },
      },
    );
    const [cleared] = await getDb(ctx.db).select().from(orderMail);
    expect(cleared).toMatchObject({
      id: original.id,
      rawChecksum: original.rawChecksum,
      contentObjectKey: null,
      hasRetainedText: false,
      hasRetainedBody: false,
    });
    const [clearedRead] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [party.id],
      orderMailIds: [original.id],
    });
    expect(clearedRead?.content).toMatchObject({
      snippet: null,
      bodyText: null,
      bodyHtml: null,
    });
    expect(await getDb(ctx.db).select().from(orderMailEvent)).toEqual([event]);
    expect(
      (await getDb(ctx.db).select().from(emailTable))[0]?.orderMailId,
    ).toBe(original.id);
    expect(
      (await getDb(ctx.db).select().from(orderMailAttachment))[0]
        ?.pendingObjectKey,
    ).toBeNull();
    expect(deleted).toHaveLength(1);
  });
  it("retains uncertain attachment-only bytes with unknown headers and date instead of inventing metadata", async () => {
    const party = await member();
    await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async (id) => ({
          id,
          payload: {
            parts: [
              {
                partId: "pdf",
                filename: "receipt.pdf",
                mimeType: "application/pdf",
                body: { attachmentId: "attachment", size: 3 },
              },
            ],
          },
        }),
      }),
      {
        ledgerPartyId: party.id,
        mailboxId: "google-one",
        messageIds: ["unknown-headers"],
        storage,
        triage: async () => "unrelated",
        relevance: async () => ({ classification: "uncertain" }),
      },
    );
    expect((await getDb(ctx.db).select().from(emailTable))[0]).toMatchObject({
      classification: "uncertain",
      sender: null,
      subject: null,
      receivedAt: null,
    });
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toHaveLength(
      1,
    );
  });
  it("preserves known checksums, classification and content ownership when Gmail reports an original unavailable", async () => {
    const party = await member();
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["unavailable-known-original"],
      triage: async () => "related" as const,
      storage,
    };
    await ingestGmailMessages(ctx.db, provider(), input);
    const [before] = await getDb(ctx.db).select().from(emailTable);
    const originals = await getDb(ctx.db).select().from(orderMail);
    await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async () => {
          throw new GmailApiError({
            status: 404,
            message: "Synthetic unavailable original",
          });
        },
      }),
      input,
    );
    expect((await getDb(ctx.db).select().from(emailTable))[0]).toMatchObject({
      checksum: before?.checksum,
      classification: "related",
      status: "deleted",
      orderMailId: originals[0]?.id,
      sender: "shared@platform.example",
      subject: "Synthetic notice",
    });
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual(originals);
  });
  it("keeps an ended import's accepted original resolvable after a changed Gmail refetch", async () => {
    const f = await importedPurchaseFixture(ctx.db, ctx.actor);
    if (!f.association) throw new Error("Synthetic accepted order missing");
    const input = {
      ledgerPartyId: f.party.id,
      mailboxId: "google-one",
      messageIds: ["refresh-before-research"],
      runId: await ordinaryImportRun(),
      storage,
      triage: async () => "related" as const,
      relevance: async () => ({ classification: "related" as const }),
    };
    await ingestGmailMessages(ctx.db, provider(), input);
    const [original] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [f.party.id],
    });
    if (!original) throw new Error("Synthetic original missing");
    const [admitted] = await admitMailImport(ctx.db, {
      ...input,
      userId: ctx.actor.userId,
      messageIds: [original.id],
    });
    if (!admitted) throw new Error("Synthetic mail was not admitted");
    const [root] = await getDb(ctx.db)
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: f.party.id,
        kind: "mail_message",
        externalKey: `gmail:${original.mailboxId}:${original.messageId}`,
        checksum: original.rawChecksum,
        firstRunId: f.parent.id,
        lastRunId: f.parent.id,
      })
      .returning();
    if (!root) throw new Error("Synthetic canonical source missing");
    await getDb(ctx.db)
      .update(importSourceClaim)
      .set({ canonicalClaimId: root.id, checksum: original.rawChecksum })
      .where(eq(importSourceClaim.id, f.association.sourceClaimId));
    await getDb(ctx.db)
      .update(importSourceOrder)
      .set({ checksum: original.rawChecksum })
      .where(eq(importSourceOrder.id, f.association.id));
    await f.retainSource(original.id);
    await settleMail(ctx.db, {
      mail: original,
      importRunId: admitted.row.id,
      status: "completed",
      detail: "Synthetic original imported",
      judgment: { kind: "imported", lines: [], total: null },
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, admitted.row.id));
    const [alias] = await getDb(ctx.db)
      .select()
      .from(importSourceClaim)
      .where(eq(importSourceClaim.id, f.association.sourceClaimId));
    const [accepted] = await getDb(ctx.db)
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.id, f.association.id));
    const gmail = provider();
    const message = await gmail.getMessage(original.messageId);
    await expect(
      ingestGmailMessages(
        ctx.db,
        provider({
          getMessage: async () => ({
            ...message,
            payload: {
              ...message.payload,
              body: {
                data: Buffer.from(
                  "Refreshed synthetic related original bytes",
                ).toString("base64url"),
              },
            },
          }),
        }),
        input,
      ),
    ).rejects.toThrow("Email candidate original source changed");
    const [retained] = await getDb(ctx.db)
      .select()
      .from(orderMail)
      .where(eq(orderMail.id, original.id));
    expect(retained?.rawChecksum).toBe(original.rawChecksum);
    expect(retained ? await resolveOrderMailContent(retained) : null).toEqual(
      original.content,
    );
    const [observed] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(
        and(
          eq(emailTable.ledgerPartyId, f.party.id),
          eq(emailTable.mailboxId, original.mailboxId),
          eq(emailTable.messageId, original.messageId),
        ),
      );
    expect(observed?.checksum).toBe(original.rawChecksum);
    expect(observed).toMatchObject({
      orderMailId: original.id,
      runId: admitted.row.id,
      status: "completed",
    });
    expect(await readMailRunRoster(getDb(ctx.db), admitted.row.id)).toEqual([
      expect.objectContaining({
        orderMailId: original.id,
        checksum: original.rawChecksum,
        owned: true,
        unchanged: true,
      }),
    ]);
    expect(
      (await ingestGmailMessages(ctx.db, provider(), input)).orderMailIds,
    ).toEqual([]);
    const [currentRoot] = await getDb(ctx.db)
      .select()
      .from(importSourceClaim)
      .where(eq(importSourceClaim.id, root.id));
    expect(currentRoot).toEqual(root);
    expect(
      await getDb(ctx.db)
        .select()
        .from(importSourceClaim)
        .where(eq(importSourceClaim.id, f.association.sourceClaimId)),
    ).toEqual([alias]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(importSourceOrder)
        .where(eq(importSourceOrder.id, f.association.id)),
    ).toEqual([accepted]);
  });
  it.each(["related", "deleted", "excluded"] as const)(
    "preserves unresolved ownership independently of %s rediscovery",
    async (discovery) => {
      const party = await member();
      const input = {
        ledgerPartyId: party.id,
        mailboxId: "google-one",
        messageIds: ["unresolved-owner"],
        storage,
        triage: async () => "related" as const,
      };
      await ingestGmailMessages(ctx.db, provider(), input);
      await updateEmailStateWhere(
        ctx.db,
        {
          classificationVersion: "legacy-source-identity-unresolved/v1",
          status: "unsettled",
        },
        eq(emailTable.messageId, input.messageIds[0]!),
      );
      const [disposition] = await getDb(ctx.db).select().from(emailTable);
      const originals = await getDb(ctx.db).select().from(orderMail);
      const attachments = await getDb(ctx.db)
        .select()
        .from(orderMailAttachment);
      const gmail =
        discovery === "deleted"
          ? provider({
              getMessage: async () => {
                throw new GmailApiError({
                  status: 404,
                  message: "Synthetic deleted source",
                });
              },
            })
          : discovery === "excluded"
            ? provider({
                getMessage: async (id) => ({ id, labelIds: ["TRASH"] }),
              })
            : provider();
      const outcome = await ingestGmailMessages(ctx.db, gmail, input);
      expect(outcome.orderMailIds).toEqual([]);
      expect(await getDb(ctx.db).select().from(emailTable)).toEqual([
        disposition,
      ]);
      expect(await getDb(ctx.db).select().from(orderMail)).toEqual(originals);
      expect(await getDb(ctx.db).select().from(orderMailAttachment)).toEqual(
        attachments,
      );
    },
  );
  it("reads and refreshes only the frozen Google account identity when accounts coexist", async () => {
    await getDb(ctx.db)
      .insert(account)
      .values(
        ["one", "two"].map((label) => ({
          id: crypto.randomUUID(),
          userId: ctx.actor.userId,
          providerId: "google",
          accountId: `synthetic-google-${label}`,
          accessToken: `synthetic-token-${label}`,
          refreshToken: `synthetic-refresh-${label}`,
          updatedAt: new Date(),
        })),
      );
    const store = createBetterAuthGmailAccountStore(
      ctx.db,
      "synthetic-google-two",
    );
    const found = await store.findGoogleAccount(ctx.actor.userId);
    expect(found?.accessToken).toBe("synthetic-token-two");
    // A refresh fenced on a replaced refresh token (a reconnect) writes nothing.
    expect(
      await store.updateGoogleAccount(
        found!.id,
        {
          accessToken: "synthetic-stale-two",
          accessTokenExpiresAt: new Date("2027-01-01"),
        },
        "synthetic-refresh-replaced",
      ),
    ).toBe(false);
    expect(
      await store.updateGoogleAccount(
        found!.id,
        {
          accessToken: "synthetic-refreshed-two",
          accessTokenExpiresAt: new Date("2027-01-01"),
        },
        "synthetic-refresh-two",
      ),
    ).toBe(true);
    const accounts = await getDb(ctx.db).select().from(account);
    expect(
      accounts.find((row) => row.accountId === "synthetic-google-one")
        ?.accessToken,
    ).toBe("synthetic-token-one");
    expect(
      accounts.find((row) => row.accountId === "synthetic-google-two")
        ?.accessToken,
    ).toBe("synthetic-refreshed-two");
    expect(
      await createBetterAuthGmailAccountStore(
        ctx.db,
        "synthetic-disconnected",
      ).findGoogleAccount(ctx.actor.userId),
    ).toBeNull();
  });
  it("persists only a negative ledger after transient interpretation, with no durable original or attachments", async () => {
    const party = await member();
    const gmail = provider();
    const getAttachment = vi.spyOn(gmail, "getAttachment");
    const result = await ingestGmailMessages(ctx.db, gmail, {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["irrelevant"],
      runId: await ordinaryImportRun(),
      storage,
      triage: async () => "uncertain",
      relevance: async () => ({ classification: "unrelated" }),
    });
    expect(result.unrelated).toEqual(["irrelevant"]);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toEqual([]);
    expect(getAttachment).toHaveBeenCalledTimes(1);
    const [ledger] = await getDb(ctx.db).select().from(emailTable);
    expect(ledger).toMatchObject({
      messageId: "irrelevant",
      classification: "unrelated",
      status: "completed",
      orderMailId: null,
    });
    expect(ledger?.subject).toBe("Synthetic notice");
    expect(JSON.stringify(ledger)).not.toContain(
      "A synthetic original message",
    );
  });
  it("refuses a changed Gmail original under a live import and cleans up its staged uploads", async () => {
    const party = await member();
    const runId = await ordinaryImportRun();
    const attachmentStorage = {
      ...storage,
      put: vi.fn<OrderMailAttachmentStorage["put"]>(async () => undefined),
      delete: vi.fn<OrderMailAttachmentStorage["delete"]>(
        async () => undefined,
      ),
    };
    const contentStorage = {
      ...productionOrderMailContentStorage,
      put: vi.fn(productionOrderMailContentStorage.put),
      delete: vi.fn(productionOrderMailContentStorage.delete),
    };
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["changed-after-import"],
      runId,
      storage: attachmentStorage,
      contentStorage,
      triage: async () => "related" as const,
      relevance: async () => ({ classification: "related" as const }),
    };
    const { wakes, recordWakes } = captureDiscoveryWakes();
    const ingest = (gmail: GmailProvider) =>
      recordWakes(() => ingestGmailMessages(ctx.db, gmail, input));
    const acquired = await ingest(provider());
    const [admitted] = await admitMailImport(ctx.db, {
      ...input,
      userId: ctx.actor.userId,
      messageIds: acquired.orderMailIds,
    });
    if (!admitted) throw new Error("Synthetic mail was not admitted");
    const [before] = await getDb(ctx.db).select().from(emailTable);
    if (!before) throw new Error("Synthetic Email missing");
    expect(before).toMatchObject({
      status: "researching",
      runId: admitted.row.id,
    });
    const originals = await getDb(ctx.db).select().from(orderMail);
    const attachments = await getDb(ctx.db).select().from(orderMailAttachment);
    const observations = await getDb(ctx.db)
      .select()
      .from(emailClassificationObservation);
    const sourceInput = { emailId: before.id, ledgerPartyId: party.id };
    const source = await loadCandidateSource(ctx.db, sourceInput);
    wakes.length = 0;
    attachmentStorage.put.mockClear();
    contentStorage.put.mockClear();
    const message = await provider().getMessage("changed-after-import");
    await expect(
      ingest(
        provider({
          getMessage: async () => ({
            ...message,
            payload: {
              ...message.payload,
              body: {
                data: Buffer.from("A changed synthetic original").toString(
                  "base64url",
                ),
              },
            },
          }),
        }),
      ),
    ).rejects.toThrow("Email candidate original source changed");
    const [stagedAttachment] = attachmentStorage.put.mock.calls;
    const [stagedContent] = contentStorage.put.mock.calls;
    expect(stagedAttachment?.[0]).toBeDefined();
    expect(stagedContent?.[0]).toBeDefined();
    expect(attachmentStorage.delete).toHaveBeenCalledExactlyOnceWith(
      stagedAttachment?.[0],
    );
    expect(contentStorage.delete).toHaveBeenCalledExactlyOnceWith(
      stagedContent?.[0],
    );
    expect(await getDb(ctx.db).select().from(imageProcessingOrphan)).toEqual(
      [],
    );
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual([before]);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual(originals);
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toEqual(
      attachments,
    );
    expect(
      await getDb(ctx.db).select().from(emailClassificationObservation),
    ).toEqual(observations);
    expect(await readMailRunRoster(getDb(ctx.db), admitted.row.id)).toEqual([
      expect.objectContaining({
        orderMailId: before.orderMailId,
        checksum: before.checksum,
        owned: true,
        unchanged: true,
      }),
    ]);
    expect(await loadCandidateSource(ctx.db, sourceInput)).toEqual(source);
    expect((await ingest(provider())).orderMailIds).toEqual(
      acquired.orderMailIds,
    );
    expect(wakes).toEqual([]);
  });
  it("wakes ordinary mail discovery when reclassification makes retained mail related", async () => {
    const party = await member();
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["newly-related"],
      storage,
    };
    await ingestGmailMessages(ctx.db, provider(), {
      ...input,
      triage: async () => "uncertain",
      relevance: async () => ({ classification: "uncertain" }),
    });
    const { wakes, recordWakes } = captureDiscoveryWakes();
    const reclassified = await recordWakes(() =>
      ingestGmailMessages(ctx.db, provider(), {
        ...input,
        reclassify: true,
        triage: async () => "related",
        relevance: async () => ({ classification: "related" }),
      }),
    );
    expect(reclassified.saved).toEqual(input.messageIds);
    expect(wakes).toEqual([{ wake: "mail" }]);
  });
  it("returns an unchanged researching source for dispatch replay while completed sources stay completed", async () => {
    const party = await member();
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["replay"],
      storage,
      triage: async () => "related" as const,
      relevance: async () => ({ classification: "related" as const }),
    };
    const original = await ingestGmailMessages(ctx.db, provider(), input);
    const [retained] = await getDb(ctx.db).select().from(orderMail);
    const [ledger] = await getDb(ctx.db).select().from(emailTable);
    expect(ledger?.checksum).toBe(retained?.rawChecksum);
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "researching" })
      .where(eq(emailTable.messageId, "replay"));
    const replay = await ingestGmailMessages(ctx.db, provider(), input);
    expect(replay.orderMailIds).toEqual(original.orderMailIds);
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.messageId, "replay"));
    expect(
      (await ingestGmailMessages(ctx.db, provider(), input)).orderMailIds,
    ).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
    const [hydrated] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [party.id],
    });
    expect(hydrated?.content).toMatchObject({
      headers: { from: "shared@platform.example", subject: "Synthetic notice" },
    });
  });
  it("retries interrupted related attachment storage without duplicating retained originals", async () => {
    const party = await member();
    let fail = true;
    const interrupted = {
      ...storage,
      put: async () => {
        if (fail) throw new Error("synthetic upload unavailable");
      },
    };
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["receipt"],
      storage: interrupted,
      triage: async () => "related" as const,
    };
    await expect(
      ingestGmailMessages(ctx.db, provider(), input),
    ).rejects.toThrow("synthetic upload unavailable");
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toEqual([]);
    fail = false;
    const saved = await ingestGmailMessages(ctx.db, provider(), input);
    expect(saved.orderMailIds).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toHaveLength(
      1,
    );
    expect((await getDb(ctx.db).select().from(emailTable))[0]?.status).toBe(
      "pending",
    );
  });
  it("excludes fetched Spam/Trash and preserves authorization failures for reconnect", async () => {
    const party = await member();
    const gmail = provider({
      getMessage: async (id) => ({ id, labelIds: ["TRASH"] }),
    });
    const triage = vi.fn(async () => "related" as const);
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["trashed"],
      storage,
      triage,
    };
    expect((await ingestGmailMessages(ctx.db, gmail, input)).excluded).toEqual([
      "trashed",
    ]);
    expect(triage).not.toHaveBeenCalled();
    await expect(
      ingestGmailMessages(
        ctx.db,
        provider({
          getMessage: async () => {
            throw new GmailAuthorizationError("synthetic revoked");
          },
        }),
        { ...input, messageIds: ["not-read"] },
      ),
    ).rejects.toThrow("synthetic revoked");
    expect(
      await getDb(ctx.db)
        .select()
        .from(emailTable)
        .where(eq(emailTable.messageId, "not-read")),
    ).toEqual([]);
  });
  it("reprocesses a legacy classified checksum and clears unrelated bytes while preserving the original shell", async () => {
    const party = await member();
    await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageId: "legacy-negative",
      rawChecksum: "old",
      sender: "irrelevant@example.test",
      subject: "Legacy newsletter",
      receivedAt: new Date(),
      content: {
        bodyText: "Legacy negative content",
        bodyHtml: null,
        snippet: null,
      },
    });
    const triage = vi.fn(async () => "unrelated" as const);
    await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async (id) => ({
          ...(await provider().getMessage(id)),
          payload: {
            mimeType: "text/plain",
            body: {
              data: Buffer.from("Synthetic newsletter").toString("base64url"),
            },
          },
        }),
      }),
      {
        ledgerPartyId: party.id,
        mailboxId: "google-one",
        messageIds: ["legacy-negative"],
        triage,
        relevance: async () => ({ classification: "unrelated" }),
        storage,
      },
    );
    expect(triage).toHaveBeenCalledTimes(1);
    expect(
      await readRetainedMail(ctx.db, { ledgerPartyIds: [party.id] }),
    ).toMatchObject([
      {
        messageId: "legacy-negative",
        rawChecksum: "old",
        content: { bodyText: null, bodyHtml: null, snippet: null },
      },
    ]);
  });
  it("preserves an accepted attachment-owned legacy original before negative acquisition can delete its object", async () => {
    const fixture = await importedPurchaseFixture(ctx.db, ctx.actor);
    if (!fixture.association)
      throw new Error("Synthetic accepted association missing");
    const party = fixture.party;
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageId: "attachment-owned-original",
      rawChecksum: "old-original",
      sender: "receipts@example.test",
      subject: "Synthetic retained receipt",
      receivedAt: new Date(),
      content: {
        snippet: null,
        bodyHtml: null,
        bodyText: "Synthetic retained original",
      },
    });
    if (!mail) throw new Error("Synthetic attachment original missing");
    const [attachment] = await getDb(ctx.db)
      .insert(orderMailAttachment)
      .values({
        orderMailId: mail.id,
        providerAttachmentId: "attachment",
        filename: "synthetic-receipt.pdf",
        mimeType: "application/pdf",
        checksum: "accepted-attachment",
        pendingObjectKey: "synthetic-retained-original/receipt.pdf",
      })
      .returning();
    if (!attachment) throw new Error("Synthetic retained attachment missing");
    await getDb(ctx.db)
      .update(importSourceClaim)
      .set({
        kind: "mail_attachment",
        externalKey: `gmail:${mail.mailboxId}:${mail.messageId}:attachment:${attachment.providerAttachmentId}`,
        checksum: attachment.checksum,
      })
      .where(eq(importSourceClaim.id, fixture.association.sourceClaimId));
    await fixture.retainSource(mail.id);
    const deleted: string[] = [];
    const outcome = await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageIds: [mail.messageId],
      runId: await ordinaryImportRun(),
      triage: async () => "unrelated",
      relevance: async () => ({ classification: "unrelated" }),
      storage: {
        ...storage,
        delete: async (key) => {
          deleted.push(key);
        },
      },
    });
    expect(
      (await getDb(ctx.db).select().from(emailClassificationObservation))[0],
    ).toMatchObject({
      classification: "unrelated",
      conflict: { kind: "accepted_unrelated" },
    });
    expect(deleted).toEqual([]);
    expect(outcome.unrelated).toEqual([]);
    expect(outcome.orderMailIds).toEqual([mail.id]);
    expect(
      await readRetainedMail(ctx.db, {
        ledgerPartyIds: [party.id],
        orderMailIds: [mail.id],
      }),
    ).toEqual([mail]);
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toEqual([
      attachment,
    ]);
  });
  it("preserves historical dismissal and original identity while clearing unaccepted bytes", async () => {
    const party = await member();
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic merchant",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageId: "human-decision",
      rawChecksum: "old",
      sender: "shared@example.test",
      subject: "Original source",
      receivedAt: new Date(),
      content: {
        bodyText: "Historical original",
        bodyHtml: null,
        snippet: null,
      },
    });
    if (!mail) throw new Error("Synthetic original missing");
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "placed",
        orderId: "SYNTHETIC-ORDER",
        sourceKey: "synthetic:human-decision",
        payload: {},
      })
      .returning();
    if (!event) throw new Error("Synthetic event missing");
    await seedEmailLinkDecision(ctx.db, {
      eventId: event.id,
      purchaseId: purchase.id,
      decision: "dismissed",
      evidenceChecksum: "old",
      decidedByUserId: ctx.actor.userId,
    });
    const outcome = await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["human-decision"],
      runId: await ordinaryImportRun(),
      triage: async () => "unrelated",
      relevance: async () => ({ classification: "unrelated" }),
      storage,
    });
    expect(outcome.unrelated).toEqual(["human-decision"]);
    expect(outcome.orderMailIds).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMail)).toMatchObject([
      {
        id: mail.id,
        rawChecksum: "old",
        contentObjectKey: null,
        hasRetainedText: false,
        hasRetainedBody: false,
      },
    ]);
    expect(
      (await getDb(ctx.db).select().from(orderMailCandidateDecision))[0]
        ?.decision,
    ).toBe("dismissed");
  });

  it("escalates uncertain and attachment-only mail transiently before retaining related originals", async () => {
    const party = await member();
    const relevance = vi.fn(async () => ({
      classification: "related" as const,
    }));
    const result = await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async (id) => ({
          id,
          internalDate: "1788220800000",
          payload: {
            parts: [
              {
                partId: "pdf",
                filename: "receipt.pdf",
                mimeType: "application/pdf",
                body: { attachmentId: "attachment", size: 3 },
              },
            ],
          },
        }),
      }),
      {
        ledgerPartyId: party.id,
        mailboxId: "google-one",
        messageIds: ["attachment-only"],
        runId: await ordinaryImportRun(),
        triage: async () => "unrelated",
        relevance,
        storage,
      },
    );
    expect(relevance).toHaveBeenCalledTimes(1);
    expect(result.orderMailIds).toHaveLength(1);
  });
  it("retains available uncertain attachment bytes while keeping the unavailable body empty", async () => {
    const party = await member();
    const relevance = vi.fn(async () => ({
      classification: "uncertain" as const,
    }));
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "google-one",
      messageIds: ["ambiguous"],
      runId: await ordinaryImportRun(),
      triage: async () => "uncertain" as const,
      relevance,
      storage,
    };
    const result = await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async (id) => ({
          id,
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "Subject", value: "Synthetic unavailable original" },
            ],
            body: { attachmentId: "missing-body", size: 12 },
          },
        }),
      }),
      input,
    );
    expect(result.unretained).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMail)).toMatchObject([
      { hasRetainedBody: false },
    ]);
    const [hydratedAmbiguous] = await readRetainedMail(ctx.db, {
      ledgerPartyIds: [party.id],
    });
    expect(hydratedAmbiguous?.content).toMatchObject({
      bodyText: null,
      bodyHtml: null,
    });
    expect(await getDb(ctx.db).select().from(orderMailAttachment)).toHaveLength(
      1,
    );
    expect((await getDb(ctx.db).select().from(emailTable))[0]?.status).toBe(
      "pending",
    );
    expect(result.orderMailIds).toHaveLength(1);
    expect(relevance).toHaveBeenCalledTimes(1);
  });
});
