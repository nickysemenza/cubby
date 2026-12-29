import { runEntityId } from "@cubby/schemas/identifiers";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import { testUserId } from "@cubby/schemas/testing";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { ingestGmailMessages } from "~/domains/purchase-import/server/service/gmail/ingest";
import {
  acquireInvestigationGmail,
  readInvestigationGmailStatus,
} from "~/domains/purchase-import/server/service/gmail/investigation";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { account, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { email, run } from "~/server/db/schema";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";

import { setHouseholdReceiptLookup } from "../mail-import-settings";
import {
  searchInvestigationGmail,
  verifyInvestigationGmailPivot,
  type InvestigationGmailContext,
} from "./investigation";
import { finishReclassifyRun, startReclassifyRun } from "./reclassify-state";
import type { GmailMessage, GmailProvider } from "./types";

const tracking = { kind: "tracking", value: "1Z1234567891234567" } as const;
const order = {
  kind: "order",
  value: "SYN-9182",
  senderDomains: ["example.com"],
} as const;
const merchant = {
  kind: "merchant",
  value: "Blue Kettle",
  date: "2026-12-20",
} as const;

function mail(
  id: string,
  text: string,
  options: Partial<GmailMessage> = {},
): GmailMessage {
  return {
    id,
    internalDate: String(Date.parse("2026-12-20T22:00:00Z")),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "receipt@retailer.example.com" },
        { name: "Subject", value: "Synthetic order SYN-9182" },
        {
          name: "Authentication-Results",
          value: "mx.google.com; dmarc=pass header.from=retailer.example.com",
        },
      ],
      body: { data: Buffer.from(text).toString("base64url") },
    },
    ...options,
  };
}

function fixtures(messages: GmailMessage[]) {
  return {
    listMessages: vi.fn(async () => ({ messages, nextPageToken: "more" })),
    getMessage: vi.fn(async (id: string) => {
      const message = messages.find((candidate) => candidate.id === id);
      if (!message) throw new Error("Unknown synthetic message");
      return message;
    }),
    getProfile: async () => ({ historyId: "100" }),
    listHistory: async () => ({}),
    getAttachment: async () => ({}),
  } satisfies GmailProvider;
}

describe("targeted Gmail investigations", () => {
  const t = withTestDb();
  const connect = vi.fn<NonNullable<InvestigationGmailContext["connect"]>>();
  const fixture = async () => {
    connect.mockReset();
    const ctx = { db: t.db, userId: t.actor.userId, connect };
    const otherUserId = testUserId("gmail-investigation-shared");
    await getDb(t.db).insert(user).values({
      id: otherUserId,
      name: "Other member",
      email: "other-member@example.test",
      updatedAt: new Date(),
    });
    const connectMailbox = async (
      userId: typeof otherUserId,
      mailboxId: string,
    ) => {
      const member = await insertFieldsFixture(t.db, "ledgerParty", {
        name: mailboxId,
        kind: "member",
        userId,
      });
      await getDb(t.db).insert(account).values({
        id: crypto.randomUUID(),
        providerId: "google",
        accountId: mailboxId,
        userId,
        scope: GMAIL_READONLY_SCOPE,
        updatedAt: new Date(),
      });
      return { userId, ledgerPartyId: member.id, mailboxId };
    };
    const own = await connectMailbox(ctx.userId, "synthetic-own-mail");
    const shared = await connectMailbox(otherUserId, "synthetic-shared-mail");
    await setHouseholdReceiptLookup(
      t.db,
      { mailboxId: shared.mailboxId, enabled: true },
      shared,
    );
    connect.mockImplementation(async () => fixtures([]));
    return { ctx, own, shared };
  };
  it("previews only bounded exact incoming hits, even when automatic mail is off", async () => {
    const { ctx, shared } = await fixture();
    const initial = fixtures([]);
    const source = fixtures([
      mail(
        "exact",
        `Tracking 1z 123 456 78 9123 456 7 Order #${order.value} ${"line ".repeat(800)}`,
      ),
      mail("substring", `Tracking ${tracking.value}8`),
      mail("trash", tracking.value, { labelIds: ["TRASH"] }),
      ...Array.from({ length: 7 }, (_, i) =>
        mail(`unrelated-${i}`, "A newsletter"),
      ),
    ]);
    connect.mockImplementation(async (_db, _user, mailbox) =>
      mailbox === shared.mailboxId ? source : initial,
    );

    const [candidate, ...more] = await searchInvestigationGmail(ctx, {
      anchor: tracking,
    });
    expect(candidate).toMatchObject({
      mailboxId: shared.mailboxId,
      messageId: "exact",
    });
    expect(candidate?.text?.length).toBeLessThanOrEqual(1800);
    expect(more).toEqual([]);
    expect(source.listMessages).toHaveBeenCalledExactlyOnceWith({
      query: `("${tracking.value}") -in:spam -in:trash -in:sent -in:drafts`,
      maxResults: 8,
    });
    expect(source.getMessage).toHaveBeenCalledTimes(8);
    expect(await getDb(t.db).select().from(email)).toHaveLength(0);
    await expect(
      verifyInvestigationGmailPivot(ctx, {
        candidate: candidate!,
        anchor: order,
      }),
    ).resolves.toEqual(order);
    await expect(
      verifyInvestigationGmailPivot(ctx, {
        candidate: candidate!,
        anchor: { ...order, value: "SYN-9999" },
      }),
    ).rejects.toThrow("unavailable");
  });

  it("requires a verified distinctive sender for an order search in shared mail", async () => {
    const { ctx, shared } = await fixture();
    const source = fixtures([
      mail("correct", "Order SYN-9182"),
      mail("different-sender", "Order SYN-9182", {
        payload: {
          ...mail("different-sender", "Order SYN-9182").payload,
          headers: [
            { name: "From", value: "receipt@other.example.net" },
            {
              name: "Authentication-Results",
              value: "mx.google.com; dmarc=pass header.from=other.example.net",
            },
          ],
        },
      }),
    ]);
    connect.mockImplementation(async (_db, _user, mailbox) =>
      mailbox === shared.mailboxId ? source : fixtures([]),
    );
    await expect(
      searchInvestigationGmail(ctx, {
        anchor: { ...order, senderDomains: ["gmail.com"] },
      }),
    ).resolves.toEqual([]);
    expect(source.listMessages).not.toHaveBeenCalled();
    await expect(
      searchInvestigationGmail(ctx, {
        anchor: { ...order, senderDomains: undefined },
      }),
    ).resolves.toEqual([]);
    expect(source.listMessages).not.toHaveBeenCalled();
    expect(
      await searchInvestigationGmail(ctx, {
        anchor: { ...order, value: "#SYN-9182" },
      }),
    ).toMatchObject([{ messageId: "correct" }]);
    expect(source.listMessages).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.stringContaining("from:example.com"),
      }),
    );
  });

  it("lets a merchant/date hit supply an exact order but keeps every pivot in own mail", async () => {
    const { ctx, own } = await fixture();
    const source = fixtures([
      mail(
        "exact",
        `Blue Kettle Order #${order.value} Tracking ${tracking.value}`,
      ),
    ]);
    connect.mockImplementation(async () => source);
    const [candidate] = await searchInvestigationGmail(ctx, {
      anchor: merchant,
    });
    await expect(
      acquireInvestigationGmail(ctx, { candidate: candidate! }),
    ).rejects.toThrow("unavailable");
    const scopedOrder = await verifyInvestigationGmailPivot(ctx, {
      candidate: candidate!,
      anchor: order,
    });
    expect(scopedOrder.ownOnly).toBe(true);
    const [exact] = await searchInvestigationGmail(ctx, {
      anchor: scopedOrder,
    });
    const scopedTracking = await verifyInvestigationGmailPivot(ctx, {
      candidate: exact!,
      anchor: tracking,
    });
    expect(scopedTracking.ownOnly).toBe(true);
    expect(exact?.mailboxId).toBe(own.mailboxId);
    expect(
      connect.mock.calls.every(([, userId]) => userId === own.userId),
    ).toBe(true);
  });

  it.each([tracking, { kind: "receipt" as const, terms: ["Synthetic order"] }])(
    "passes only the selected $kind original to acquisition with its real owner",
    async (anchor) => {
      const { ctx, shared } = await fixture();
      const source = fixtures([
        mail("exact", `Shipping confirmation ${tracking.value}`),
        mail("also-exact", `Shipping confirmation ${tracking.value}`),
      ]);
      connect.mockImplementation(async (_db, _user, mailbox) =>
        mailbox === shared.mailboxId ? source : fixtures([]),
      );
      const [candidate] = await searchInvestigationGmail(ctx, {
        anchor,
      });
      await expect(
        acquireInvestigationGmail(ctx, {
          candidate: candidate!,
          assertCurrent: async () => {
            throw new Error("Synthetic grant revoked");
          },
        }),
      ).rejects.toThrow("Synthetic grant revoked");
      expect(await getDb(t.db).select().from(email)).toHaveLength(0);
      expect(await getDb(t.db).select().from(run)).toHaveLength(0);
      const acquired = await acquireInvestigationGmail(ctx, {
        candidate: candidate!,
      });
      expect(acquired).toMatchObject({
        ledgerPartyId: shared.ledgerPartyId,
        checksum: candidate!.checksum,
      });
      expect(await getDb(t.db).select().from(email)).toMatchObject([
        {
          ledgerPartyId: shared.ledgerPartyId,
          mailboxId: shared.mailboxId,
          messageId: "exact",
          executionPolicy: "classification_only",
        },
      ]);
      expect(acquired.status).toBe("classification_pending");
      const getCount = source.getMessage.mock.calls.length;
      await expect(
        readInvestigationGmailStatus(ctx, { candidate: candidate! }),
      ).resolves.toEqual(acquired);
      expect(source.getMessage).toHaveBeenCalledTimes(getCount);
      const [classifier] = await getDb(t.db).select().from(run);
      expect(classifier).toMatchObject({
        ledgerPartyId: shared.ledgerPartyId,
        actorUserId: shared.userId,
        purpose: "mail_reclassify",
      });
      const [retained] = await getDb(t.db).select().from(email);
      expect(mailReclassifyRunInput.parse(classifier!.input).emails).toEqual([
        { emailId: retained!.id, checksum: acquired.checksum },
      ]);
      await ingestGmailMessages(t.db, source, {
        ledgerPartyId: shared.ledgerPartyId,
        mailboxId: shared.mailboxId,
        messageIds: [retained!.messageId],
        runId: runEntityId.parse(classifier!.id),
        reclassify: true,
        triage: async () => "related",
        relevance: async () => ({
          classification: "related",
          reason: "Synthetic shipping confirmation",
        }),
      });
      const ready = await readInvestigationGmailStatus(ctx, {
        candidate: candidate!,
      });
      expect(ready.status).toBe("ready");
      expect(await getDb(t.db).select().from(email)).toHaveLength(1);
      const revoked = () =>
        setHouseholdReceiptLookup(
          t.db,
          { mailboxId: shared.mailboxId, enabled: false },
          shared,
        );
      await revoked();
      await expect(
        readInvestigationGmailStatus(ctx, { candidate: candidate! }),
      ).resolves.toEqual({ status: "unavailable" });
      await expect(
        acquireInvestigationGmail(ctx, { candidate: candidate! }),
      ).rejects.toThrow("unavailable");
    },
  );

  it("refuses a model-uncertain original once its exact classifier finishes", async () => {
    const { ctx, own } = await fixture();
    const source = fixtures([mail("exact", tracking.value)]);
    connect.mockImplementation(async (_db, _user, mailbox) =>
      mailbox === own.mailboxId ? source : fixtures([]),
    );
    const [candidate] = await searchInvestigationGmail(ctx, {
      anchor: tracking,
    });
    await acquireInvestigationGmail(ctx, { candidate: candidate! });
    const [classifier] = await getDb(t.db).select().from(run);
    const runId = runEntityId.parse(classifier!.id);
    await ingestGmailMessages(t.db, source, {
      ...own,
      messageIds: [candidate!.messageId],
      runId,
      reclassify: true,
      triage: async () => "uncertain",
      relevance: async () => ({
        classification: "uncertain",
        reason: "Synthetic evidence could not establish relevance",
      }),
    });
    const [retained] = await getDb(t.db).select().from(email);
    expect(retained).toMatchObject({
      classification: "uncertain",
      classificationStage: "model",
      checksum: candidate!.checksum,
      orderMailId: expect.any(String),
    });
    await expect(
      readInvestigationGmailStatus(ctx, { candidate: candidate! }),
    ).resolves.toEqual({ status: "unavailable" });
    await finishReclassifyRun(t.db, runId, []);
    const stale = await startReclassifyRun(t.db, t.actor, "relevance", [
      { ...retained!, checksum: "a".repeat(64) },
    ]);
    await launchWorkflowRun(t.db, {
      runId: stale.id,
      purpose: "mail_reclassify",
    });

    await expect(
      readInvestigationGmailStatus(ctx, { candidate: candidate! }),
    ).resolves.toEqual({ status: "unavailable" });
    await expect(
      acquireInvestigationGmail(ctx, { candidate: candidate! }),
    ).rejects.toThrow("unavailable");

    const retry = await startReclassifyRun(t.db, t.actor, "relevance", [
      retained!,
    ]);
    await expect(
      readInvestigationGmailStatus(ctx, { candidate: candidate! }),
    ).resolves.toEqual({ status: "unavailable" });
    await launchWorkflowRun(t.db, {
      runId: retry.id,
      purpose: "mail_reclassify",
    });
    await expect(
      readInvestigationGmailStatus(ctx, { candidate: candidate! }),
    ).resolves.toMatchObject({ status: "classification_pending" });
  });
});
