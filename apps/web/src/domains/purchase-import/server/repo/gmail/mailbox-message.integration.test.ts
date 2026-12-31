import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  mailboxMessage,
  orderMail,
} from "~/server/db/schema";

import { ingestGmailMessages } from "../../service/gmail/ingest";
import {
  promoteMailboxMessageToEmail,
  readExistingGmailMessageIds,
  readMailboxMessage,
} from "./persistence";
import type { GmailProvider } from "./types";

describe("canonical MailboxMessage identity & transactional promotion", () => {
  const ctx = withTestDb();
  const member = () =>
    insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mailbox identity member",
      kind: "member",
      userId: ctx.actor.userId,
    });

  it("records broad unrelated mail only in MailboxMessage (zero Email/OrderMail bloat) while promoting uncertain mail atomically", async () => {
    const party = await member();
    const mailboxId = "syn-history-mailbox";
    const getMessage = vi.fn(async (id: string) => {
      if (id === "msg-newsletter") {
        return {
          id,
          threadId: "thr-newsletter",
          internalDate: "1788220800000",
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "From", value: "Digest <digest@newsletter.example>" },
              { name: "Subject", value: "Your account has been deleted" },
            ],
            body: {
              data: Buffer.from(
                "Synthetic unrelated newsletter body that must never be stored",
              ).toString("base64url"),
            },
          },
        };
      }
      return {
        id,
        threadId: "thr-order",
        internalDate: "1788224400000",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "Orders <orders@shop.example>" },
            { name: "Subject", value: "Your order #SYN-42 confirmed" },
          ],
          body: {
            data: Buffer.from("Order #SYN-42 total $49.99").toString(
              "base64url",
            ),
          },
        },
      };
    });
    const provider: GmailProvider = {
      getProfile: async () => ({ historyId: "100" }),
      listMessages: async () => ({}),
      listHistory: async () => ({}),
      getAttachment: async () => ({ data: "" }),
      getMessage,
    };

    const first = await ingestGmailMessages(ctx.db, provider, {
      ledgerPartyId: party.id,
      mailboxId,
      historyAcquisition: true,
      messageIds: ["msg-newsletter", "msg-order"],
    });
    expect(first.unrelated).toEqual(["msg-newsletter"]);
    expect(first.unretained).toEqual(["msg-order"]);
    expect(getMessage).toHaveBeenCalledTimes(2);

    const emails = await getDb(ctx.db).select().from(emailTable);
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({
      messageId: "msg-order",
      classification: "uncertain",
      status: "pending",
    });
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);

    const newsletterIdentity = await readMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-newsletter",
    });
    expect(newsletterIdentity).toMatchObject({
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId,
      messageId: "msg-newsletter",
      threadId: "thr-newsletter",
      senderAddress: "digest@newsletter.example",
      subject: "Your account has been deleted",
      classification: "unrelated",
      emailId: null,
    });
    expect(JSON.stringify(newsletterIdentity)).not.toContain(
      "must never be stored",
    );

    const orderIdentity = await readMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-order",
    });
    expect(orderIdentity).toMatchObject({
      messageId: "msg-order",
      emailId: emails[0]!.id,
      classification: "uncertain",
    });

    // Duplicate history pass skips BOTH messages via Email UNION MailboxMessage without re-fetching.
    getMessage.mockClear();
    const known = await readExistingGmailMessageIds(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageIds: ["msg-newsletter", "msg-order", "msg-unseen"],
    });
    expect([...known].sort()).toEqual(["msg-newsletter", "msg-order"]);

    await ingestGmailMessages(ctx.db, provider, {
      ledgerPartyId: party.id,
      mailboxId,
      historyAcquisition: true,
      messageIds: ["msg-newsletter", "msg-order"],
    });
    expect(getMessage).not.toHaveBeenCalled();

    // Promoting the unpromoted unrelated MailboxMessage atomically creates Email and links emailId.
    const promoted = await promoteMailboxMessageToEmail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-newsletter",
      classification: "related",
      classificationStage: "resolution",
      classificationReason: "Member promoted unrelated newsletter",
      status: "pending",
    });
    expect(promoted.created).toBe(true);
    expect(promoted.email).toMatchObject({
      messageId: "msg-newsletter",
      threadId: "thr-newsletter",
      sender: "digest@newsletter.example",
      subject: "Your account has been deleted",
      checksum: newsletterIdentity!.checksum,
      classification: "related",
      status: "pending",
    });
    const [reloadedMm] = await getDb(ctx.db)
      .select()
      .from(mailboxMessage)
      .where(eq(mailboxMessage.id, newsletterIdentity!.id));
    expect(reloadedMm).toMatchObject({
      emailId: promoted.email.id,
      classification: "related",
      compactedAt: null,
    });
  });
});
