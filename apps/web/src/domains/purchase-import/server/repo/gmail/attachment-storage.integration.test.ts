import { mailboxCoverage } from "@cubby/schemas/mailbox-research";
/**
 * Gmail ingestion stores one message at a time and streams each attachment
 * straight to object storage; Postgres keeps only the key.
 *
 * Failure modes these scenarios guard:
 * - a batch holds every attachment payload at once (the Worker's 128 MB limit
 *   broke on 32 messages with 4 MiB attachments);
 * - the bytes land in the database again instead of only the storage key;
 * - the stored object differs from what Gmail returned;
 * - a replayed message (a Workflow step retry) refetches bytes or duplicates
 *   rows, including when Gmail mints a new attachment id on every fetch;
 * - an upload failure publishes partial rows or loses retryable original evidence;
 * - a message deleted between listing and fetching fails the whole batch;
 * - a history event for a message Cubby never saved wedges the cursor;
 * - coverage moves although another pass already moved it.
 *
 * Gmail, model verdicts and object storage are synthetic; retention writers are real.
 */
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { productionOrderMailContentStorage } from "~/domains/mail/server/repo/order-mail-content-storage";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  email as emailTable,
  imageProcessingOrphan,
  ledgerParty,
  emailRetrievalFailure,
  mailboxCursor,
  orderMail,
  orderMailAttachment,
  orderMailEvent,
} from "~/server/db/schema";

import { syntheticMailImportRun } from "../../service/gmail/execution.fixtures";
import { ingestGmailMessages as acquireGmailMessages } from "../../service/gmail/ingest";
import { syntheticRetainedMail } from "../../service/gmail/retained-mail.fixtures";
import type { OrderMailAttachmentStorage } from "./attachment-storage";
import { originalChecksum } from "./checksum";
import { normalizeMessage } from "./normalize";
import {
  checkpointMailboxCoverage,
  clearUnrelatedOriginal,
  disposeUnrelatedOriginalsPage,
  loadGmailCursor,
  persistGmailEvents,
  readEmail,
  saveMailboxMetadata,
  upsertOrderMail,
} from "./persistence";
import {
  GmailApiError,
  type GmailMessage,
  type GmailOrderMailEvent,
  type GmailProvider,
} from "./types";

const ingestGmailMessages: typeof acquireGmailMessages = (
  db,
  provider,
  input,
) =>
  acquireGmailMessages(db, provider, {
    ...input,
    relevance: input.relevance ?? (async () => ({ classification: "related" })),
  });

const PDF_BYTES = Buffer.from("%PDF-1.4 synthetic invoice bytes ÿ\u0000");

const memoryStorage = () => {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const storage: OrderMailAttachmentStorage = {
    put: async (key, bytes, contentType) => {
      objects.set(key, { bytes: new Uint8Array(bytes), contentType });
    },
    get: async (key) => {
      const object = objects.get(key);
      if (!object) throw new Error(`missing object ${key}`);
      return object.bytes;
    },
    delete: async (key) => {
      objects.delete(key);
    },
  };
  return { objects, storage };
};

const message = (id: string, attachments = 1): GmailMessage => ({
  id,
  threadId: `thread-${id}`,
  historyId: "400",
  internalDate: "1788220800000",
  labelIds: ["INBOX"],
  payload: {
    mimeType: "multipart/mixed",
    headers: [
      { name: "From", value: "orders@forgewear.example" },
      { name: "Subject", value: `Receipt ${id}` },
    ],
    parts: Array.from({ length: attachments }, (_, index) => ({
      partId: String(index + 1),
      filename: `invoice-${index + 1}.pdf`,
      mimeType: "application/pdf",
      // Gmail mints a fresh attachment id on every messages.get.
      body: {
        attachmentId: `att-${id}-${index}-${crypto.randomUUID()}`,
        size: PDF_BYTES.length,
      },
    })),
  },
});

const provider = (overrides: Partial<GmailProvider> = {}): GmailProvider => ({
  getProfile: async () => ({ historyId: "500" }),
  listMessages: async () => ({ messages: [] }),
  getMessage: async (id) => message(id),
  listHistory: async () => ({ historyId: "500" }),
  getAttachment: async () => ({
    data: PDF_BYTES.toString("base64url"),
    size: PDF_BYTES.length,
  }),
  ...overrides,
});

const event = (
  messageId: string,
  kind: GmailOrderMailEvent["kind"],
): GmailOrderMailEvent => ({
  sourceKey: `gmail:synthetic-google-subject:history:${messageId}:${kind}`,
  mailboxId: "synthetic-google-subject",
  historyId: "450",
  messageId,
  threadId: null,
  kind,
  labelIds: [],
});

describe("Gmail ingestion and attachment storage", () => {
  const ctx = withTestDb();

  const seedParty = () =>
    insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Attachment storage member",
      kind: "member",
      userId: ctx.actor.userId,
    });

  const attachments = () =>
    getDb(ctx.db)
      .select({
        id: orderMailAttachment.id,
        key: orderMailAttachment.pendingObjectKey,
        checksum: orderMailAttachment.checksum,
        providerAttachmentId: orderMailAttachment.providerAttachmentId,
      })
      .from(orderMailAttachment);

  it("stores the bytes in object storage and only the key in the database", async () => {
    const party = await seedParty();
    const { objects, storage } = memoryStorage();

    const outcome = await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-1"],
      storage,
    });

    expect(outcome).toMatchObject({
      saved: ["msg-1"],
      deleted: [],
    });
    const [row] = await attachments();
    expect(row?.key).toBeTruthy();
    expect(row?.checksum).toMatch(/^[0-9a-f]{64}$/);
    const object = objects.get(row?.key ?? "");
    expect(Buffer.from(object?.bytes ?? []).equals(PDF_BYTES)).toBe(true);
    expect(object?.contentType).toBe("application/pdf");
  });

  it("uploads before retained publication and keeps DB-only adoption afterward", async () => {
    const party = await seedParty();
    const { storage, objects } = memoryStorage();
    let puts = 0;
    await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-staged"],
      storage: {
        ...storage,
        put: async (key, bytes, contentType) => {
          puts += 1;
          await withTransactionDatabase(ctx.db, async (db) => {
            await getDb(db)
              .select({ id: ledgerParty.id })
              .from(ledgerParty)
              .where(eq(ledgerParty.id, party.id))
              .for("update", { noWait: true });
          });
          expect(await getDb(ctx.db).select().from(orderMail)).toHaveLength(0);
          expect(await attachments()).toHaveLength(0);
          await storage.put(key, bytes, contentType);
        },
      },
    });
    expect(puts).toBe(1);
    expect(objects.size).toBe(1);
    expect(await attachments()).toHaveLength(1);
  });

  it("keeps first observations while refreshing mutable search metadata", async () => {
    const party = await seedParty();
    const { mail } = normalizeMessage(
      "synthetic-google-subject",
      message("msg-metadata", 0),
    );
    const metadata = {
      ledgerPartyId: party.id,
      mail,
      checksum: "a".repeat(64),
      executionPolicy: "classification_only",
    } satisfies Parameters<typeof saveMailboxMetadata>[1];
    const identity = {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
    };
    await saveMailboxMetadata(ctx.db, metadata);
    const originalEmail = await readEmail(ctx.db, identity);
    expect(originalEmail).not.toBeNull();
    await saveMailboxMetadata(ctx.db, metadata);
    expect(await readEmail(ctx.db, identity)).toEqual(originalEmail);

    await saveMailboxMetadata(ctx.db, {
      ...metadata,
      checksum: "b".repeat(64),
      mail: {
        ...mail,
        headers: { ...mail.headers, subject: "Synthetic changed receipt" },
      },
    });
    const changedEmail = await readEmail(ctx.db, identity);
    expect(changedEmail).toEqual(originalEmail);
    await saveMailboxMetadata(ctx.db, {
      ...metadata,
      mail: {
        ...mail,
        headers: { ...mail.headers, subject: "Synthetic changed receipt" },
      },
      memberSearch: true,
    });
    expect(await readEmail(ctx.db, identity)).toEqual({
      ...changedEmail,
      updatedAt: expect.any(Date),
      searchOrigin: "member_search",
      searchExpiresAt: expect.any(Date),
    });

    // A later search changes only expiry; that remains source metadata and
    // must retain refresh intent even after the search origin is established.
    const expiresAt = new Date(Date.now() + 60_000 + 7 * 86_400_000);
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(expiresAt.getTime() - 7 * 86_400_000);
    try {
      await saveMailboxMetadata(ctx.db, {
        ...metadata,
        mail: {
          ...mail,
          headers: { ...mail.headers, subject: "Synthetic changed receipt" },
        },
        memberSearch: true,
      });
      expect((await readEmail(ctx.db, identity))?.searchExpiresAt).toEqual(
        expiresAt,
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves the Email untouched when the same original is saved again", async () => {
    const party = await seedParty();
    const { mail } = normalizeMessage(
      "synthetic-google-subject",
      message("msg-same-original", 0),
    );
    const checksum = "a".repeat(64);
    await saveMailboxMetadata(ctx.db, {
      ledgerPartyId: party.id,
      mail,
      checksum,
      executionPolicy: "classification_only",
    });
    const save = () => upsertOrderMail(ctx.db, party.id, mail, checksum);
    const saved = await save();
    const identity = {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
    };
    const before = await readEmail(ctx.db, identity);
    expect(before?.orderMailId).toBe(saved);
    expect(await save()).toBe(saved);
    expect(await readEmail(ctx.db, identity)).toEqual(before);
  });

  it("cleans uploaded reservations when newer metadata refuses publication", async () => {
    const party = await seedParty();
    const { storage, objects } = memoryStorage();
    const normalized = normalizeMessage(
      "synthetic-google-subject",
      message("msg-raced"),
    );
    const outcome = await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-raced"],
      storage: {
        ...storage,
        put: async (key, bytes, contentType) => {
          await storage.put(key, bytes, contentType);
          await saveMailboxMetadata(ctx.db, {
            ledgerPartyId: party.id,
            mail: normalized.mail,
            checksum: await originalChecksum(normalized),
            executionPolicy: "classification_only",
          });
        },
      },
    });
    expect(outcome.saved).toEqual([]);
    expect(objects.size).toBe(0);
    expect(await attachments()).toEqual([]);
    expect(await getDb(ctx.db).select().from(imageProcessingOrphan)).toEqual(
      [],
    );
  });

  it("retains attachment retrieval and staged body cleanup failures together", async () => {
    const party = await seedParty();
    const { storage, objects } = memoryStorage();
    const retrieval = new Error("Synthetic Gmail attachment retrieval failure");
    const cleanup = new Error("Synthetic staged body deletion failure");
    const deleteBody = vi.fn(async (_key: string) => {
      throw cleanup;
    });
    await expect(
      ingestGmailMessages(
        ctx.db,
        provider({
          getMessage: async (id) => {
            const raw = message(id);
            const receipt = {
              mimeType: "text/plain",
              body: {
                data: Buffer.from("Synthetic receipt body").toString(
                  "base64url",
                ),
              },
            };
            return {
              ...raw,
              payload: {
                ...raw.payload,
                parts: [receipt, ...(raw.payload?.parts ?? [])],
              },
            };
          },
          getAttachment: async () => {
            throw retrieval;
          },
        }),
        {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-google-subject",
          messageIds: ["msg-failed-retrieval"],
          triage: async () => "related",
          storage,
          contentStorage: { ...storage, delete: deleteBody },
        },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.cause === retrieval &&
        error.errors.length === 2 &&
        error.errors[0] === retrieval &&
        error.errors[1] === cleanup,
    );
    const [bodyKey] = [...objects.keys()];
    expect(bodyKey).toMatch(/^order-mail-content\//u);
    expect(deleteBody.mock.calls).toEqual([[bodyKey]]);
    expect(await getDb(ctx.db).select().from(imageProcessingOrphan)).toEqual([
      expect.objectContaining({ key: bodyKey }),
    ]);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
  });

  it("retains preparation and cleanup errors while attempting every reserved key", async () => {
    const party = await seedParty();
    const { storage } = memoryStorage();
    const uploadError = new Error("Synthetic partial PUT failure");
    const cleanupError = new Error("Synthetic deletion failure");
    let deleted = 0;
    await expect(
      ingestGmailMessages(
        ctx.db,
        provider({ getMessage: async (id) => message(id, 2) }),
        {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-google-subject",
          messageIds: ["msg-failed-staging"],
          storage: {
            ...storage,
            put: async () => {
              throw uploadError;
            },
            delete: async () => {
              deleted += 1;
              throw cleanupError;
            },
          },
        },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.cause === uploadError &&
        error.errors.length === 3 &&
        error.errors[0] === uploadError &&
        error.errors.slice(1).every((failure) => failure === cleanupError),
    );
    expect(deleted).toBe(2);
    expect(await attachments()).toEqual([]);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    expect(
      await getDb(ctx.db).select().from(imageProcessingOrphan),
    ).toHaveLength(2);
  });

  it("preserves metadata-only attachments without inventing uploaded bytes", async () => {
    const party = await seedParty();
    const { storage, objects } = memoryStorage();
    const outcome = await ingestGmailMessages(
      ctx.db,
      provider({ getAttachment: async () => ({}) }),
      {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-google-subject",
        messageIds: ["msg-missing"],
        storage,
      },
    );
    expect(outcome.saved).toEqual(["msg-missing"]);
    expect(await attachments()).toEqual([
      expect.objectContaining({ key: null, checksum: expect.any(String) }),
    ]);
    expect(objects.size).toBe(0);
    expect(await getDb(ctx.db).select().from(imageProcessingOrphan)).toEqual(
      [],
    );
  });

  it("keeps one row and never refetches stored bytes when a message replays", async () => {
    const party = await seedParty();
    const { objects, storage } = memoryStorage();
    let fetches = 0;
    const gmail = provider({
      getAttachment: async () => {
        fetches += 1;
        return { data: PDF_BYTES.toString("base64url") };
      },
    });
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-1"],
      storage,
    };

    await ingestGmailMessages(ctx.db, gmail, input);
    const [first] = await attachments();
    await ingestGmailMessages(ctx.db, gmail, input);

    expect(await attachments()).toEqual([first]);
    expect(objects.size).toBe(1);
    expect(fetches).toBe(1);
  });

  // Rows saved before part identity carry Gmail's (unstable) attachment id.
  it("adopts a legacy attachment row instead of storing the bytes again", async () => {
    const party = await seedParty();
    const { objects, storage } = memoryStorage();
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "msg-legacy",
      mailboxId: "synthetic-google-subject",
      sender: "orders@forgewear.example",
      subject: "Receipt",
      receivedAt: new Date("2026-08-31T00:00:00.000Z"),
      rawChecksum: await originalChecksum(
        normalizeMessage("synthetic-google-subject", message("msg-legacy")),
      ),
    });
    if (!mail) throw new Error("test setup: legacy mail");
    const [legacy] = await getDb(ctx.db)
      .insert(orderMailAttachment)
      .values({
        orderMailId: mail.id,
        providerAttachmentId: "ANGjdJ-legacy-attachment-id",
        filename: "invoice-1.pdf",
        mimeType: "application/pdf",
        checksum: "legacy",
        pendingObjectKey: "order-mail-attachment/legacy",
      })
      .returning({ id: orderMailAttachment.id });
    let fetches = 0;

    await ingestGmailMessages(
      ctx.db,
      provider({
        getAttachment: async () => {
          fetches += 1;
          return { data: PDF_BYTES.toString("base64url") };
        },
      }),
      {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-google-subject",
        messageIds: ["msg-legacy"],
        storage,
      },
    );

    expect(await attachments()).toEqual([
      {
        id: legacy?.id,
        key: "order-mail-attachment/legacy",
        checksum: "legacy",
        providerAttachmentId:
          "gmail:synthetic-google-subject:msg-legacy:attachment:1",
      },
    ]);
    // Relevance reads the original once; retention adopts the existing object.
    expect(fetches).toBe(1);
    expect(objects.size).toBe(0);
    const originals = await getDb(ctx.db).select().from(orderMail);
    await expect(
      ingestGmailMessages(
        ctx.db,
        provider({
          getMessage: async (id) => {
            const source = message(id);
            return {
              ...source,
              payload: {
                ...source.payload,
                headers: [
                  { name: "From", value: "orders@forgewear.example" },
                  { name: "Subject", value: "Synthetic revised receipt" },
                ],
              },
            };
          },
          getAttachment: async () => {
            fetches += 1;
            return { data: PDF_BYTES.toString("base64url") };
          },
        }),
        {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-google-subject",
          messageIds: ["msg-legacy"],
          storage,
        },
      ),
    ).rejects.toThrow("Email candidate original source changed");
    expect(await attachments()).toHaveLength(2);
    expect(fetches).toBe(2);
    expect(objects.size).toBe(1);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual(
      expect.arrayContaining(originals),
    );
  });

  it("adopts only the same-named MIME part whose bytes match", async () => {
    const party = await seedParty();
    const { objects, storage } = memoryStorage();
    const id = "synthetic-duplicate-attachments";
    const mailboxId = "synthetic-google-subject";
    const original = message(id, 2);
    original.payload!.parts![1]!.filename = "invoice-1.pdf";
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      messageId: id,
      mailboxId,
      rawChecksum: await originalChecksum(
        normalizeMessage(mailboxId, original),
      ),
    });
    const secondBytes = Buffer.from("%PDF-1.4 synthetic second invoice");
    const [legacy] = await getDb(ctx.db)
      .insert(orderMailAttachment)
      .values({
        orderMailId: mail.id,
        providerAttachmentId: "synthetic-legacy-part",
        filename: "invoice-1.pdf",
        mimeType: "application/pdf",
        checksum: await sha256Hex(secondBytes),
        pendingObjectKey: "order-mail-attachment/legacy",
      })
      .returning({ id: orderMailAttachment.id });
    await ingestGmailMessages(
      ctx.db,
      provider({
        getMessage: async () => original,
        getAttachment: async (_message, attachment) => ({
          data: (attachment === original.payload!.parts![1]!.body!.attachmentId
            ? secondBytes
            : PDF_BYTES
          ).toString("base64url"),
        }),
      }),
      {
        ledgerPartyId: party.id,
        mailboxId,
        messageIds: [id],
        storage,
      },
    );
    const retained = await attachments();
    expect(retained).toHaveLength(2);
    expect(retained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: legacy?.id,
          key: "order-mail-attachment/legacy",
          providerAttachmentId: `gmail:${mailboxId}:${id}:attachment:2`,
        }),
        expect.objectContaining({
          key: expect.any(String),
          providerAttachmentId: `gmail:${mailboxId}:${id}:attachment:1`,
        }),
      ]),
    );
    const first = retained.find((row) =>
      row.providerAttachmentId.endsWith(":1"),
    );
    expect(objects.get(first!.key!)?.bytes).toEqual(new Uint8Array(PDF_BYTES));
  });

  it("preserves an original after a member correction supersedes disposal", async () => {
    const party = await seedParty();
    const { storage } = memoryStorage();
    const mailboxId = "synthetic-google-subject";
    const messageId = "synthetic-disposal-guard";
    const rawChecksum = "a".repeat(64);
    const { id } = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId,
      rawChecksum,
    });
    await getDb(ctx.db)
      .update(orderMail)
      .set({
        contentObjectKey: "synthetic-retained-original",
        hasRetainedBody: true,
      })
      .where(eq(orderMail.id, id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed", classification: "related" })
      .where(eq(emailTable.orderMailId, id));
    await clearUnrelatedOriginal(
      ctx.db,
      {
        ledgerPartyId: party.id,
        mailboxId,
        messageId,
        expectedOriginal: { orderMailId: id, checksum: rawChecksum },
      },
      storage,
    );
    expect(
      await getDb(ctx.db)
        .select({
          contentObjectKey: orderMail.contentObjectKey,
        })
        .from(orderMail)
        .where(eq(orderMail.id, id)),
    ).toEqual([{ contentObjectKey: "synthetic-retained-original" }]);
  });

  it.each([false, true])(
    "continues a retired-body disposal pass after a row failure: %s",
    async (firstFails) => {
      const party = await seedParty();
      const { storage } = memoryStorage();
      const drop = vi
        .spyOn(productionOrderMailContentStorage, "delete")
        .mockResolvedValue(undefined);
      try {
        const retiredKeys = ["retired-body-1", "retired-body-2"];
        await getDb(ctx.db)
          .insert(orderMail)
          .values(
            retiredKeys.map((key, index) => ({
              ledgerPartyId: party.id,
              rawChecksum: String(index).repeat(64),
              createdAt: new Date(`2026-01-0${index + 1}T00:00:00Z`),
              pendingDeleteKeys: [key],
            })),
          );
        if (firstFails)
          drop.mockRejectedValueOnce(new Error("Synthetic delete failure"));
        const first = await disposeUnrelatedOriginalsPage(ctx.db, storage, {
          limit: 1,
          continueOnError: true,
        });
        expect(first.failures?.length ?? 0).toBe(firstFails ? 1 : 0);
        expect(first).toMatchObject({ more: true, nextAfterId: null });
        expect(first.nextRetiredAfter).toBeTruthy();
        const second = await disposeUnrelatedOriginalsPage(ctx.db, storage, {
          limit: 1,
          retiredAfter: first.nextRetiredAfter,
        });
        expect(second).toMatchObject({ more: false, nextRetiredAfter: null });
        expect(drop.mock.calls).toEqual(retiredKeys.map((key) => [key]));
        expect(
          (
            await getDb(ctx.db)
              .select()
              .from(orderMail)
              .orderBy(orderMail.createdAt)
          ).map(({ pendingDeleteKeys }) => pendingDeleteKeys),
        ).toEqual(firstFails ? [[retiredKeys[0]], []] : [[], []]);
      } finally {
        drop.mockRestore();
      }
    },
  );

  it("bounds transient attachment payloads across consecutive messages", async () => {
    const party = await seedParty();
    const { storage } = memoryStorage();
    const fourMiB = Buffer.alloc(4 * 1024 * 1024, 7).toString("base64url");
    let held = 0;
    let peak = 0;
    const gmail = provider({
      getMessage: async (id) => {
        const original = message(id, 2);
        for (const part of original.payload?.parts ?? [])
          if (part.body) part.body.size = 4 * 1024 * 1024;
        return original;
      },
      getAttachment: async () => {
        held += 1;
        peak = Math.max(peak, held);
        return { data: fourMiB };
      },
    });
    const counting: OrderMailAttachmentStorage = {
      ...storage,
      put: async (key, bytes, contentType) => {
        await storage.put(key, bytes, contentType);
        held -= 1;
      },
    };

    const outcome = await ingestGmailMessages(ctx.db, gmail, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: Array.from({ length: 2 }, (_, index) => `msg-${index}`),
      storage: counting,
    });

    expect(outcome.saved).toHaveLength(2);
    expect(await attachments()).toHaveLength(4);
    expect(peak).toBeGreaterThanOrEqual(1);
    expect(peak).toBeLessThanOrEqual(2);
    expect(held).toBe(0);
  });

  it("leaves a failed upload unpublished and stores it on the retry without changing prior evidence", async () => {
    const party = await seedParty();
    const { objects, storage } = memoryStorage();
    const input = {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-1"],
    };

    await ingestGmailMessages(ctx.db, provider(), {
      ...input,
      messageIds: ["msg-kept"],
      storage,
    });
    const beforeAttachments = await attachments();
    const beforeEmails = await getDb(ctx.db).select().from(emailTable);
    const beforeOriginals = await getDb(ctx.db).select().from(orderMail);
    const beforeObjects = new Map(objects);

    await expect(
      ingestGmailMessages(ctx.db, provider(), {
        ...input,
        storage: {
          ...storage,
          put: async () => {
            throw new Error("synthetic storage outage");
          },
        },
      }),
    ).rejects.toThrow("synthetic storage outage");
    expect(await attachments()).toEqual(beforeAttachments);
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual(beforeEmails);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual(
      beforeOriginals,
    );
    expect(objects).toEqual(beforeObjects);

    await ingestGmailMessages(ctx.db, provider(), { ...input, storage });
    const after = await attachments();
    const row = after.find(
      (candidate) =>
        !beforeAttachments.some((prior) => prior.id === candidate.id),
    );
    expect(after).toHaveLength(beforeAttachments.length + 1);
    expect(row?.key).toBeTruthy();
    expect(
      Buffer.from(objects.get(row?.key ?? "")?.bytes ?? []).equals(PDF_BYTES),
    ).toBe(true);
    expect(objects.size).toBe(beforeObjects.size + 1);
  });

  it("skips a message deleted between listing and fetching", async () => {
    const party = await seedParty();
    const { storage } = memoryStorage();
    const gmail = provider({
      getMessage: async (id) => {
        if (id === "msg-gone")
          throw new GmailApiError({ status: 404, message: "Not Found" });
        return message(id);
      },
    });

    const outcome = await ingestGmailMessages(ctx.db, gmail, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-1", "msg-gone"],
      storage,
    });

    expect(outcome).toMatchObject({
      saved: ["msg-1"],
      deleted: ["msg-gone"],
      excluded: [],
      unretained: [],
      unrelated: [],
    });
    expect(outcome.orderMailIds).toHaveLength(1);
    const [deletedEmail] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, "msg-gone"));
    expect(deletedEmail).toMatchObject({
      status: "deleted",
      classification: null,
      orderMailId: null,
    });
    const failures = await getDb(ctx.db).select().from(emailRetrievalFailure);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      emailId: deletedEmail?.id,
      httpStatus: 404,
      error: "Not Found",
    });
  });

  it("stores no original or attachments when capable interpretation rejects a message", async () => {
    const party = await seedParty();
    const { objects, storage } = memoryStorage();

    const outcome = await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-1"],
      storage,
      runId: await syntheticMailImportRun(ctx.db, ctx.actor, {
        mailboxId: "synthetic-google-subject",
      }),
      relevance: async () => ({ classification: "unrelated" }),
    });

    expect(outcome.unrelated).toEqual(["msg-1"]);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    expect(objects.size).toBe(0);
  });

  it("records history for saved messages and counts the rest as dropped", async () => {
    const party = await seedParty();
    const { storage } = memoryStorage();
    await ingestGmailMessages(ctx.db, provider(), {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      messageIds: ["msg-1"],
      storage,
    });

    const result = await persistGmailEvents(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-google-subject",
      events: [
        event("msg-1", "labels_added"),
        event("msg-never-saved", "message_deleted"),
      ],
    });

    expect(result).toEqual({ saved: 1, dropped: 1 });
    expect(await getDb(ctx.db).select().from(orderMailEvent)).toHaveLength(1);
  });

  it("checkpoints coverage only from the pass's own starting point", async () => {
    const party = await seedParty();
    const coverage = (historyId: string) =>
      mailboxCoverage.parse({
        version: 1,
        baselineHistoryId: "100",
        broad: { pageToken: null, completed: false },
        scoped: [],
        history: { historyId, pageToken: null, targetHistoryId: null },
      });
    const checkpoint = (from: string | null, to: string) =>
      checkpointMailboxCoverage(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-google-subject",
        from: from === null ? null : coverage(from),
        to: coverage(to),
      });
    const stored = () =>
      loadGmailCursor(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-google-subject",
      });

    expect(await checkpoint(null, "500")).toBe(true);
    // A stale pass that started from the empty cursor cannot overwrite it.
    expect(await checkpoint(null, "450")).toBe(false);
    expect(await stored()).toMatchObject({ historyId: "500" });
    expect(await checkpoint("500", "600")).toBe(true);
    expect(await stored()).toMatchObject({ historyId: "600" });
    expect(
      (
        await getDb(ctx.db)
          .select({ lastPolledAt: mailboxCursor.lastPolledAt })
          .from(mailboxCursor)
          .where(eq(mailboxCursor.ledgerPartyId, party.id))
      )[0]?.lastPolledAt,
    ).toBeInstanceOf(Date);
  });
});
