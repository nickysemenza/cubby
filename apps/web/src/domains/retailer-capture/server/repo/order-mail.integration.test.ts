import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/schema";

import { offeredMails } from "./order-mail";

const DAY = "2026-02-03";
const ORDERS = 60;
const OTHER_MAILS = 40;

const ctx = withTestDb();

it("reads a store's orders once, not for every mail near the purchase", async () => {
  const { db, actor } = ctx;
  const party = await insert(db, "ledgerParty", {
    kind: "member",
    userId: actor.userId,
    name: "Synthetic member",
  });
  const vendor = await insert(db, "vendor", {
    name: "Synthetic ceramics",
    website: "https://store.example",
  });
  const order = (orderId: string | null, deletedAt: Date | null = null) =>
    insert(db, "purchase", {
      vendorId: vendor.id,
      date: DAY,
      purchaserOverrideId: party.id,
      orderId,
      deletedAt,
    });
  const target = await order(null);
  await order("TEST-GONE", new Date());
  for (let at = 0; at < ORDERS; at++) await order(`Order no: #test-${at}`);

  const receive = async (
    messageId: string,
    orderKeys: string[] | null,
    { sender = "orders@store.example", stale = false } = {},
  ) => {
    const rawChecksum = messageId.padEnd(64, "0");
    const mail = await syntheticRetainedMail(db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      mailboxId: "synthetic-mailbox",
      messageId,
      sender,
      subject: messageId,
      receivedAt: new Date(`${DAY}T20:00:00Z`),
      rawChecksum,
      content: {
        bodyText: "Synthetic receipt",
        bodyHtml: null,
        snippet: null,
        headers: { from: sender },
      },
    });
    await repositoryQueries(db)
      .update(email)
      .set({
        classification: "related",
        status: "unsettled",
        orderKeys,
        mailKeysChecksum: stale ? "stale" : rawChecksum,
      })
      .where(eq(email.id, mail.emailId));
  };
  await receive("names-no-order", []);
  await receive("names-an-unknown-order", ["TEST-NEW"]);
  await receive("names-a-deleted-order", ["TEST-GONE"]);
  await receive("names-another-order", ["TEST-7"]);
  await receive("names-another-order-too", ["TEST-NEW", "TEST-7"]);
  await receive("was-never-read", null);
  await receive("was-read-before-it-changed", ["TEST-NEW"], { stale: true });
  await receive("from-a-dotted-domain", [], {
    sender: "Store <orders@store.example.>",
  });
  for (let at = 0; at < OTHER_MAILS; at++)
    await receive(`elsewhere-${at}`, [], { sender: "news@other.example" });

  const run = await insert(db, "run", {
    purpose: "purchase_repair",
    coordinatorModel: coordinatorModelFor("purchase_repair"),
    status: "running",
    trigger: "manual",
    actorName: party.name,
    actorEmail: "member@example.test",
    actorLedgerPartyShortcode: party.shortcode,
    actorLedgerPartyName: party.name,
    actorLedgerPartyKind: party.kind,
    actorUserId: actor.userId,
    ledgerPartyId: party.id,
    input: {
      kind: "purchase_repair",
      mode: "repair",
      purchaseId: target.id,
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      initialUrl: "https://store.example/orders",
      allowedOrigins: ["store.example"],
    },
  });
  const member = { userId: actor.userId, ledgerPartyId: party.id };

  // Postgres's own count of the rows and index entries read, whatever the plan.
  const { offered, read } = await repositoryTransactionDatabase(
    db,
    async (tx) => {
      const purchasesRead = async () => {
        const { rows } = await repositoryQueries(tx).execute<{ read: number }>(
          sql`SELECT sum(pg_stat_get_xact_tuples_returned(oid))::int AS read FROM (
          SELECT '"Purchase"'::regclass::oid AS oid
          UNION ALL
          SELECT indexrelid FROM pg_index WHERE indrelid = '"Purchase"'::regclass
        ) relation`,
        );
        return rows[0]!.read;
      };
      // So that only a whole read of the store's orders counts as one.
      await repositoryQueries(tx).execute(sql`SET LOCAL enable_seqscan = off`);
      const before = await purchasesRead();
      const mails = await offeredMails(tx, { member, run }, target.id);
      return { offered: mails, read: (await purchasesRead()) - before };
    },
  );
  expect(new Set(offered.map(({ subject }) => subject))).toEqual(
    new Set([
      "names-no-order",
      "names-an-unknown-order",
      "names-a-deleted-order",
      "from-a-dotted-domain",
    ]),
  );
  expect(read).toBeGreaterThanOrEqual(ORDERS);
  expect(read).toBeLessThan(ORDERS * 10);

  // Two stores on one domain, the second spelled so that only a comparison of
  // every website finds it, which a sender on such a domain asks for.
  await insert(db, "vendor", {
    name: "Synthetic lookalike",
    website: "https://store\u3002example",
  });
  await receive("elsewhere-unicode", [], {
    sender: "news@xn--bcher-kva.example",
  });
  expect(await offeredMails(db, { member, run }, target.id)).toEqual([]);
});
