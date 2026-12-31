import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { testUserId } from "@cubby/schemas/testing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, sql } from "drizzle-orm";
/**
 * Selected-Email import failure modes: a shipment with no order id or vendor
 * must still launch; overlapping source sets must return every owning Run; a
 * stale checksum, an Email outside the household's logins or a duplicate must
 * launch nothing; another member's Email runs as its owner, never the caller;
 * a refusal for one owner undoes the other owner's Run; mixed selections in
 * opposite orders deadlock; an Email reclassified while its lock is awaited
 * still imports; a caller unlinked while waiting still launches; a household
 * receipt lookup or acquisition deadlocks with a selection; a rolled-back
 * savepoint leaves its released party locks cached on the outer transaction; a
 * receipt repair's mail attempt deadlocks with publication of the same Email; a
 * lookup upgrades its party locks after `AppSettings`; Runs come back grouped by
 * owner instead of in selection order; a selection is one shared launch; a
 * member's import finds its attempts spent, or an automatic one gets new
 * attempts.
 */
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { setMemberLoginParty } from "~/domains/ledger-party/server/repo/member-login-write";
import { claimMailImportWork } from "~/domains/purchase-import/server/operations/mail-import-claim";
import { acquireInvestigationGmail } from "~/domains/purchase-import/server/service/gmail/investigation";
import { readInvestigationTarget } from "~/domains/retailer-capture/server/repo/investigation-target";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { markRunFailed } from "~/domains/run/server/repo/run-control";
import {
  INVESTIGATION_GMAIL_CANDIDATE,
  insertOperation,
} from "~/domains/run/server/repo/run-operation";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { MAIL_IMPORT_SETTINGS_ID } from "~/server/db/computed/mail-history";
import type { Database } from "~/server/db/database";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { repositorySavepoint } from "~/server/db/repository-access.boundary";
import {
  account,
  appSettings,
  email as emailTable,
  ledgerParty,
  orderMail,
  run as runTable,
  user,
} from "~/server/db/schema";

import { syntheticRetainedMail } from "../service/gmail/retained-mail.fixtures";
import { startEmailImport } from "./email-actions";
import { publishGmailEvidence } from "./gmail/admitted-source";
import {
  currentInvestigationConnection,
  findInvestigationConnection,
  searchInvestigationGmail,
  type InvestigationGmailContext,
} from "./gmail/investigation";
import type { GmailMessage } from "./gmail/types";
import { readMailAttemptBudget, recordMailAttempt } from "./mail-attempts";
import { admitMailImport, startMailImport } from "./mail-import-run";
import {
  setHouseholdReceiptLookup,
  setMailImport,
} from "./mail-import-settings";
import { authorizePurchaseAgent } from "./purchase-agent-workerd.fixtures";

describe("selected Email import", () => {
  const ctx = withTestDb();
  const seed = async (
    owned = true,
    party?: { id: string; shortcode: string },
  ) => {
    const owner =
      party ??
      (await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic source member",
        kind: "member",
        userId: owned ? ctx.actor.userId : null,
      }));
    const checksum = "d".repeat(63) + Math.floor(Math.random() * 10);
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: parseEntityId("ledgerParty", owner.id),
      mailboxId: "google-subject",
      messageId: crypto.randomUUID(),
      rawChecksum: checksum,
      sender: "platform@example.test",
      subject: "Shipment update",
      receivedAt: new Date(),
      content: {
        bodyText: "Synthetic shipment",
        bodyHtml: null,
        snippet: null,
      },
    });
    await updateEmailStateWhere(
      ctx.db,
      { classification: "related" },
      eq(emailTable.orderMailId, mail.id),
    );
    const [row] = await getDb(ctx.db)
      .select({ shortcode: emailTable.shortcode })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    return {
      party: owner,
      mail,
      item: {
        id: parseShortcodeFor("email", row!.shortcode),
        expectedChecksum: checksum,
      },
    };
  };
  const siblingUserId = testUserId("synthetic-import-sibling");
  const seedSibling = async (id?: LedgerPartyId) => {
    await getDb(ctx.db).insert(user).values({
      id: siblingUserId,
      name: "Synthetic sibling",
      email: "import-sibling@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return seed(
      true,
      await insertWithShortcode(ctx.db, "ledgerParty", {
        ...(id && { id }),
        name: "Synthetic sibling",
        kind: "member",
        userId: siblingUserId,
      }),
    );
  };
  const lowId = parseEntityId(
    "ledgerParty",
    "11111111-1111-4111-8111-111111111111",
  );
  const highId = parseEntityId(
    "ledgerParty",
    "99999999-9999-4999-8999-999999999999",
  );
  /** Both members' Emails and Gmail connections, the sibling's shared for lookup. */
  const seedLookup = async (
    callerId: LedgerPartyId,
    siblingId: LedgerPartyId,
  ) => {
    const own = await seed(
      true,
      await insertWithShortcode(ctx.db, "ledgerParty", {
        id: callerId,
        name: "Synthetic source member",
        kind: "member",
        userId: ctx.actor.userId,
      }),
    );
    const sibling = await seedSibling(siblingId);
    const mailbox = async (userId: typeof siblingUserId, mailboxId: string) => {
      const connectionId = crypto.randomUUID();
      await getDb(ctx.db).insert(account).values({
        id: connectionId,
        accountId: mailboxId,
        providerId: "google",
        userId,
        scope: GMAIL_READONLY_SCOPE,
        updatedAt: new Date(),
      });
      return {
        mailboxId,
        connectionId,
        anchor: { kind: "tracking" as const, value: "1Z1234567891234567" },
      };
    };
    const ownMailbox = await mailbox(ctx.actor.userId, "synthetic-own");
    const siblingMailbox = await mailbox(siblingUserId, "synthetic-sibling");
    await setHouseholdReceiptLookup(
      ctx.db,
      { mailboxId: siblingMailbox.mailboxId, enabled: true },
      {
        userId: siblingUserId,
        ledgerPartyId: parseEntityId("ledgerParty", sibling.party.id),
      },
    );
    return { own, sibling, ownMailbox, siblingMailbox };
  };
  /** Wait until exactly `count` sessions on this database wait for a lock. */
  const waiters = (count: number) =>
    vi.waitFor(
      async () => {
        const { rows } = await getDb(ctx.db).execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(rows[0]?.count).toBe(count);
      },
      { timeout: 1_500, interval: 20 },
    );
  /** Run `work` while another transaction holds a member's party `FOR UPDATE`. */
  const withLockedParty = async <T>(
    partyId: LedgerPartyId,
    work: (release: () => Promise<void>) => Promise<T>,
  ): Promise<T> => {
    const locked = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const holder = withTransaction(ctx.db, async (tx) => {
      await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(eq(ledgerParty.id, partyId))
        .for("update");
      locked.resolve();
      await done.promise;
    });
    const release = async () => {
      done.resolve();
      await holder;
    };
    await Promise.race([locked.promise, holder]);
    try {
      return await work(release);
    } finally {
      await release();
    }
  };
  /**
   * A tracking hit in the sibling's mailbox, selected by the caller. The
   * sibling's party sorts after the caller's.
   */
  const seedAcquisition = async () => {
    const { own, sibling, siblingMailbox } = await seedLookup(lowId, highId);
    const message: GmailMessage = {
      id: "synthetic-acquired",
      internalDate: String(Date.parse("2026-12-20T22:00:00Z")),
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: "receipt@retailer.example.com" },
          { name: "Subject", value: "Synthetic shipping confirmation" },
        ],
        body: {
          data: Buffer.from(
            `Shipping confirmation ${siblingMailbox.anchor.value}`,
          ).toString("base64url"),
        },
      },
    };
    const investigation: InvestigationGmailContext = {
      db: ctx.db,
      userId: ctx.actor.userId,
      connect: async (_db, _userId, mailboxId) => ({
        listMessages: async () => ({
          messages: mailboxId === siblingMailbox.mailboxId ? [message] : [],
        }),
        getMessage: async () => message,
        getProfile: async () => ({ historyId: "100" }),
        listHistory: async () => ({}),
        getAttachment: async () => ({}),
      }),
    };
    const [candidate] = await searchInvestigationGmail(investigation, {
      anchor: siblingMailbox.anchor,
    });
    if (!candidate) throw new Error("Expected the synthetic tracking hit");
    return {
      callerPartyId: parseEntityId("ledgerParty", own.party.id),
      ownerPartyId: parseEntityId("ledgerParty", sibling.party.id),
      acquire: () => acquireInvestigationGmail(investigation, { candidate }),
      acquired: eq(emailTable.messageId, message.id),
    };
  };
  const launcher = async (rawLedgerPartyId: string) => {
    const ledgerPartyId = parseEntityId("ledgerParty", rawLedgerPartyId);
    const [party] = await getDb(ctx.db)
      .select({ shortcode: ledgerParty.shortcode })
      .from(ledgerParty)
      .where(eq(ledgerParty.id, ledgerPartyId));
    const row = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      ledgerPartyId,
      actorLedgerPartyShortcode: party!.shortcode,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic importer",
      actorEmail: "import@example.test",
      status: "running",
      trigger: "manual",
    });
    const launch = vi.fn(
      async (..._args: Parameters<typeof startMailImport>) => [
        { runId: row.id, status: row.status },
      ],
    );
    return { row, launch };
  };

  it("launches a retained shipment without vendor, order id or body eligibility rules", async () => {
    const source = await seed();
    const port = await launcher(source.party.id);
    expect(
      await startEmailImport(ctx.db, { items: [source.item] }, ctx.actor, port),
    ).toEqual({ runIds: [port.row.shortcode] });
    expect(port.launch.mock.calls[0]?.[1]).toMatchObject({
      ledgerPartyId: source.party.id,
      messageIds: [source.mail.id],
      expectedChecksums: [
        { orderMailId: source.mail.id, checksum: source.mail.rawChecksum },
      ],
    });
  });

  it("returns every owning Run when a selection overlaps ongoing source sets", async () => {
    const source = await seed();
    const first = await launcher(source.party.id);
    const second = await launcher(source.party.id);
    const launch: typeof startMailImport = async () => [
      { runId: first.row.id, status: "running" },
      { runId: second.row.id, status: "running" },
    ];
    expect(
      await startEmailImport(ctx.db, { items: [source.item] }, ctx.actor, {
        launch,
      }),
    ).toEqual({ runIds: [first.row.shortcode, second.row.shortcode] });
  });

  it("imports another member's Email as its owner", async () => {
    await seed();
    const sibling = await seedSibling();
    const { runIds } = await startEmailImport(
      ctx.db,
      { items: [sibling.item] },
      ctx.actor,
    );
    const [started] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.shortcode, runIds[0]!));
    expect(runIds).toHaveLength(1);
    expect(started).toMatchObject({
      ledgerPartyId: sibling.party.id,
      actorUserId: siblingUserId,
      cause: "member_request",
    });
  });

  it("launches a mixed selection once per owner in party order, returning Runs in selection order", async () => {
    const own = { ...(await seed()), userId: ctx.actor.userId };
    const sibling = { ...(await seedSibling()), userId: siblingUserId };
    const [low, high] =
      own.party.id < sibling.party.id ? [own, sibling] : [sibling, own];
    const highSecond = await seed(true, high.party);
    const lowRun = (await launcher(low.party.id)).row;
    const highRun = (await launcher(high.party.id)).row;
    const launch = vi.fn(
      async (...[, input]: Parameters<typeof startMailImport>) => [
        {
          runId: input.ledgerPartyId === low.party.id ? lowRun.id : highRun.id,
          status: "running" as const,
        },
      ],
    );
    expect(
      await startEmailImport(
        ctx.db,
        { items: [high.item, low.item, highSecond.item] },
        ctx.actor,
        { launch },
      ),
    ).toEqual({ runIds: [highRun.shortcode, lowRun.shortcode] });
    expect(launch.mock.calls.map(([, input]) => input)).toEqual([
      {
        ledgerPartyId: low.party.id,
        userId: low.userId,
        messageIds: [low.mail.id],
        expectedChecksums: [
          { orderMailId: low.mail.id, checksum: low.mail.rawChecksum },
        ],
      },
      {
        ledgerPartyId: high.party.id,
        userId: high.userId,
        messageIds: [high.mail.id, highSecond.mail.id],
        expectedChecksums: [high, highSecond].map(({ mail }) => ({
          orderMailId: mail.id,
          checksum: mail.rawChecksum,
        })),
      },
    ]);
  });

  it("starts concurrent mixed selections made in opposite owner orders", async () => {
    const own = await seed();
    const sibling = await seedSibling();
    const ownSecond = await seed(true, own.party);
    const siblingSecond = await seed(true, sibling.party);
    const { winner, loser } = await raceUniqueInsert(ctx, {
      // Pauses holding its first owner until the other selection waits on it.
      winner: ({ releaseSignal, markWinnerReady }) =>
        startEmailImport(
          ctx.db,
          { items: [own.item, sibling.item] },
          ctx.actor,
          {
            launch: async (...args) => {
              const started = await startMailImport(...args);
              markWinnerReady();
              await releaseSignal;
              return started;
            },
          },
        ),
      loser: () =>
        startEmailImport(
          ctx.db,
          { items: [siblingSecond.item, ownSecond.item] },
          ctx.actor,
        ),
    });
    const runs = await getDb(ctx.db)
      .select({ code: runTable.shortcode, owner: runTable.ledgerPartyId })
      .from(runTable);
    const ownersOf = (codes: readonly string[]) =>
      codes.map((code) => runs.find((row) => row.code === code)?.owner);
    expect(runs).toHaveLength(4);
    expect(ownersOf(winner.runIds)).toEqual([own.party.id, sibling.party.id]);
    expect(ownersOf(loser.runIds)).toEqual([sibling.party.id, own.party.id]);
  });

  it("returns Runs in the order their Emails were selected, not grouped by owner", async () => {
    const fresh = await seed();
    const sibling = await seedSibling();
    const joined = await seed(true, fresh.party);
    const existing = await startEmailImport(
      ctx.db,
      { items: [joined.item] },
      ctx.actor,
    );
    const { runIds } = await startEmailImport(
      ctx.db,
      { items: [fresh.item, sibling.item, joined.item] },
      ctx.actor,
    );
    const held = await getDb(ctx.db)
      .select({ mailId: emailTable.orderMailId, code: runTable.shortcode })
      .from(emailTable)
      .innerJoin(runTable, eq(runTable.id, emailTable.runId));
    const runOf = (mailId: string) =>
      held.find((row) => row.mailId === mailId)?.code;
    expect(new Set(runIds).size).toBe(3);
    expect(runIds).toEqual([
      runOf(fresh.mail.id),
      runOf(sibling.mail.id),
      existing.runIds[0],
    ]);
  });

  it("refuses a caller whose login is unlinked while another member's import waits for its lock", async () => {
    await seed();
    const sibling = await seedSibling();
    const launch = vi.fn(startMailImport);
    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransactionDatabase(ctx.db, async (tx) => {
          await setMemberLoginParty(tx, ctx.actor.userId, null, ctx.actor);
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        startEmailImport(ctx.db, { items: [sibling.item] }, ctx.actor, {
          launch,
        }).catch((error: unknown) => error),
    });
    expect(loser).toMatchObject({ reason: "HOUSEHOLD_MEMBER_REQUIRED" });
    expect(launch).not.toHaveBeenCalled();
    expect(await getDb(ctx.db).select().from(runTable)).toHaveLength(0);
  });

  it("completes a mixed selection racing a receipt lookup in a later member's mailbox", async () => {
    const { own, sibling, siblingMailbox } = await seedLookup(lowId, highId);
    // Holding the caller's row queues the import on it first, then the lookup.
    // A lookup already holding the later member would deadlock on release.
    const { imported, found } = await withTransaction(ctx.db, async (tx) => {
      await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(eq(ledgerParty.id, parseEntityId("ledgerParty", own.party.id)))
        .for("update");
      const importing = Promise.allSettled([
        startEmailImport(
          ctx.db,
          { items: [own.item, sibling.item] },
          ctx.actor,
        ),
      ]);
      await waiters(1);
      const looking = Promise.allSettled([
        withTransactionDatabase(ctx.db, (lookup) =>
          currentInvestigationConnection(
            { db: lookup, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          ),
        ),
      ]);
      await waiters(2);
      return { imported: importing, found: looking };
    }).then(async (pending) => ({
      imported: (await pending.imported)[0],
      found: (await pending.found)[0],
    }));
    expect(imported).toMatchObject({ status: "fulfilled" });
    expect(found).toMatchObject({
      status: "fulfilled",
      value: { ledgerPartyId: sibling.party.id },
    });
    expect(await getDb(ctx.db).select().from(runTable)).toHaveLength(2);
  });

  it("completes a mixed selection racing one lookup that checks both members' mailboxes", async () => {
    const { own, sibling, ownMailbox, siblingMailbox } = await seedLookup(
      highId,
      lowId,
    );
    const { winner, loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransactionDatabase(ctx.db, async (tx) => {
          const lookup = { db: tx, userId: ctx.actor.userId };
          await currentInvestigationConnection(lookup, ownMailbox, true);
          markWinnerReady();
          await releaseSignal;
          return currentInvestigationConnection(lookup, siblingMailbox, true);
        }),
      loser: () =>
        startEmailImport(
          ctx.db,
          { items: [own.item, sibling.item] },
          ctx.actor,
        ),
    });
    expect(winner.ledgerPartyId).toBe(sibling.party.id);
    expect(loser.runIds).toHaveLength(2);
  });

  it("locks no mailbox owner while an acquisition waits for an earlier member", async () => {
    const { callerPartyId, ownerPartyId, acquire, acquired } =
      await seedAcquisition();
    const acquireBehindCaller = () =>
      withLockedParty(callerPartyId, async (release) => {
        const acquiring = Promise.allSettled([acquire()]);
        try {
          await waiters(1);
          // Publication's own `FOR SHARE` would refuse this.
          await expect(
            getDb(ctx.db)
              .select({ id: ledgerParty.id })
              .from(ledgerParty)
              .where(eq(ledgerParty.id, ownerPartyId))
              .for("no key update", { noWait: true }),
          ).resolves.toEqual([{ id: ownerPartyId }]);
        } finally {
          await release();
          await acquiring;
        }
        return (await acquiring)[0];
      });
    const pending = {
      status: "fulfilled",
      value: { status: "classification_pending", ledgerPartyId: ownerPartyId },
    };

    // A new original, then the same one already retained.
    expect(await acquireBehindCaller()).toMatchObject(pending);
    expect(await acquireBehindCaller()).toMatchObject(pending);

    // The same original again after its retained body went missing.
    const [row] = await getDb(ctx.db)
      .select({ orderMailId: emailTable.orderMailId })
      .from(emailTable)
      .where(acquired);
    const retained = eq(orderMail.id, row!.orderMailId!);
    await getDb(ctx.db)
      .update(orderMail)
      .set({
        contentObjectKey: null,
        hasRetainedText: false,
        hasRetainedBody: false,
      })
      .where(retained);
    expect(await acquireBehindCaller()).toMatchObject(pending);
    expect(
      await getDb(ctx.db)
        .select({ hasRetainedBody: orderMail.hasRetainedBody })
        .from(orderMail)
        .where(retained),
    ).toEqual([{ hasRetainedBody: true }]);
  });

  it.each(["import", "acquisition"] as const)(
    "completes an acquisition in a later member's mailbox racing the import of that Email, %s first",
    async (first) => {
      const { callerPartyId, ownerPartyId, acquire, acquired } =
        await seedAcquisition();
      await acquire();
      const [row] = await getDb(ctx.db)
        .update(emailTable)
        .set({ classification: "related" })
        .where(acquired)
        .returning({
          shortcode: emailTable.shortcode,
          checksum: emailTable.checksum,
        });
      const importEmail = () =>
        startEmailImport(
          ctx.db,
          {
            items: [
              {
                id: parseShortcodeFor("email", row!.shortcode),
                expectedChecksum: row!.checksum,
              },
            ],
          },
          ctx.actor,
        );
      const { importing, acquiring } = await withLockedParty(
        callerPartyId,
        async () => {
          const start = {
            import: () => Promise.allSettled([importEmail()]),
            acquisition: () => Promise.allSettled([acquire()]),
          };
          if (first === "import") {
            const importing = start.import();
            await waiters(1);
            const acquiring = start.acquisition();
            await waiters(2);
            return { importing, acquiring };
          }
          const acquiring = start.acquisition();
          await waiters(1);
          const importing = start.import();
          await waiters(2);
          return { importing, acquiring };
        },
      ).then(async (pending) => ({
        importing: (await pending.importing)[0],
        acquiring: (await pending.acquiring)[0],
      }));
      expect(importing).toMatchObject({
        status: "fulfilled",
        value: { runIds: [expect.any(String)] },
      });
      expect(acquiring).toMatchObject({
        status: "fulfilled",
        value: { status: "ready", ledgerPartyId: ownerPartyId },
      });
    },
  );

  it("completes concurrent receipt lookups racing automatic mail import admission without deadlocking", async () => {
    const { sibling, siblingMailbox } = await seedLookup(lowId, highId);
    const siblingPartyId = parseEntityId("ledgerParty", sibling.party.id);
    await setMailImport(ctx.db, {
      mailboxId: siblingMailbox.mailboxId,
      enabled: true,
    });
    const seedSiblingMailboxMail = async () => {
      const mail = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: siblingPartyId,
        mailboxId: siblingMailbox.mailboxId,
        messageId: crypto.randomUUID(),
        rawChecksum: "e".repeat(63) + Math.floor(Math.random() * 10),
        sender: "orders@retailer.example.test",
        subject: "Synthetic order confirmation",
        receivedAt: new Date(),
        content: {
          bodyText: "Synthetic order total $12.00",
          bodyHtml: null,
          snippet: null,
        },
      });
      await updateEmailStateWhere(
        ctx.db,
        { classification: "related" },
        eq(emailTable.orderMailId, mail.id),
      );
      return mail;
    };
    const waiters = (count: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await getDb(ctx.db).execute<{ count: number }>(sql`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`);
          expect(rows[0]?.count).toBe(count);
        },
        { timeout: 1_500, interval: 20 },
      );

    // Barrier 1: holding AppSettings first queues lookup ahead of admission on
    // AppSettings; an inverted lookup (AppSettings -> LedgerParty) deadlocks
    // immediately against admission (LedgerParty -> AppSettings) upon release.
    const mail1 = await seedSiblingMailboxMail();
    const barrier1 = await withTransaction(ctx.db, async (tx) => {
      await tx
        .select({ id: appSettings.id })
        .from(appSettings)
        .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID))
        .for("update");
      const looking = Promise.allSettled([
        withTransactionDatabase(ctx.db, (lookup) =>
          currentInvestigationConnection(
            { db: lookup, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          ),
        ),
      ]);
      await waiters(1);
      const admitting = Promise.allSettled([
        admitMailImport(ctx.db, {
          ledgerPartyId: siblingPartyId,
          userId: siblingUserId,
          mailboxId: siblingMailbox.mailboxId,
          messageIds: [mail1.id],
          automatic: true,
        }),
      ]);
      await waiters(2);
      return { looking, admitting };
    }).then(async (pending) => ({
      found: (await pending.looking)[0],
      admitted: (await pending.admitting)[0],
    }));
    expect(barrier1.found).toMatchObject({
      status: "fulfilled",
      value: { ledgerPartyId: sibling.party.id },
    });
    expect(barrier1.admitted).toMatchObject({ status: "fulfilled" });

    // Barrier 2: holding the member's LedgerParty row first queues admission
    // ahead of lookup; an inverted lookup would hold AppSettings while waiting
    // on LedgerParty and deadlock once admission wakes.
    const mail2 = await seedSiblingMailboxMail();
    const barrier2 = await withTransaction(ctx.db, async (tx) => {
      await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(eq(ledgerParty.id, siblingPartyId))
        .for("update");
      const admitting = Promise.allSettled([
        admitMailImport(ctx.db, {
          ledgerPartyId: siblingPartyId,
          userId: siblingUserId,
          mailboxId: siblingMailbox.mailboxId,
          messageIds: [mail2.id],
          automatic: true,
        }),
      ]);
      await waiters(1);
      const looking = Promise.allSettled([
        withTransactionDatabase(ctx.db, (lookup) =>
          currentInvestigationConnection(
            { db: lookup, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          ),
        ),
      ]);
      await waiters(2);
      return { looking, admitting };
    }).then(async (pending) => ({
      found: (await pending.looking)[0],
      admitted: (await pending.admitting)[0],
    }));
    expect(barrier2.found).toMatchObject({
      status: "fulfilled",
      value: { ledgerPartyId: sibling.party.id },
    });
    expect(barrier2.admitted).toMatchObject({ status: "fulfilled" });

    // Unconstrained concurrent runs across repeated races.
    for (let i = 0; i < 4; i++) {
      const mail = await seedSiblingMailboxMail();
      const [found, admitted] = await Promise.allSettled([
        withTransactionDatabase(ctx.db, (lookup) =>
          currentInvestigationConnection(
            { db: lookup, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          ),
        ),
        admitMailImport(ctx.db, {
          ledgerPartyId: siblingPartyId,
          userId: siblingUserId,
          mailboxId: siblingMailbox.mailboxId,
          messageIds: [mail.id],
          automatic: true,
        }),
      ]);
      expect(found).toMatchObject({
        status: "fulfilled",
        value: { ledgerPartyId: sibling.party.id },
      });
      expect(admitted).toMatchObject({ status: "fulfilled" });
    }
  });

  it("completes receipt-repair lookup + mail import admission racing a concurrent receipt lookup without deadlocking", async () => {
    const { own, sibling, siblingMailbox } = await seedLookup(lowId, highId);
    const ownPartyId = parseEntityId("ledgerParty", own.party.id);
    const waiters = (count: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await getDb(ctx.db).execute<{ count: number }>(sql`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`);
          expect(rows[0]?.count).toBe(count);
        },
        { timeout: 1_500, interval: 20 },
      );

    let markFirstReady!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      markFirstReady = resolve;
    });
    let releaseFirst!: () => void;
    const firstCanAdmit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // Receipt repair looks up the connection and then calls admitMailImport in
    // the same transaction. Locking LedgerParty FOR SHARE in that lookup allowed
    // a second lookup to also hold FOR SHARE while waiting on AppSettings,
    // causing admitMailImport's FOR NO KEY UPDATE upgrade to deadlock. This
    // caller asks for "no key update" up front, which prevents the cycle.
    const repairTx = Promise.allSettled([
      withTransactionDatabase(ctx.db, async (tx) => {
        const connection = await currentInvestigationConnection(
          { db: tx, userId: ctx.actor.userId },
          siblingMailbox,
          "no key update",
        );
        markFirstReady();
        await firstCanAdmit;
        const admitted = await admitMailImport(tx, {
          ledgerPartyId: ownPartyId,
          userId: ctx.actor.userId,
          mailboxId: own.mail.mailboxId,
          messageIds: [own.mail.id],
        });
        return { connection, admitted };
      }),
    ]);

    await firstReady;
    const concurrentLookup = Promise.allSettled([
      withTransactionDatabase(ctx.db, (lookup) =>
        currentInvestigationConnection(
          { db: lookup, userId: ctx.actor.userId },
          siblingMailbox,
          true,
        ),
      ),
    ]);
    await waiters(1);
    releaseFirst();

    const [[repairResult], [lookupResult]] = await Promise.all([
      repairTx,
      concurrentLookup,
    ]);
    if (repairResult?.status === "rejected") throw repairResult.reason;
    if (lookupResult?.status === "rejected") throw lookupResult.reason;
    expect(repairResult).toMatchObject({
      status: "fulfilled",
      value: {
        connection: { ledgerPartyId: sibling.party.id },
        admitted: [expect.objectContaining({ created: true })],
      },
    });
    expect(lookupResult).toMatchObject({
      status: "fulfilled",
      value: { ledgerPartyId: sibling.party.id },
    });
  });

  /**
   * A running receipt-repair Mail Run for the caller, whose acquired original
   * sits in the owner's shared mailbox, and a discovery Run for that mailbox.
   */
  const seedReceiptRepair = async (
    callerId: LedgerPartyId,
    ownerId: LedgerPartyId,
  ) => {
    const { own, sibling, siblingMailbox } = await seedLookup(
      callerId,
      ownerId,
    );
    const { mailboxId, connectionId } = siblingMailbox;
    const root = { kind: "order" as const, value: "SYN-1001" };
    const db = getDb(ctx.db);
    const parcel = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic parcel",
      purpose: "incoming",
      orderId: root.value,
    });
    const target = {
      entity: "shipment" as const,
      id: parseShortcodeFor("shipment", parcel.shortcode),
    };
    const actor = {
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic importer",
      actorEmail: "import@example.test",
    };
    const generation = crypto.randomUUID();
    const parent = await insertWithShortcode(ctx.db, "run", {
      ...actor,
      purpose: "purchase_repair",
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: callerId,
      actorLedgerPartyShortcode: own.party.shortcode,
      agentSessionId: `synthetic-repair:${generation}`,
      dispatchEventId: generation,
      status: "running",
      trigger: "manual",
      input: {
        kind: "purchase_repair",
        targetKind: "investigation",
        mode: "repair",
        investigation: { target, intent: "find_purchase" },
        initialUrl: null,
        allowedOrigins: [],
      },
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const grant = await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const checksum = "c".repeat(64);
    const messageId = "synthetic-repair-original";
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: ownerId,
      mailboxId,
      messageId,
      rawChecksum: checksum,
      sender: "orders@retailer.example.com",
      subject: "Synthetic order confirmation",
      receivedAt: new Date(),
      content: {
        bodyText: `Order # ${root.value}`,
        bodyHtml: null,
        snippet: null,
      },
    });
    await updateEmailStateWhere(
      ctx.db,
      { classification: "related" },
      eq(emailTable.orderMailId, original.id),
    );
    const scope = await readInvestigationTarget(
      ctx.db,
      { userId: ctx.actor.userId, ledgerPartyId: callerId },
      target,
    );
    const readEmailRow = async () => {
      const [row] = await db
        .select()
        .from(emailTable)
        .where(eq(emailTable.orderMailId, original.id));
      return row!;
    };
    const candidate = "mail_" + "4".repeat(32);
    await insertOperation(db, {
      runId: parent.id,
      operationId: candidate,
      kind: INVESTIGATION_GMAIL_CANDIDATE,
      state: "completed",
      inputFingerprint: checksum,
      result: {
        anchor: { ...root, senderDomains: ["example.com"] },
        root,
        mailboxId,
        messageId,
        connectionId,
        checksum,
        generation,
        acquired: {
          emailId: original.emailId,
          shortcode: (await readEmailRow()).shortcode,
          orderMailId: original.id,
          contentObjectKey: original.contentObjectKey,
          ledgerPartyId: ownerId,
          actorUserId: ctx.actor.userId,
          purchaseShortcode: null,
          senderDomain: scope.senderDomain,
          targetRevision: await sha256Hex(JSON.stringify(scope)),
        },
      },
    });
    const [admitted] = await admitMailImport(ctx.db, {
      parentRunId: parent.id,
      userId: ctx.actor.userId,
      ledgerPartyId: callerId,
      messageIds: [original.id],
      expectedChecksums: [{ orderMailId: original.id, checksum }],
      memberRequested: true,
      receiptRepair: { candidate, generation, grantId: grant!.id },
    });
    const child = admitted!.row;
    const evidenceVersion = "synthetic-evidence";
    await insertOperation(db, {
      runId: child.id,
      operationId: "synthetic-claim",
      kind: "claim_next_work",
      state: "completed",
      inputFingerprint: "synthetic-claim",
      result: { evidenceVersion, email: { mailboxId, messageId } },
    });
    const discovery = await insertWithShortcode(ctx.db, "run", {
      ...actor,
      purpose: "mail_discovery",
      ledgerPartyId: ownerId,
      actorLedgerPartyShortcode: sibling.party.shortcode,
      status: "running",
      trigger: "manual",
      input: {
        mailboxId,
        scopedQueries: [],
        executionPolicy: "classification_only",
      },
    });
    const captured = await readEmailRow();
    expect(captured).toMatchObject({
      runId: child.id,
      status: "researching",
      ledgerPartyId: ownerId,
    });
    return {
      parentId: parent.id,
      childId: child.id,
      ownerId,
      attempt: (db: Database = ctx.db) =>
        recordMailAttempt(db, child.id, {
          generation: child.dispatchEventId!,
          source: { mailboxId, messageId, checksum, evidenceVersion },
          identity: "synthetic-extraction",
          invocation: "synthetic-invocation",
          publicationPossible: true,
          stage: "primary",
          action: "admit",
        }),
      /** Discovery rereads the Email its import froze; resolves to the refusal. */
      publish: async () => {
        const declined: string[] = [];
        await publishGmailEvidence(
          ctx.db,
          {
            ledgerPartyId: ownerId,
            mailboxId,
            messageId,
            runId: discovery.id,
            executionPolicy: "classification_only",
            expected: captured,
            onDecline: (reason) => declined.push(reason),
          },
          async () => {
            throw new Error("A frozen Email cannot be published");
          },
        );
        return declined;
      },
    };
  };
  const repairOrders = [
    { order: "before", callerId: lowId, ownerId: highId },
    { order: "after", callerId: highId, ownerId: lowId },
  ];

  it.each(repairOrders)(
    "records a receipt-repair attempt while a publication holds the mailbox owner, caller $order owner",
    async ({ callerId, ownerId }) => {
      const repair = await seedReceiptRepair(callerId, ownerId);
      // Publication paused between its owner lock and its lock on the captured
      // Run. The attempt already holds that Run, so waiting here is the cycle.
      const recorded = await withTransaction(ctx.db, async (publication) => {
        await publication
          .select({ id: ledgerParty.id })
          .from(ledgerParty)
          .where(eq(ledgerParty.id, repair.ownerId))
          .for("share");
        return withTransactionDatabase(ctx.db, async (tx) => {
          await getDb(tx).execute(
            sql`SELECT set_config('lock_timeout', '500', true)`,
          );
          return repair.attempt(tx);
        });
      });
      expect(recorded).toEqual({ kind: "admitted" });
    },
  );

  it.each(
    repairOrders.flatMap((parties) => [
      { ...parties, first: "attempt" as const },
      { ...parties, first: "publication" as const },
    ]),
  )(
    "completes a receipt-repair attempt racing publication of its Email, $first first, caller $order owner",
    async ({ callerId, ownerId, first }) => {
      const repair = await seedReceiptRepair(callerId, ownerId);
      // The attempt locks the child Run, then the parent Run, then the members;
      // publication locks the owner, then the child Run. Holding the parent
      // stops the attempt between the two; holding the child stops publication
      // there and queues the attempt behind it.
      const { attempting, publishing } = await withTransaction(
        ctx.db,
        async (gate) => {
          await gate
            .select({ id: runTable.id })
            .from(runTable)
            .where(
              eq(
                runTable.id,
                first === "attempt" ? repair.parentId : repair.childId,
              ),
            )
            .for("no key update");
          if (first === "attempt") {
            const attempting = Promise.allSettled([repair.attempt()]);
            await waiters(1);
            const publishing = Promise.allSettled([repair.publish()]);
            await waiters(2);
            return { attempting, publishing };
          }
          const publishing = Promise.allSettled([repair.publish()]);
          await waiters(1);
          const attempting = Promise.allSettled([repair.attempt()]);
          await waiters(2);
          return { attempting, publishing };
        },
      ).then(async (pending) => ({
        attempting: (await pending.attempting)[0],
        publishing: (await pending.publishing)[0],
      }));
      expect(attempting).toEqual({
        status: "fulfilled",
        value: { kind: "admitted" },
      });
      expect(publishing).toEqual({ status: "fulfilled", value: ["frozen"] });
    },
  );

  it("refuses to upgrade held lookup locks, and reuses stronger ones", async () => {
    const { sibling, siblingMailbox } = await seedLookup(lowId, highId);
    const find = (tx: Database, lock: true | "no key update") =>
      findInvestigationConnection(
        { db: tx, userId: ctx.actor.userId },
        siblingMailbox,
        lock,
      );
    const refusal =
      "Cannot upgrade held investigation party locks from share to no key update";
    const found = { ledgerPartyId: sibling.party.id };

    await withTransactionDatabase(ctx.db, async (tx) => {
      expect(await find(tx, true)).toMatchObject(found);
      await expect(find(tx, "no key update")).rejects.toThrow(refusal);
      // A nested savepoint inherits the outer share locks.
      await expect(
        withTransactionDatabase(tx, (inner) => find(inner, "no key update")),
      ).rejects.toThrow(refusal);
    });
    // Released savepoints pass their locks, and their strength, outwards.
    await withTransactionDatabase(ctx.db, async (tx) => {
      await withTransactionDatabase(tx, (inner) => find(inner, true));
      await expect(find(tx, "no key update")).rejects.toThrow(refusal);
    });
    await withTransactionDatabase(ctx.db, async (tx) => {
      await withTransactionDatabase(tx, (inner) =>
        find(inner, "no key update"),
      );
      expect(await find(tx, true)).toMatchObject(found);
      expect(await find(tx, "no key update")).toMatchObject(found);
    });
  });

  it("completes setHouseholdReceiptLookup racing automatic mail import admission without deadlocking", async () => {
    const { sibling, siblingMailbox } = await seedLookup(lowId, highId);
    const siblingPartyId = parseEntityId("ledgerParty", sibling.party.id);
    const siblingOwner = {
      userId: siblingUserId,
      ledgerPartyId: siblingPartyId,
    };
    await setMailImport(ctx.db, {
      mailboxId: siblingMailbox.mailboxId,
      enabled: true,
    });
    const seedSiblingMailboxMail = async () => {
      const mail = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: siblingPartyId,
        mailboxId: siblingMailbox.mailboxId,
        messageId: crypto.randomUUID(),
        rawChecksum: "f".repeat(63) + Math.floor(Math.random() * 10),
        sender: "orders@retailer.example.test",
        subject: "Synthetic receipt toggle race",
        receivedAt: new Date(),
        content: {
          bodyText: "Synthetic order total $18.00",
          bodyHtml: null,
          snippet: null,
        },
      });
      await updateEmailStateWhere(
        ctx.db,
        { classification: "related" },
        eq(emailTable.orderMailId, mail.id),
      );
      return mail;
    };
    const waiters = (count: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await getDb(ctx.db).execute<{ count: number }>(sql`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`);
          expect(rows[0]?.count).toBe(count);
        },
        { timeout: 1_500, interval: 20 },
      );

    // Barrier 1: holding AppSettings first queues setHouseholdReceiptLookup on
    // AppSettings while holding LedgerParty; an inverted toggle (AppSettings ->
    // LedgerParty) would deadlock against admission (LedgerParty -> AppSettings).
    const mail1 = await seedSiblingMailboxMail();
    const barrier1 = await withTransaction(ctx.db, async (tx) => {
      await tx
        .select({ id: appSettings.id })
        .from(appSettings)
        .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID))
        .for("update");
      const toggling = Promise.allSettled([
        setHouseholdReceiptLookup(
          ctx.db,
          { mailboxId: siblingMailbox.mailboxId, enabled: false },
          siblingOwner,
        ),
      ]);
      await waiters(1);
      const admitting = Promise.allSettled([
        admitMailImport(ctx.db, {
          ledgerPartyId: siblingPartyId,
          userId: siblingUserId,
          mailboxId: siblingMailbox.mailboxId,
          messageIds: [mail1.id],
          automatic: true,
        }),
      ]);
      await waiters(2);
      return { toggling, admitting };
    }).then(async (pending) => ({
      toggled: (await pending.toggling)[0],
      admitted: (await pending.admitting)[0],
    }));
    expect(barrier1.toggled).toMatchObject({ status: "fulfilled" });
    expect(barrier1.admitted).toMatchObject({ status: "fulfilled" });

    // Barrier 2: holding LedgerParty first queues admission ahead of toggle;
    // an inverted toggle would hold AppSettings while waiting on LedgerParty.
    const mail2 = await seedSiblingMailboxMail();
    const barrier2 = await withTransaction(ctx.db, async (tx) => {
      await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(eq(ledgerParty.id, siblingPartyId))
        .for("update");
      const admitting = Promise.allSettled([
        admitMailImport(ctx.db, {
          ledgerPartyId: siblingPartyId,
          userId: siblingUserId,
          mailboxId: siblingMailbox.mailboxId,
          messageIds: [mail2.id],
          automatic: true,
        }),
      ]);
      await waiters(1);
      const toggling = Promise.allSettled([
        setHouseholdReceiptLookup(
          ctx.db,
          { mailboxId: siblingMailbox.mailboxId, enabled: true },
          siblingOwner,
        ),
      ]);
      await waiters(2);
      return { toggling, admitting };
    }).then(async (pending) => ({
      toggled: (await pending.toggling)[0],
      admitted: (await pending.admitting)[0],
    }));
    expect(barrier2.toggled).toMatchObject({ status: "fulfilled" });
    expect(barrier2.admitted).toMatchObject({ status: "fulfilled" });

    // Unconstrained repeated races.
    for (let i = 0; i < 4; i++) {
      const mail = await seedSiblingMailboxMail();
      const [toggled, admitted] = await Promise.allSettled([
        setHouseholdReceiptLookup(
          ctx.db,
          { mailboxId: siblingMailbox.mailboxId, enabled: i % 2 === 0 },
          siblingOwner,
        ),
        admitMailImport(ctx.db, {
          ledgerPartyId: siblingPartyId,
          userId: siblingUserId,
          mailboxId: siblingMailbox.mailboxId,
          messageIds: [mail.id],
          automatic: true,
        }),
      ]);
      expect(toggled).toMatchObject({ status: "fulfilled" });
      expect(admitted).toMatchObject({ status: "fulfilled" });
    }
  });

  it("reuses outer held parties across nested savepoints without locking a newly inserted member after AppSettings", async () => {
    const { sibling, siblingMailbox } = await seedLookup(lowId, highId);
    const lateUserId = testUserId("synthetic-late-member");
    const latePartyId = parseEntityId(
      "ledgerParty",
      "55555555-5555-4555-8555-555555555555",
    );
    const lateConnectionId = crypto.randomUUID();
    const lateMailbox = {
      mailboxId: "synthetic-late-member",
      connectionId: lateConnectionId,
      anchor: { kind: "tracking" as const, value: "1Z1234567891234567" },
    };

    const result = await withTransactionDatabase(ctx.db, async (outerTx) => {
      const outer = await findInvestigationConnection(
        { db: outerTx, userId: ctx.actor.userId },
        siblingMailbox,
        true,
      );

      // Insert a brand-new member outside outerTx after outerTx already locked
      // all live members and AppSettings.
      await getDb(ctx.db).insert(user).values({
        id: lateUserId,
        name: "Synthetic late member",
        email: "late-member@example.test",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await insertWithShortcode(ctx.db, "ledgerParty", {
        id: latePartyId,
        name: "Synthetic late member",
        kind: "member",
        userId: lateUserId,
      });
      await getDb(ctx.db).insert(account).values({
        id: lateConnectionId,
        accountId: lateMailbox.mailboxId,
        providerId: "google",
        userId: lateUserId,
        scope: GMAIL_READONLY_SCOPE,
        updatedAt: new Date(),
      });

      // Hold FOR UPDATE on the newly inserted member in a separate transaction
      // while the nested savepoint runs. If the nested savepoint tried to
      // re-lock LedgerParty (either via lockInvestigationParties or
      // receiptLookupConnections), it would block on this lock and fail.
      let holderLocked!: () => void;
      const holderReady = new Promise<void>((resolve) => {
        holderLocked = resolve;
      });
      let releaseHolder!: () => void;
      const holderDone = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      const holder = withTransaction(ctx.db, async (tx) => {
        await tx
          .select({ id: ledgerParty.id })
          .from(ledgerParty)
          .where(eq(ledgerParty.id, latePartyId))
          .for("update");
        holderLocked();
        await holderDone;
      });
      await holderReady;

      try {
        const inner = await withTransactionDatabase(
          outerTx,
          async (innerTx) => {
            await getDb(innerTx).execute(
              sql`SELECT set_config('lock_timeout', '500', true)`,
            );
            const reused = await findInvestigationConnection(
              { db: innerTx, userId: ctx.actor.userId },
              siblingMailbox,
              true,
            );
            const late = await findInvestigationConnection(
              { db: innerTx, userId: ctx.actor.userId },
              lateMailbox,
              true,
            );
            return { reused, late };
          },
        );
        return { outer, ...inner };
      } finally {
        releaseHolder();
        await holder;
      }
    });

    expect(result.outer?.ledgerPartyId).toBe(sibling.party.id);
    expect(result.reused?.ledgerPartyId).toBe(sibling.party.id);
    expect(result.late).toBeNull();

    // Verify savepoint rollback does not leak held parties to the outer tx:
    // if a savepoint acquires locks and rolls back, the outer tx re-locks fresh.
    const postRollbackUserId = testUserId("synthetic-post-rollback-member");
    const postRollbackPartyId = parseEntityId(
      "ledgerParty",
      "66666666-6666-4666-8666-666666666666",
    );
    const postRollbackConnectionId = crypto.randomUUID();
    const postRollbackMailbox = {
      mailboxId: "synthetic-post-rollback",
      connectionId: postRollbackConnectionId,
      anchor: { kind: "tracking" as const, value: "1Z1234567891234567" },
    };

    const afterRollback = await withTransactionDatabase(
      ctx.db,
      async (outerTx) => {
        await expect(
          withTransactionDatabase(outerTx, async (innerTx) => {
            await findInvestigationConnection(
              { db: innerTx, userId: ctx.actor.userId },
              siblingMailbox,
              true,
            );
            throw new Error("rollback inner savepoint");
          }),
        ).rejects.toThrow("rollback inner savepoint");

        await getDb(ctx.db).insert(user).values({
          id: postRollbackUserId,
          name: "Synthetic post-rollback member",
          email: "post-rollback@example.test",
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await insertWithShortcode(ctx.db, "ledgerParty", {
          id: postRollbackPartyId,
          name: "Synthetic post-rollback member",
          kind: "member",
          userId: postRollbackUserId,
        });
        await getDb(ctx.db).insert(account).values({
          id: postRollbackConnectionId,
          accountId: postRollbackMailbox.mailboxId,
          providerId: "google",
          userId: postRollbackUserId,
          scope: GMAIL_READONLY_SCOPE,
          updatedAt: new Date(),
        });
        await setHouseholdReceiptLookup(
          ctx.db,
          { mailboxId: postRollbackMailbox.mailboxId, enabled: true },
          { userId: postRollbackUserId, ledgerPartyId: postRollbackPartyId },
        );

        return findInvestigationConnection(
          { db: outerTx, userId: ctx.actor.userId },
          postRollbackMailbox,
          true,
        );
      },
    );

    expect(afterRollback?.ledgerPartyId).toBe(postRollbackPartyId);
  });

  it("promotes held parties from released savepoints without locking a newly inserted member after AppSettings", async () => {
    const { sibling, siblingMailbox } = await seedLookup(lowId, highId);

    const seedLateMember = async (suffix: string, mailboxId: string) => {
      const lateUserId = testUserId(`synthetic-promoted-late-${suffix}`);
      const latePartyId = parseEntityId("ledgerParty", crypto.randomUUID());
      const lateConnectionId = crypto.randomUUID();
      await getDb(ctx.db)
        .insert(user)
        .values({
          id: lateUserId,
          name: `Synthetic promoted late ${suffix}`,
          email: `promoted-late-${suffix}@example.test`,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      await insertWithShortcode(ctx.db, "ledgerParty", {
        id: latePartyId,
        name: `Synthetic promoted late ${suffix}`,
        kind: "member",
        userId: lateUserId,
      });
      await getDb(ctx.db).insert(account).values({
        id: lateConnectionId,
        accountId: mailboxId,
        providerId: "google",
        userId: lateUserId,
        scope: GMAIL_READONLY_SCOPE,
        updatedAt: new Date(),
      });
      return {
        latePartyId,
        lateMailbox: {
          mailboxId,
          connectionId: lateConnectionId,
          anchor: { kind: "tracking" as const, value: "1Z1234567891234567" },
        },
      };
    };

    // 1-deep: child savepoint acquires locks and releases cleanly; parent
    // reuses promoted heldParties without locking a newly inserted member.
    const oneDeep = await withTransactionDatabase(ctx.db, async (outerTx) => {
      const fromChild = await withTransactionDatabase(
        outerTx,
        async (childTx) =>
          findInvestigationConnection(
            { db: childTx, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          ),
      );
      const { latePartyId, lateMailbox } = await seedLateMember(
        "one-deep",
        "synthetic-promoted-late-1",
      );
      return withLockedParty(latePartyId, async () => {
        await getDb(outerTx).execute(
          sql`SELECT set_config('lock_timeout', '500', true)`,
        );
        const reused = await findInvestigationConnection(
          { db: outerTx, userId: ctx.actor.userId },
          siblingMailbox,
          true,
        );
        const late = await findInvestigationConnection(
          { db: outerTx, userId: ctx.actor.userId },
          lateMailbox,
          true,
        );
        return { fromChild, reused, late };
      });
    });

    expect(oneDeep.fromChild?.ledgerPartyId).toBe(sibling.party.id);
    expect(oneDeep.reused?.ledgerPartyId).toBe(sibling.party.id);
    expect(oneDeep.late).toBeNull();

    // 2-deep: grandchild savepoint releases -> parent savepoint releases ->
    // grandparent reuses promoted heldParties without locking a new member.
    const twoDeep = await withTransactionDatabase(
      ctx.db,
      async (grandparentTx) => {
        const fromGrandchild = await withTransactionDatabase(
          grandparentTx,
          async (parentTx) =>
            withTransactionDatabase(parentTx, async (childTx) =>
              findInvestigationConnection(
                { db: childTx, userId: ctx.actor.userId },
                siblingMailbox,
                true,
              ),
            ),
        );
        const { latePartyId, lateMailbox } = await seedLateMember(
          "two-deep",
          "synthetic-promoted-late-2",
        );
        return withLockedParty(latePartyId, async () => {
          await getDb(grandparentTx).execute(
            sql`SELECT set_config('lock_timeout', '500', true)`,
          );
          const reused = await findInvestigationConnection(
            { db: grandparentTx, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          );
          const late = await findInvestigationConnection(
            { db: grandparentTx, userId: ctx.actor.userId },
            lateMailbox,
            true,
          );
          return { fromGrandchild, reused, late };
        });
      },
    );

    expect(twoDeep.fromGrandchild?.ledgerPartyId).toBe(sibling.party.id);
    expect(twoDeep.reused?.ledgerPartyId).toBe(sibling.party.id);
    expect(twoDeep.late).toBeNull();

    // A savepoint opened through the outer handle nests in the open child, so
    // its locks reach the outer transaction through that child.
    const throughOuter = await withTransactionDatabase(
      ctx.db,
      async (outerTx) => {
        await withTransactionDatabase(outerTx, () =>
          withTransactionDatabase(outerTx, (grandchildTx) =>
            findInvestigationConnection(
              { db: grandchildTx, userId: ctx.actor.userId },
              siblingMailbox,
              true,
            ),
          ),
        );
        const { latePartyId } = await seedLateMember(
          "through-outer",
          "synthetic-promoted-late-3",
        );
        return withLockedParty(latePartyId, async () => {
          await getDb(outerTx).execute(
            sql`SELECT set_config('lock_timeout', '500', true)`,
          );
          return findInvestigationConnection(
            { db: outerTx, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          );
        });
      },
    );
    expect(throughOuter?.ledgerPartyId).toBe(sibling.party.id);
  });

  it.each([
    {
      route: "a grandchild opened through the outer handle",
      nest: (outer: Database, lookup: (db: Database) => Promise<unknown>) =>
        withTransactionDatabase(outer, async () => {
          await withTransactionDatabase(outer, lookup);
          throw new Error("rollback child savepoint");
        }),
    },
    {
      route: "the outer handle inside an open child",
      nest: (outer: Database, lookup: (db: Database) => Promise<unknown>) =>
        withTransactionDatabase(outer, async () => {
          await lookup(outer);
          throw new Error("rollback child savepoint");
        }),
    },
    {
      route: "the outer handle inside a repository savepoint",
      nest: (outer: Database, lookup: (db: Database) => Promise<unknown>) =>
        repositorySavepoint(outer, async () => {
          await lookup(outer);
          throw new Error("rollback child savepoint");
        }),
    },
  ])(
    "locks the parties again after a rollback released locks taken by $route",
    async ({ nest }) => {
      const { sibling, siblingMailbox } = await seedLookup(lowId, highId);
      const lookup = (db: Database) =>
        findInvestigationConnection(
          { db, userId: ctx.actor.userId },
          siblingMailbox,
          true,
        );
      const found = await withTransactionDatabase(ctx.db, async (outer) => {
        await expect(nest(outer, lookup)).rejects.toThrow(
          "rollback child savepoint",
        );
        // Taking the row proves the rollback released it. A stale cache would
        // let the outer lookup finish without waiting here.
        return withLockedParty(highId, async (release) => {
          const relocking = Promise.allSettled([lookup(outer)]);
          try {
            await waiters(1);
          } finally {
            await release();
            await relocking;
          }
          return (await relocking)[0];
        });
      });
      expect(found).toMatchObject({
        status: "fulfilled",
        value: { ledgerPartyId: sibling.party.id },
      });
    },
  );

  it("rejects globally ambiguous duplicate mailboxes without locking another member's LedgerParty after AppSettings", async () => {
    const { sibling, siblingMailbox } = await seedLookup(lowId, highId);
    const siblingPartyId = parseEntityId("ledgerParty", sibling.party.id);

    const seedDuplicateMember = async (suffix: string, mailboxId: string) => {
      const dupUserId = testUserId(`synthetic-dup-mailbox-${suffix}`);
      const dupPartyId = parseEntityId("ledgerParty", crypto.randomUUID());
      await getDb(ctx.db)
        .insert(user)
        .values({
          id: dupUserId,
          name: `Synthetic duplicate mailbox ${suffix}`,
          email: `dup-mailbox-${suffix}@example.test`,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      await insertWithShortcode(ctx.db, "ledgerParty", {
        id: dupPartyId,
        name: `Synthetic duplicate mailbox ${suffix}`,
        kind: "member",
        userId: dupUserId,
      });
      await getDb(ctx.db).insert(account).values({
        id: crypto.randomUUID(),
        accountId: mailboxId,
        providerId: "google",
        userId: dupUserId,
        scope: GMAIL_READONLY_SCOPE,
        updatedAt: new Date(),
      });
      return { dupUserId, dupPartyId };
    };

    // Case 1: findInvestigationConnection(..., true) rejects a late-connected
    // member with a duplicate account row for the SAME mailboxId without
    // locking the late member's LedgerParty after AppSettings.
    const lateLookup = await withTransactionDatabase(
      ctx.db,
      async (outerTx) => {
        const beforeDuplicate = await findInvestigationConnection(
          { db: outerTx, userId: ctx.actor.userId },
          siblingMailbox,
          true,
        );
        const { dupPartyId } = await seedDuplicateMember(
          "late-investigation",
          siblingMailbox.mailboxId,
        );
        const afterDuplicate = await withLockedParty(dupPartyId, async () => {
          await getDb(outerTx).execute(
            sql`SELECT set_config('lock_timeout', '500', true)`,
          );
          return findInvestigationConnection(
            { db: outerTx, userId: ctx.actor.userId },
            siblingMailbox,
            true,
          );
        });
        return { beforeDuplicate, afterDuplicate, dupPartyId };
      },
    );

    expect(lateLookup.beforeDuplicate?.ledgerPartyId).toBe(sibling.party.id);
    expect(lateLookup.afterDuplicate).toBeNull();

    // Case 2: setHouseholdReceiptLookup rejects the ambiguous mailbox cleanly
    // while another transaction holds FOR UPDATE on the duplicate member's
    // LedgerParty row (proving no LedgerParty lock is taken after AppSettings).
    await withLockedParty(lateLookup.dupPartyId, async () => {
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await getDb(tx).execute(
            sql`SELECT set_config('lock_timeout', '500', true)`,
          );
          await setHouseholdReceiptLookup(
            tx,
            { mailboxId: siblingMailbox.mailboxId, enabled: false },
            { userId: siblingUserId, ledgerPartyId: siblingPartyId },
          );
        }),
      ).rejects.toThrow(/not connected to this member/u);
    });
  });

  it.each([
    { whose: "another member's", classification: "uncertain" as const },
    { whose: "the caller's own", classification: "unrelated" as const },
  ])(
    "refuses $whose Email that becomes $classification while the import waits for its lock",
    async ({ whose, classification }) => {
      const own = await seed();
      const sibling = await seedSibling();
      const target = whose === "the caller's own" ? own : sibling;
      const launch = vi.fn(startMailImport);
      const { loser } = await raceUniqueInsert(ctx, {
        winner: ({ releaseSignal, markWinnerReady }) =>
          withTransaction(ctx.db, async (tx) => {
            await tx
              .update(emailTable)
              .set({ classification })
              .where(eq(emailTable.orderMailId, target.mail.id));
            markWinnerReady();
            await releaseSignal;
          }),
        loser: () =>
          startEmailImport(
            ctx.db,
            { items: [own.item, sibling.item] },
            ctx.actor,
            { launch },
          ).catch((error: unknown) => error),
      });
      expect(loser).toMatchObject({
        reason: "MAIL_REQUEST_REFUSED",
        message: `${target.item.id} needs a relevance resolution before importing.`,
      });
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it("lets only the owner import an uncertain Email", async () => {
    const own = await seed();
    const sibling = await seedSibling();
    await getDb(ctx.db).update(emailTable).set({ classification: "uncertain" });
    const port = await launcher(own.party.id);
    await expect(
      startEmailImport(
        ctx.db,
        { items: [own.item, sibling.item] },
        ctx.actor,
        port,
      ),
    ).rejects.toMatchObject({ reason: "MAIL_REQUEST_REFUSED" });
    expect(port.launch).not.toHaveBeenCalled();
    await startEmailImport(ctx.db, { items: [own.item] }, ctx.actor, port);
    expect(port.launch).toHaveBeenCalledTimes(1);
  });

  it("starts no Run for one owner when another owner's Email is held", async () => {
    const own = await seed();
    const sibling = await seedSibling();
    const holder = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      ledgerPartyId: parseEntityId("ledgerParty", sibling.party.id),
      actorLedgerPartyShortcode: sibling.party.shortcode,
      actorUserId: siblingUserId,
      actorName: "Synthetic sibling",
      actorEmail: "import-sibling@example.test",
      status: "running",
      trigger: "discovery",
      cause: "source_discovered",
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId: holder.id, status: "researching" })
      .where(eq(emailTable.orderMailId, sibling.mail.id));
    await expect(
      startEmailImport(ctx.db, { items: [own.item, sibling.item] }, ctx.actor),
    ).rejects.toThrow(/already holds/u);
    expect(
      await getDb(ctx.db).select({ id: runTable.id }).from(runTable),
    ).toEqual([{ id: holder.id }]);
  });

  it("refuses a caller that is not a household member acting directly", async () => {
    const sibling = await seedSibling();
    const port = await launcher(sibling.party.id);
    const as = (actor: Partial<typeof ctx.actor>) =>
      startEmailImport(
        ctx.db,
        { items: [sibling.item] },
        { ...ctx.actor, ...actor },
        port,
      );
    // The caller's login has no member party yet.
    await expect(as({})).rejects.toThrow(/requires a household member/u);
    await seed();
    for (const actor of [
      { runId: port.row.id },
      { agentId: "pi:synthetic" },
      { agentId: "member-pi:synthetic" },
      { channel: "system" as const },
      { oauthClientId: "synthetic", agentId: "member-session:other" },
    ])
      await expect(as(actor)).rejects.toThrow(/directly|member's own session/u);
    expect(port.launch).not.toHaveBeenCalled();
    await as({});
    expect(port.launch).toHaveBeenCalledTimes(1);
  });

  it("refuses a stale checksum, a party without a login, an excluded or unrelated Email or a duplicate before any launch", async () => {
    const own = await seed();
    const foreign = await seed(false);
    const sibling = await seedSibling();
    const port = await launcher(own.party.id);
    const run = (items: (typeof own.item)[]) =>
      startEmailImport(ctx.db, { items }, ctx.actor, port);
    await expect(
      run([{ ...own.item, expectedChecksum: "0".repeat(64) }]),
    ).rejects.toThrow(/changed/u);
    await expect(run([own.item, foreign.item])).rejects.toThrow(/not found/u);
    await expect(
      run([own.item, { ...sibling.item, expectedChecksum: "0".repeat(64) }]),
    ).rejects.toThrow(/changed/u);
    for (const state of [
      { status: "excluded" as const },
      { status: "pending" as const, classification: "unrelated" as const },
    ]) {
      await getDb(ctx.db)
        .update(emailTable)
        .set(state)
        .where(eq(emailTable.orderMailId, sibling.mail.id));
      await expect(run([own.item, sibling.item])).rejects.toThrow(
        /relevance resolution/u,
      );
    }
    await expect(run([own.item, own.item])).rejects.toThrow(/more than once/u);
    expect(port.launch).not.toHaveBeenCalled();
  });

  it("gives an Email new attempts when its member imports it, never by itself", async () => {
    const { party, mail, item } = await seed();
    const source = {
      ledgerPartyId: parseEntityId("ledgerParty", party.id),
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
      checksum: mail.rawChecksum,
    };
    const budget = () => readMailAttemptBudget(ctx.db, source);
    const held = async () => {
      const [row] = await getDb(ctx.db)
        .select({ runId: emailTable.runId, status: emailTable.status })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, mail.id));
      expect(row!.status).toBe("researching");
      return parseEntityId("run", row!.runId!);
    };
    const spend = async (runId: RunId, identity: string, pending = false) =>
      insertOperation(getDb(ctx.db), {
        runId,
        operationId: `synthetic-attempt:${identity}`,
        kind: "mail_extraction_attempt",
        inputFingerprint: await sha256Hex(identity),
        state: "completed",
        result: {
          source: {
            mailboxId: mail.mailboxId,
            messageId: mail.messageId,
            checksum: mail.rawChecksum,
            evidenceVersion: "e".repeat(64),
          },
          generation: "synthetic-generation",
          stage: pending ? "escalation" : "primary",
          action: "admit",
          identity,
          invocation: identity,
          publicationPossible: pending,
          charged: true,
          pending,
        },
      });
    const fail = (runId: RunId) =>
      markRunFailed(ctx.db, { runId, failureCode: "agent_failed" });
    await startEmailImport(ctx.db, { items: [item] }, ctx.actor);
    const first = await held();
    await spend(first, "first");
    await spend(first, "second");
    await spend(first, "uncertain", true);
    const spent = {
      primaryCharged: 2,
      escalationCharged: 1,
      hasPendingCommit: false,
    };
    expect(await budget()).toMatchObject(spent);
    await fail(first);

    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mail.mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId: mail.mailboxId, enabled: true });
    await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
    });
    const second = await held();
    expect(second).not.toBe(first);
    expect(await budget()).toMatchObject(spent);
    await fail(second);

    await startEmailImport(ctx.db, { items: [item] }, ctx.actor);
    const third = await held();
    expect(third).not.toBe(second);
    // An attempt that may have written something still waits for its replay.
    expect(await budget()).toMatchObject({ ...spent, primaryCharged: 0 });
    // The stored outcome can lag behind the new Run.
    await getDb(ctx.db)
      .update(emailTable)
      .set({
        latestOutcomeDetail: {
          outcome: "unresolved_exhausted",
          category: "invalid_extraction",
          executor: null,
          reason: "Synthetic: no attempt left",
          waitingOn: null,
          runId: null,
        },
        projectionComputedAt: new Date(),
      })
      .where(eq(emailTable.orderMailId, mail.id));
    expect(await claimMailImportWork(ctx.db, third)).toMatchObject({
      read: { state: { status: "researching", outcome: "importing" } },
    });

    // A second press joins that Run and frees nothing.
    await spend(third, "third");
    await startEmailImport(ctx.db, { items: [item] }, ctx.actor);
    expect(await held()).toBe(third);
    expect(await budget()).toMatchObject({ primaryCharged: 1 });
  });

  it("passes a selection to one shared launcher instead of splitting it", async () => {
    const a = await seed();
    const b = await seed(true, a.party);
    const port = await launcher(a.party.id);
    expect(
      await startEmailImport(
        ctx.db,
        { items: [a.item, b.item] },
        ctx.actor,
        port,
      ),
    ).toEqual({ runIds: [port.row.shortcode] });
    expect(port.launch).toHaveBeenCalledTimes(1);
    expect(port.launch.mock.calls[0]?.[1].messageIds).toEqual([
      a.mail.id,
      b.mail.id,
    ]);
  });
});
