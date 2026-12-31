import { runShortcode } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { syntheticEmailPurchaseLinkFixture } from "~/domains/email/server/repo/email-purchase-links.fixtures";
import { reconcileEmails } from "~/domains/email/server/repo/reconcile-email";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { vendorMailSearchReport } from "~/domains/vendor/server/repo/report-vendor";
import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { account, user } from "~/server/db/auth.schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  mailboxCursor,
  mailboxMessage,
  vendor as vendorTable,
} from "~/server/db/schema";

import { readMailCoverage } from "./mail-coverage";
import { vendorSearchTerms } from "./vendor-identity";
import { vendorMailQueries } from "./vendor-mail-scope";
import { readVendorMailSearch } from "./vendor-mail-search";

const MAILBOX = "synthetic-mailbox";
const OTHER_MAILBOX = "synthetic-other-mailbox";

describe("Vendor mail search", () => {
  const ctx = withTestDb();

  async function household() {
    const db = getDb(ctx.db);
    const f = await syntheticEmailPurchaseLinkFixture(ctx);
    const otherUser = testUserId("vendor-mail-search-other");
    await db.insert(user).values({
      id: otherUser,
      name: "Synthetic Other",
      email: "vendor-search-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const other = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Other",
      kind: "member",
      userId: otherUser,
    });
    await db.insert(account).values(
      [
        { userId: ctx.actor.userId, accountId: MAILBOX },
        { userId: otherUser, accountId: OTHER_MAILBOX },
      ].map((row) => ({
        ...row,
        id: `${row.accountId}-google`,
        providerId: "google",
        accessToken: "synthetic",
        refreshToken: "synthetic",
      })),
    );
    return { ...f, other };
  }

  it("agrees with Mail coverage for each mailbox while reading one Vendor", async () => {
    const db = getDb(ctx.db);
    const f = await household();
    const identity = {
      website: "https://shop.example",
      orderEmailSenders: ["orders@fixture-relay.example"],
    };
    await db
      .update(vendorTable)
      .set(identity)
      .where(eq(vendorTable.id, f.vendor.id));
    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: f.event.id,
        purchaseId: f.purchase.id,
        decision: "linked",
        evidenceChecksum: f.checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
      },
      "automatic",
    );
    const mail = (
      messageId: string,
      sender: string,
      extra: Partial<Parameters<typeof retainedMailFixture>[1]> = {},
    ) =>
      retainedMailFixture(ctx.db, {
        ledgerPartyId: f.party.id,
        mailboxId: MAILBOX,
        messageId,
        checksum: messageId.padEnd(64, "0"),
        sender,
        ...extra,
      });
    await mail("subdomain", "Shop <orders@mail.shop.example>");
    await mail("address", "orders@fixture-relay.example");
    await mail("attributed", "orders@elsewhere.example", {
      vendorId: f.vendor.id,
    });
    // Contains the domain's text without being that domain.
    await mail("lookalike", "orders@notshop.example");
    await mail("lookalike-host", "orders@shop.example.attacker.test");
    await mail("other-member", "orders@shop.example", {
      ledgerPartyId: f.other.id,
      mailboxId: OTHER_MAILBOX,
    });
    await db.insert(mailboxMessage).values(
      ["orders@shop.example", "orders@notshop.example"].map(
        (senderAddress, index) => ({
          ledgerPartyId: f.party.id,
          mailboxId: MAILBOX,
          messageId: `compact-${index}`,
          senderAddress,
          classification: "unrelated" as const,
        }),
      ),
    );
    const emails = await db.select({ id: email.id }).from(email);
    await reconcileEmails(
      ctx.db,
      emails.map(({ id }) => id),
    );

    const [first, second] = vendorMailQueries(
      f.vendor.id,
      vendorSearchTerms(identity),
    );
    await db.insert(mailboxCursor).values({
      ledgerPartyId: f.party.id,
      provider: "gmail",
      mailboxId: MAILBOX,
      coverage: {
        version: 1,
        baselineHistoryId: "1",
        history: { historyId: "1", pageToken: null, targetHistoryId: null },
        broad: { completed: false, pageToken: null },
        scoped: [
          {
            ...first!,
            pageToken: null,
            completed: true,
            completedAt: "2026-12-28T16:00:00Z",
            messageCount: 4,
            emailCount: 3,
          },
          { ...second!, pageToken: "next", completed: false },
          {
            key: "merchant:synthetic",
            query: "unrelated search",
            pageToken: null,
            completed: true,
          },
        ],
      },
    });
    const control = await insert(ctx.db, "run", {
      actorName: "Synthetic Other",
      actorUserId: ctx.actor.userId,
      actorEmail: "vendor-search-other@example.test",
      actorLedgerPartyShortcode: f.party.shortcode,
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      vendorId: f.vendor.id,
      ledgerPartyId: f.other.id,
      input: mailboxDiscoveryInput.parse({
        mailboxId: OTHER_MAILBOX,
        scopedQueries: [],
        controlled: { from: "2026-01-01", to: "2026-12-30" },
      }),
      progress: mailboxDiscoveryProgress.parse({
        attempt: 1,
        phase: "fetching",
      }),
    });

    const coverage = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
      { vendorId: f.vendor.shortcode },
    );
    const { result: scoped, queryCount } = await withDatabaseOperationMetrics(
      async (metrics) => ({
        result: await readVendorMailSearch(ctx.db, f.vendor.id, {
          userId: ctx.actor.userId,
          canControlOtherMembers: false,
        }),
        queryCount: metrics.queryCount,
      }),
    );
    expect(queryCount).toBeLessThanOrEqual(10);
    expect(scoped.notice).toBeNull();
    expect(scoped.mailboxes).toEqual(coverage.mailboxes);
    expect(scoped.mailboxes.map(({ canControl }) => canControl)).toEqual(
      scoped.mailboxes.map(({ isSelf }) => isSelf),
    );
    expect(scoped.rows).toHaveLength(2);
    for (const { queue, searches, ...row } of scoped.rows) {
      const page = coverage.rows.find(({ key }) => key === row.key)!;
      expect(page).toMatchObject(row);
      expect(page.queue).toMatchObject({
        state: queue.state,
        runId: queue.runId,
      });
      expect(searches).toHaveLength(page.searches.length);
      for (const [index, { emailCount, ...search }] of searches.entries()) {
        expect(page.searches[index]).toMatchObject(search);
        expect(emailCount).toBe(search.state === "complete" ? 3 : null);
      }
    }
    const own = scoped.rows.find(({ mailboxId }) => mailboxId === MAILBOX)!;
    // The linked order, both senders, the attributed Email and one compact message.
    expect(own).toMatchObject({
      scanned: 5,
      unlinkedOrderEmails: 3,
      searchesCompleted: 1,
    });
    const theirs = scoped.rows.find(
      ({ mailboxId }) => mailboxId === OTHER_MAILBOX,
    )!;
    expect(theirs.controlledRun?.id).toBe(
      runShortcode.parse(control.shortcode),
    );

    // Apple reads the same rows by name, never by provider account ID.
    const [block] = await vendorMailSearchReport(ctx.db, f.vendor.shortcode);
    if (block?.kind !== "records") throw new Error("Expected mailbox rows");
    expect(block.rows.map(({ title }) => title)).toEqual(
      scoped.mailboxes.map(({ label }) => label),
    );
    expect(JSON.stringify(block)).not.toContain(MAILBOX);
    expect(JSON.stringify(block)).toContain(control.shortcode);
  });

  it("reads no mail for a Vendor with nothing to search", async () => {
    const f = await household();
    const { result, queryCount } = await withDatabaseOperationMetrics(
      async (metrics) => ({
        result: await readVendorMailSearch(ctx.db, f.vendor.id, null),
        queryCount: metrics.queryCount,
      }),
    );
    expect(result).toEqual({
      notice: "no_search_terms",
      mailboxes: [],
      rows: [],
    });
    expect(queryCount).toBeLessThanOrEqual(2);
  });
});
