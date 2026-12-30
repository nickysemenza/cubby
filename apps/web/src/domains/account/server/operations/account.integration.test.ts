import {
  parseEntityId,
  parseShortcodeFor,
  runEntityId,
} from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { accountHandlers } from "~/domains/account/server/operations/account.server";
import { calendarHandlers } from "~/domains/calendar/server/operations/calendar.server";
import {
  listGoogleCalendars,
  updateGoogleCalendar,
} from "~/domains/calendar/server/repo/google-calendar-sync";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { setMemberLoginParty } from "~/domains/ledger-party/server/repo/member-login-write";
import {
  changeMailImport,
  mailImportStatusFor,
  startMemberMailDiscovery,
} from "~/domains/purchase-import/server/operations/mail-import-control";
import { purchaseImportHandlers } from "~/domains/purchase-import/server/operations/purchase-import.server";
import {
  GOOGLE_CALENDAR_READONLY_SCOPE,
  GMAIL_READONLY_SCOPE,
} from "~/lib/google-auth-constants";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { account, apikey, session, user } from "~/server/db/auth.schema";
import { googleCalendarSource } from "~/server/db/google-calendar-schema";
import { getDb } from "~/server/db/helpers/core";
import { ledgerParty, run as runTable } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("cross-member household settings operations", () => {
  const ctx = withTestDb();
  const memberContext = () =>
    requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const opReq = <T>(data: T, requestContext = memberContext()) => ({
    data,
    request: {
      principal: systemPrincipal(requestContext),
      signal: new AbortController().signal,
      headers: new Headers(),
    },
  });

  async function seedTwoLinkedMembers() {
    const db = getDb(ctx.db);
    const otherUserId = testUserId("settings-other-member");
    await db.insert(user).values({
      id: otherUserId,
      name: "Sam",
      email: "sam@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const selfParty = await createLedgerParty(
      ctx.db,
      { name: "Alex", kind: "member", notes: null },
      ctx.actor,
    );
    const otherParty = await createLedgerParty(
      ctx.db,
      { name: "Sam", kind: "member", notes: null },
      ctx.actor,
    );
    await setMemberLoginParty(
      ctx.db,
      ctx.actor.userId,
      selfParty.output.id,
      ctx.actor,
    );
    await setMemberLoginParty(
      ctx.db,
      otherUserId,
      otherParty.output.id,
      ctx.actor,
    );
    const [otherPartyRow] = await db
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(eq(ledgerParty.shortcode, otherParty.output.id));
    return {
      otherUserId,
      otherPartyId: otherPartyRow!.id,
      selfShortcode: parseShortcodeFor("ledgerParty", selfParty.output.id),
      otherShortcode: parseShortcodeFor("ledgerParty", otherParty.output.id),
    };
  }

  it("lets one household member read and edit another member's profile, sessions, and API keys", async () => {
    const { otherUserId, otherShortcode } = await seedTwoLinkedMembers();
    const db = getDb(ctx.db);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

    await db.insert(session).values({
      id: "sess-other-1",
      token: "tok-other-1",
      userId: otherUserId,
      ipAddress: "198.51.100.7",
      userAgent: "Safari",
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(apikey).values({
      id: "key-other-1",
      name: "Sam existing key",
      start: "cubby_aa",
      prefix: "cubby_",
      key: "hashed-synthetic-key",
      referenceId: otherUserId,
      configId: "http-api",
      createdAt: now,
      updatedAt: now,
    });

    const before = await accountHandlers.operations.memberSettings(
      opReq({ member: otherShortcode }),
    );
    expect(before.ok).toBe(true);
    if (!before.ok) throw new Error("expected ok");
    expect(before.data.profile).toMatchObject({
      userId: otherUserId,
      name: "Sam",
      email: "sam@example.com",
      isSelf: false,
    });

    const updated = await accountHandlers.operations.updateProfileName(
      opReq({ member: otherShortcode, name: "Sam Rivera" }),
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error("expected ok");
    expect(updated.data.name).toBe("Sam Rivera");

    const sessionsBefore = await accountHandlers.operations.listSessions(
      opReq({ member: otherShortcode }),
    );
    expect(sessionsBefore.ok).toBe(true);
    if (!sessionsBefore.ok) throw new Error("expected ok");
    expect(sessionsBefore.data.map((row) => row.id)).toEqual(["sess-other-1"]);

    const revoked = await accountHandlers.operations.revokeSession(
      opReq({ member: otherShortcode, sessionId: "sess-other-1" }),
    );
    expect(revoked).toEqual({ ok: true, data: { revoked: true } });
    expect(
      await accountHandlers.operations.listSessions(
        opReq({ member: otherShortcode }),
      ),
    ).toEqual({ ok: true, data: [] });

    const keysBefore = await accountHandlers.operations.listApiKeys(
      opReq({ member: otherShortcode }),
    );
    expect(keysBefore.ok).toBe(true);
    if (!keysBefore.ok) throw new Error("expected ok");
    expect(keysBefore.data.map((row) => row.id)).toEqual(["key-other-1"]);

    const deleted = await accountHandlers.operations.deleteApiKey(
      opReq({ member: otherShortcode, keyId: "key-other-1" }),
    );
    expect(deleted).toEqual({ ok: true, data: { deleted: true } });
    expect(
      await accountHandlers.operations.listApiKeys(
        opReq({ member: otherShortcode }),
      ),
    ).toEqual({ ok: true, data: [] });
  });

  it("blocks Cubby agents, delegated Runs and the system from reading or editing another member's settings", async () => {
    const { otherShortcode } = await seedTwoLinkedMembers();
    const base = memberContext();
    const blockedContexts = [
      {
        ...base,
        actorContext: {
          ...base.actorContext,
          agentId: "pi:test",
          channel: "mcp" as const,
        },
      },
      {
        ...base,
        actorContext: {
          ...base.actorContext,
          agentId: "member-session:synthetic-client",
          runId: runEntityId.parse(crypto.randomUUID()),
          channel: "mcp" as const,
        },
      },
      {
        ...base,
        auth: { ...base.auth, sessionId: null },
        actorContext: {
          ...base.actorContext,
          channel: "system" as const,
        },
      },
    ];

    for (const blocked of blockedContexts) {
      const readBlocked = await accountHandlers.operations.memberSettings(
        opReq({ member: otherShortcode }, blocked),
      );
      expect(readBlocked.ok).toBe(false);
      if (readBlocked.ok) throw new Error("expected failure");
      expect(readBlocked.error.message).toMatch(/session|directly/u);

      const writeBlocked = await accountHandlers.operations.updateProfileName(
        opReq({ member: otherShortcode, name: "Blocked" }, blocked),
      );
      expect(writeBlocked.ok).toBe(false);
      if (writeBlocked.ok) throw new Error("expected failure");
      expect(writeBlocked.error.message).toMatch(/session|directly/u);
    }
  });

  it("gives a member's connected agent and API key the member's own access", async () => {
    const { otherShortcode } = await seedTwoLinkedMembers();
    const base = memberContext();
    for (const channel of ["mcp", "api"] as const) {
      const asMember = {
        ...base,
        auth: { ...base.auth, sessionId: null },
        actorContext: {
          ...base.actorContext,
          agentId: "member-session:synthetic-credential",
          channel,
        },
      };
      const read = await accountHandlers.operations.memberSettings(
        opReq({ member: otherShortcode }, asMember),
      );
      expect(read.ok).toBe(true);
      const write = await accountHandlers.operations.updateProfileName(
        opReq({ member: otherShortcode, name: `Sam ${channel}` }, asMember),
      );
      expect(write).toMatchObject({ ok: true, data: { isSelf: false } });
      // With no session of its own to keep, "other sessions" would be all.
      const revoked = await accountHandlers.operations.revokeOtherSessions(
        opReq(undefined, asMember),
      );
      expect(revoked).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/everywhere/u) },
      });
    }
  });

  it("lets one household member manage another member's Google calendars and mail import switch", async () => {
    const { otherUserId, otherPartyId, otherShortcode, selfShortcode } =
      await seedTwoLinkedMembers();
    const db = getDb(ctx.db);
    const googleAccountId = crypto.randomUUID();

    await db.insert(account).values({
      id: googleAccountId,
      accountId: "sam-google-mailbox",
      providerId: "google",
      userId: otherUserId,
      scope: `openid email ${GMAIL_READONLY_SCOPE} ${GOOGLE_CALENDAR_READONLY_SCOPE}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const [calSource] = await db
      .insert(googleCalendarSource)
      .values({
        accountId: googleAccountId,
        remoteCalendarId: "sam-primary@example.com",
        kind: "google",
        name: "Sam Primary",
        accessRole: "owner",
        primary: true,
        isCubbySubscription: false,
        backgroundColor: "#df5810",
        timeZone: "America/Los_Angeles",
        enabled: false,
        memberId: null,
      })
      .returning();

    // Public/native listGoogleCalendars stays strictly scoped to own + enabled
    // calendars even for direct sessions so Apple and /calendar stay unchanged.
    const listedNative = await calendarHandlers.operations.listGoogleCalendars(
      opReq(undefined),
    );
    expect(listedNative.ok).toBe(true);
    if (!listedNative.ok) throw new Error("expected ok");
    expect(
      listedNative.data.connections.find(
        (c) => c.accountId === googleAccountId,
      ),
    ).toBeUndefined();

    // Direct household member session sees other member's disabled calendar as
    // editable on the Settings-only listEditableGoogleCalendars endpoint while
    // keeping canManage strictly false (not own account).
    const listedDirect =
      await calendarHandlers.operations.listEditableGoogleCalendars(
        opReq(undefined),
      );
    expect(listedDirect.ok).toBe(true);
    if (!listedDirect.ok) throw new Error("expected ok");
    const samConnection = listedDirect.data.connections.find(
      (c) => c.accountId === googleAccountId,
    );
    expect(samConnection).toBeDefined();
    expect(samConnection?.canManage).toBe(false);
    expect(samConnection?.canEdit).toBe(true);
    expect(samConnection?.ledgerPartyShortcode).toBe(otherShortcode);
    expect(samConnection?.sources.map((s) => s.id)).toContain(calSource!.id);

    // Cubby agents, delegated Runs and the system do NOT see the other
    // member's disabled calendar and cannot update it.
    const base = memberContext();
    const nonDirectContexts = [
      {
        ...base,
        actorContext: {
          ...base.actorContext,
          runId: runEntityId.parse(crypto.randomUUID()),
        },
      },
      {
        ...base,
        actorContext: {
          ...base.actorContext,
          agentId: "pi:test",
          channel: "mcp" as const,
        },
      },
      {
        ...base,
        auth: { ...base.auth, sessionId: null },
        actorContext: { ...base.actorContext, channel: "system" as const },
      },
    ];
    for (const nonDirect of nonDirectContexts) {
      const listedNonDirect =
        await calendarHandlers.operations.listEditableGoogleCalendars(
          opReq(undefined, nonDirect),
        );
      expect(listedNonDirect.ok).toBe(true);
      if (!listedNonDirect.ok) throw new Error("expected ok");
      expect(
        listedNonDirect.data.connections.find(
          (c) => c.accountId === googleAccountId,
        ),
      ).toBeUndefined();

      const blockedCalUpdate =
        await calendarHandlers.operations.updateGoogleCalendar(
          opReq({ id: calSource!.id, memberId: selfShortcode }, nonDirect),
        );
      expect(blockedCalUpdate.ok).toBe(false);
    }

    // Direct household member session updates the other member's calendar.
    const directCalUpdate =
      await calendarHandlers.operations.updateGoogleCalendar(
        opReq({ id: calSource!.id, memberId: selfShortcode }),
      );
    expect(directCalUpdate.ok).toBe(true);
    const [updatedCal] = await db
      .select({ memberId: googleCalendarSource.memberId })
      .from(googleCalendarSource)
      .where(eq(googleCalendarSource.id, calSource!.id));
    expect(updatedCal?.memberId).not.toBeNull();

    // Verify repo defaults remain safe when allowCrossMemberManage is omitted.
    const repoDefaultList = await listGoogleCalendars(ctx.db, ctx.actor.userId);
    expect(
      repoDefaultList.connections.find((c) => c.accountId === googleAccountId),
    ).toBeUndefined();
    await expect(
      updateGoogleCalendar(ctx.db, ctx.actor.userId, {
        id: calSource!.id,
        memberId: null,
      }),
    ).rejects.toThrow(/direct household member/u);

    const req = memberContext();
    const mailBefore = await mailImportStatusFor(req, otherShortcode);
    expect(mailBefore.mailboxes).toHaveLength(1);
    expect(mailBefore.mailboxes[0]?.enabled).toBe(false);

    const mailAfter = await changeMailImport(req, {
      kind: "switch",
      mailboxId: "sam-google-mailbox",
      enabled: true,
      member: otherShortcode,
    });
    expect(mailAfter.mailboxes[0]?.enabled).toBe(true);

    // Starting Mail discovery for Sam must assign the Run to Sam's party and userId.
    const startedMail = await startMemberMailDiscovery(
      req,
      "sam-google-mailbox",
      { broad: false, member: otherShortcode },
    );
    expect(startedMail.started).toBeGreaterThan(0);
    const mailRuns = await db
      .select({
        ledgerPartyId: runTable.ledgerPartyId,
        actorUserId: runTable.actorUserId,
        purpose: runTable.purpose,
      })
      .from(runTable)
      .where(eq(runTable.purpose, "mail_discovery"));
    expect(mailRuns.length).toBeGreaterThan(0);
    for (const row of mailRuns) {
      expect(row.actorUserId).toBe(otherUserId);
      expect(row.ledgerPartyId).toBe(otherPartyId);
    }
  });

  it("allows cross-member controlled mail import and resume for the member and their agent, stamps the Run with the owner, and refuses Runs and Cubby agents", async () => {
    const { otherUserId, otherPartyId, otherShortcode } =
      await seedTwoLinkedMembers();
    const db = getDb(ctx.db);
    const otherMailboxId = "sam-controlled-mailbox";
    await db.insert(account).values({
      id: crypto.randomUUID(),
      accountId: otherMailboxId,
      providerId: "google",
      userId: otherUserId,
      accessToken: "syn-token",
      refreshToken: "syn-refresh",
      scope: GMAIL_READONLY_SCOPE,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Controlled Vendor",
      website: "https://controlled-vendor.example",
    });

    const base = memberContext();
    const memberAgent = {
      ...base,
      auth: { ...base.auth, sessionId: null },
      actorContext: {
        ...base.actorContext,
        agentId: "member-session:synthetic-credential",
        channel: "mcp" as const,
      },
    };
    for (const asMember of [base, memberAgent]) {
      const coverage = await purchaseImportHandlers.operations.mailCoverage(
        opReq({}, asMember),
      );
      expect(coverage.ok).toBe(true);
      if (!coverage.ok) throw new Error("expected ok");
      expect(
        coverage.data.mailboxes.find((m) => m.mailboxId === otherMailboxId),
      ).toMatchObject({
        memberId: otherShortcode,
        isSelf: false,
        canControl: true,
      });
    }

    const blockedContexts = [
      {
        ...base,
        actorContext: {
          ...base.actorContext,
          agentId: "pi:synthetic",
          channel: "mcp" as const,
        },
      },
      {
        ...base,
        actorContext: {
          ...base.actorContext,
          runId: parseEntityId("run", crypto.randomUUID()),
        },
      },
    ];

    for (const blocked of blockedContexts) {
      const covBlocked = await purchaseImportHandlers.operations.mailCoverage(
        opReq({}, blocked),
      );
      expect(covBlocked.ok).toBe(true);
      if (!covBlocked.ok) throw new Error("expected ok");
      expect(
        covBlocked.data.mailboxes.find((m) => m.mailboxId === otherMailboxId),
      ).toMatchObject({
        isSelf: false,
        canControl: false,
      });

      const previewBlocked =
        await purchaseImportHandlers.operations.mailMatchPreview(
          opReq(
            { mailboxId: otherMailboxId, vendorId: vendor.shortcode },
            blocked,
          ),
        );
      expect(previewBlocked.ok).toBe(false);
      if (previewBlocked.ok) throw new Error("expected refusal");
      expect(previewBlocked.error.message).toMatch(/directly|session/u);

      const importBlocked =
        await purchaseImportHandlers.operations.controlledMailImport(
          opReq(
            { mailboxId: otherMailboxId, vendorId: vendor.shortcode },
            blocked,
          ),
        );
      expect(importBlocked.ok).toBe(false);
      if (importBlocked.ok) throw new Error("expected refusal");
      expect(importBlocked.error.message).toMatch(/directly|session/u);

      const resumeBlocked =
        await purchaseImportHandlers.operations.resumeControlledMailImport(
          opReq({ mailboxId: otherMailboxId }, blocked),
        );
      expect(resumeBlocked.ok).toBe(false);
      if (resumeBlocked.ok) throw new Error("expected refusal");
      expect(resumeBlocked.error.message).toMatch(/directly|session/u);
    }

    // Direct session can start controlledMailImport on another member's mailbox,
    // and the resulting Run + actor belong to the mailbox owner.
    const started =
      await purchaseImportHandlers.operations.controlledMailImport(
        opReq({ mailboxId: otherMailboxId, vendorId: vendor.shortcode }),
      );
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("expected controlledMailImport ok");

    const [createdRun] = await db
      .select({
        shortcode: runTable.shortcode,
        ledgerPartyId: runTable.ledgerPartyId,
        actorUserId: runTable.actorUserId,
        actorLedgerPartyShortcode: runTable.actorLedgerPartyShortcode,
        purpose: runTable.purpose,
      })
      .from(runTable)
      .where(eq(runTable.shortcode, started.data.run));
    expect(createdRun).toMatchObject({
      shortcode: started.data.run,
      ledgerPartyId: otherPartyId,
      actorUserId: otherUserId,
      actorLedgerPartyShortcode: otherShortcode,
      purpose: "mail_discovery",
    });

    // Direct session can resume the controlled-import pause for the other member's mailbox.
    const resumed =
      await purchaseImportHandlers.operations.resumeControlledMailImport(
        opReq({ mailboxId: otherMailboxId }),
      );
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error("expected resumeControlledMailImport ok");
    expect(
      resumed.data.mailboxes.some((m) => m.mailboxId === otherMailboxId),
    ).toBe(true);

    // Direct session passes authorization for mailMatchPreview on another member's mailbox
    // (proceeding past member/mailbox checks into Gmail OAuth/vendor search).
    const unsearchableVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Unsearchable Vendor",
      website: null,
    });
    const previewDirect =
      await purchaseImportHandlers.operations.mailMatchPreview(
        opReq({
          mailboxId: otherMailboxId,
          vendorId: unsearchableVendor.shortcode,
        }),
      );
    expect(previewDirect.ok).toBe(false);
    if (previewDirect.ok) throw new Error("expected vendor-identity error");
    expect(previewDirect.error.message).toContain(
      "no verified sender or website domain",
    );
  });
});
