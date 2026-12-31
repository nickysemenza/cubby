import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { recordDeletedHistoryEvent } from "~/domains/purchase-import/server/operations/gmail/discovery";
import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  mailboxMessage,
  orderMail,
} from "~/server/db/schema";

import { ingestGmailMessages } from "../../service/gmail/ingest";
import { readMailCoverage } from "./mail-coverage";
import { recordMailboxMessage } from "./mailbox-message";
import { recordEmailRetrievalFailure } from "./observations";
import {
  markEmailRemoved,
  promoteMailboxMessageToEmail,
  readExistingGmailMessageIds,
  readMailboxMessage,
} from "./persistence";
import { readSenderHistory } from "./sender-history";
import type { GmailProvider } from "./types";

describe("canonical MailboxMessage identity & transactional promotion", () => {
  const ctx = withTestDb();
  const member = () =>
    insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mailbox identity member",
      kind: "member",
      userId: ctx.actor.userId,
    });

  it("records broad unrelated mail only in MailboxMessage (zero Email/OrderMail bloat) with discoveryRunId while promoting uncertain mail atomically", async () => {
    const party = await member();
    const mailboxId = "syn-history-mailbox";
    const discoveryRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic Member",
      actorEmail: "syn@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      input: {
        executionPolicy: "classification_only",
        mailboxId,
        scopedQueries: [],
      },
    });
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
      runId: discoveryRun.id,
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
      discoveryRunId: discoveryRun.id,
      providerRemovedAt: null,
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
      discoveryRunId: discoveryRun.id,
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
      runId: discoveryRun.id,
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
      discoveryRunId: discoveryRun.id,
    });
  });

  it("preserves canonical checksum provenance on provider removal and retrieval failures without creating replacement Emails", async () => {
    const party = await member();
    const discoveryRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic Member",
      actorEmail: "syn@example.test",
      actorLedgerPartyShortcode: party.shortcode,
    });
    const mailboxId = "syn-removal-mailbox";
    const checksumA = "a".repeat(64);
    const checksumB = "b".repeat(64);
    const checksumC = "c".repeat(64);

    await recordMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-removed-direct",
      senderAddress: "news@example.test",
      subject: "Synthetic newsletter A",
      classification: "unrelated",
      checksum: checksumA,
      emailId: null,
      compactedAt: new Date("2026-10-01T00:00:00Z"),
    });
    await recordMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-removed-history",
      senderAddress: "news@example.test",
      subject: "Synthetic newsletter B",
      classification: "unrelated",
      checksum: checksumB,
      emailId: null,
    });
    await recordMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-failure-probe",
      senderAddress: "news@example.test",
      subject: "Synthetic newsletter C",
      classification: "unrelated",
      checksum: checksumC,
      emailId: null,
    });

    // 1. markEmailRemoved on identity-only MailboxMessage records providerRemovedAt
    //    directly without creating a replacement Email or overwriting checksum.
    await markEmailRemoved(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-removed-direct",
      status: "deleted",
    });
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual([]);
    const directAfter = await readMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-removed-direct",
    });
    expect(directAfter?.providerRemovedAt).toBeInstanceOf(Date);
    expect(directAfter?.checksum).toBe(checksumA);
    expect(directAfter?.emailId).toBeNull();

    // 2. Gmail history deletion for identity-only MailboxMessage marks providerRemovedAt.
    const handled = await recordDeletedHistoryEvent(ctx.db, {
      runId: discoveryRun.id,
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-removed-history",
    });
    expect(handled).toBe(true);
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual([]);
    const historyAfter = await readMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-removed-history",
    });
    expect(historyAfter?.providerRemovedAt).toBeInstanceOf(Date);
    expect(historyAfter?.checksum).toBe(checksumB);
    expect(historyAfter?.emailId).toBeNull();

    // 3. Retrieval failure and sentinel upserts NEVER overwrite canonical checksum with "unavailable".
    await recordMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-failure-probe",
      checksum: "unavailable",
    });
    const afterSentinel = await readMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-failure-probe",
    });
    expect(afterSentinel?.checksum).toBe(checksumC);

    await recordEmailRetrievalFailure(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-failure-probe",
      httpStatus: 500,
      error: "Synthetic transient error",
    });
    const [failureEmail] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, "msg-failure-probe"));
    expect(failureEmail?.checksum).toBe(checksumC);
  });

  it("unions identity-only MailboxMessage rows in sender history and mail coverage counts, and promotes through production Gmail search recovery", async () => {
    const party = await member();
    const mailboxId = "syn-coverage-union-mailbox";
    await getDb(ctx.db).insert(account).values({
      id: "syn-google-account-union",
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      accessToken: "syn-access",
      refreshToken: "syn-refresh",
    });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Union Shop",
      website: "https://unionshop.example",
    });

    // Seed 5 identity-only unrelated MailboxMessage rows from the vendor domain
    // (one compacted) plus 1 live promoted Email so we verify deduplicated union.
    const compactedAt = new Date("2026-10-01T00:00:00Z");
    const checksum0 = "0".repeat(64);
    for (let i = 0; i < 5; i++) {
      await recordMailboxMessage(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: `msg-union-${i}`,
        threadId: `thr-union-${i}`,
        internalDate: new Date("2026-12-20T12:00:00Z"),
        senderAddress: "updates@unionshop.example",
        subject: `Synthetic update ${i}`,
        classification: "unrelated",
        classificationVersion: "v1",
        checksum: i === 0 ? checksum0 : String(i).repeat(64),
        emailId: null,
        compactedAt: i === 0 ? compactedAt : null,
      });
    }

    // 1. readSenderHistory sees all 5 identity-only messages -> "5-19" band
    //    (and excludes the message itself when triaging msg-union-0 -> 4 -> "1-4").
    expect(
      await readSenderHistory(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "msg-brand-new",
        address: "updates@unionshop.example",
      }),
    ).toEqual({ emailsSeen: "5-19", acceptedAsSource: "0" });
    expect(
      await readSenderHistory(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "msg-union-0",
        address: "updates@unionshop.example",
      }),
    ).toEqual({ emailsSeen: "1-4", acceptedAsSource: "0" });

    // 2. readMailCoverage counts all 5 identity-only messages in mailbox totals & vendor row.
    const coverage = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
      { mailboxId },
    );
    const mailboxHealth = coverage.discovery.find(
      (entry) => entry.mailboxId === mailboxId,
    );
    expect(mailboxHealth).toMatchObject({
      scanned: 5,
      classified: 5,
    });
    const vendorRow = coverage.rows.find(
      (row) => row.vendorName === "Synthetic Union Shop",
    );
    expect(vendorRow).toMatchObject({
      scanned: 5,
      classified: 5,
    });

    // 3. Real production caller (member search / selectedSearch in ingestGmailMessages)
    //    promotes the compacted MailboxMessage into a live Email atomically via
    //    saveMailboxMetadata -> promoteMailboxMessageToEmail!
    const rawMessage = {
      id: "msg-union-0",
      threadId: "thr-union-0",
      internalDate: String(Date.parse("2026-12-20T12:00:00Z")),
      labelIds: ["INBOX"],
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: "Updates <updates@unionshop.example>" },
          { name: "Subject", value: "Synthetic update 0" },
        ],
        body: {
          data: Buffer.from("Order #SYN-999 total $25.00").toString(
            "base64url",
          ),
        },
      },
    };
    const provider: GmailProvider = {
      getProfile: async () => ({ historyId: "300" }),
      listMessages: async () => ({}),
      listHistory: async () => ({}),
      getAttachment: async () => ({ data: "" }),
      getMessage: async () => rawMessage,
    };
    await ingestGmailMessages(ctx.db, provider, {
      ledgerPartyId: party.id,
      mailboxId,
      messageIds: ["msg-union-0"],
      searchActor: ctx.actor,
      selectedSearch: {
        message: rawMessage,
        assertCurrent: async () => {},
      },
    });

    const [promotedEmail] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, "msg-union-0"));
    expect(promotedEmail).toMatchObject({
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-union-0",
      threadId: "thr-union-0",
      searchOrigin: "member_search",
    });
    const promotedIdentity = await readMailboxMessage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "msg-union-0",
    });
    expect(promotedIdentity).toMatchObject({
      messageId: "msg-union-0",
      emailId: promotedEmail!.id,
      compactedAt: null,
    });

    // After promotion, coverage and sender history remain exact (still 5, never double-counted!).
    const coverageAfter = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
      { mailboxId },
    );
    expect(
      coverageAfter.discovery.find((entry) => entry.mailboxId === mailboxId)
        ?.scanned,
    ).toBe(5);
    expect(
      await readSenderHistory(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "msg-brand-new",
        address: "updates@unionshop.example",
      }),
    ).toEqual({ emailsSeen: "5-19", acceptedAsSource: "0" });
  });
});
