import { entitySchema } from "@cubby/schemas/entity";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import {
  BROAD_MAIL_DEFERRED_REASON,
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import {
  generateShortcode,
  SHORTCODE_PREFIX,
} from "@cubby/schemas/values/shortcode";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { historyDeferredEmailSql } from "~/domains/email/server/repo/email-sql";
import { readOrderReviewCandidates } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import {
  decision,
  email as emailTable,
  orderMail,
  orderMailEvent,
  purchase,
} from "~/server/db/schema";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import { readMailClaimContext } from "./mail-claim-context";

const planNodeSchema = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  "Index Name": z.string().optional(),
  Plans: z.array(z.unknown()).optional(),
});

function collectPlanNodes(raw: unknown) {
  const nodes: Array<z.infer<typeof planNodeSchema>> = [];
  const visit = (value: unknown) => {
    const node = planNodeSchema.parse(value);
    nodes.push(node);
    node.Plans?.forEach(visit);
  };
  const top = z
    .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: z.unknown() })) }))
    .parse(raw);
  visit(top[0]!["QUERY PLAN"][0]!.Plan);
  return nodes;
}

describe("Email thread and claim context indexed lookups", () => {
  const ctx = withTestDb();

  it("uses Email_party_thread_live_idx across order-purchase-review, discovery, and mail-claim-context without scanning Email", async () => {
    const db = getDb(ctx.db);
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mail member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendorId = await findOrCreateVendor(ctx.db, "Synthetic thread shop");

    // Seed 4,000 Email rows with realistic subjects/senders so Email heap >> thread index.
    const emailPrefix = SHORTCODE_PREFIX.email;
    await db.execute(sql`
      WITH seeded AS (
        SELECT
          gen_random_uuid() AS id,
          ${emailPrefix} || lpad(g::text, 7, '0') AS shortcode,
          g
        FROM generate_series(1, 4000) AS g
      ),
      identities AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.email}, shortcode FROM seeded
      )
      INSERT INTO "Email" (
        id, shortcode, "ledgerPartyId", provider, "mailboxId", "messageId",
        "threadId", sender, subject, checksum, status, classification,
        "receivedAt"
      )
      SELECT
        id,
        shortcode,
        ${party.id}::uuid,
        ${"gmail"},
        'syn-mailbox@example.test',
        'syn-bulk-msg-' || g::text,
        'syn-bulk-thr-' || g::text,
        'Shop ' || (g % 500)::text || ' <orders-' || (g % 500)::text || '@example.test>',
        repeat('x', 300),
        md5('chk-' || g::text) || md5('chk2-' || g::text),
        ${emailStatus.enum.completed},
        ${mailboxClassification.enum.unrelated},
        now() - ((g % 90) || ' days')::interval
      FROM seeded
    `);

    const checksumA = "a".repeat(64);
    const checksumB = "b".repeat(64);
    const [omSibling] = await db
      .insert(orderMail)
      .values({
        ledgerPartyId: party.id,
        vendorId,
        rawChecksum: checksumB,
      })
      .returning({ id: orderMail.id });

    const [linkedPurchase] = await insertEntityFixtures(
      ctx.db,
      purchase,
      "purchase",
      [
        {
          shortcode: generateShortcode("purchase"),
          vendorId,
          orderId: "SYN-ORD-77",
          date: "2026-12-01",
          statedTotal: 4200n,
        },
      ],
    );

    const targetReceivedAt = new Date("2026-12-02T12:00:00.000Z");
    const [
      targetMail,
      threadSibling,
      deletedThreadSibling,
      deferredThreadSibling,
      senderSibling,
      malformedSenderTarget,
      malformedSenderSibling,
    ] = await insertEntityFixtures(ctx.db, emailTable, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox@example.test",
        messageId: "syn-target-msg",
        threadId: "syn-target-thread",
        sender: "Synthetic Store <receipts@syn-store.example.test>",
        subject: "Your synthetic order shipped",
        checksum: checksumA,
        status: "completed",
        receivedAt: targetReceivedAt,
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox@example.test",
        messageId: "syn-thread-sibling",
        threadId: "syn-target-thread",
        sender: "Other <other@syn-store.example.test>",
        subject: "Your synthetic order confirmation",
        orderMailId: omSibling!.id,
        checksum: checksumB,
        status: "completed",
        classification: "related",
        receivedAt: new Date("2026-12-01T12:00:00.000Z"),
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox@example.test",
        messageId: "syn-thread-deleted",
        threadId: "syn-target-thread",
        sender: "Other <other@syn-store.example.test>",
        subject: "Deleted sibling",
        checksum: "c".repeat(64),
        status: "deleted",
        deletedAt: new Date("2026-12-02T00:00:00.000Z"),
        receivedAt: new Date("2026-12-01T10:00:00.000Z"),
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox@example.test",
        messageId: "syn-thread-deferred",
        threadId: "syn-target-thread",
        sender: "Other <other@syn-store.example.test>",
        subject: "Deferred history sibling",
        checksum: "d".repeat(64),
        status: emailStatus.enum.pending,
        classification: mailboxClassification.enum.uncertain,
        classificationReason: BROAD_MAIL_DEFERRED_REASON,
        receivedAt: new Date("2026-11-30T12:00:00.000Z"),
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox@example.test",
        messageId: "syn-sender-sibling",
        threadId: "syn-other-thread",
        sender: "Synthetic Store <receipts@syn-store.example.test>",
        subject: "Another receipt from same sender",
        checksum: "e".repeat(64),
        status: "completed",
        receivedAt: new Date("2026-12-01T15:00:00.000Z"),
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox@example.test",
        messageId: "syn-malformed-target",
        threadId: null,
        sender: "Malformed Display Only",
        subject: "Malformed sender target",
        checksum: "f".repeat(64),
        status: "completed",
        receivedAt: targetReceivedAt,
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox@example.test",
        messageId: "syn-malformed-sibling",
        threadId: null,
        sender: "Malformed Display Only",
        subject: "Malformed sender sibling",
        checksum: "9".repeat(64),
        status: "completed",
        receivedAt: new Date("2026-12-01T15:00:00.000Z"),
      },
    ]);

    const [mailEvent] = await db
      .insert(orderMailEvent)
      .values({
        orderMailId: omSibling!.id,
        event: "order_confirmation",
        orderId: "SYN-ORD-77",
        sourceKey: "syn-event-1",
      })
      .returning({ id: orderMailEvent.id });
    await publishEmailLinkDecision(ctx.db, {
      eventId: mailEvent!.id,
      purchaseId: linkedPurchase!.id,
      decision: "linked",
      evidenceChecksum: checksumB,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
      emailId: threadSibling!.id,
    });

    await db.execute(sql`VACUUM ANALYZE "Email"`);

    // 1. Result equivalence: readOrderReviewCandidates finds linked Purchase via live thread sibling.
    const candidates = await readOrderReviewCandidates(ctx.db, {
      ledgerPartyId: party.id,
      vendorId,
      mailboxId: "syn-mailbox@example.test",
      messageId: targetMail!.messageId,
      threadId: "syn-target-thread",
      receivedAt: targetReceivedAt,
    });
    expect(candidates.map((c) => ({ id: c.id, basis: c.basis }))).toEqual([
      { id: linkedPurchase!.shortcode, basis: "thread" },
    ]);

    // 2. Result equivalence: readMailClaimContext finds thread + sender siblings (excluding deleted)
    // and still matches malformed senders without an email address.
    const claimCtx = await readMailClaimContext(ctx.db, {
      emailId: targetMail!.id,
      mailboxId: "syn-mailbox@example.test",
      ledgerPartyId: party.id,
      threadId: "syn-target-thread",
      sender: "Synthetic Store <receipts@syn-store.example.test>",
      receivedAt: targetReceivedAt,
      orderKeys: [],
      trackingNumbers: [],
    });
    expect(claimCtx.siblings.map((s) => s.id).sort()).toEqual(
      [
        threadSibling!.shortcode,
        deferredThreadSibling!.shortcode,
        senderSibling!.shortcode,
      ].sort(),
    );
    expect(
      claimCtx.siblings.some((s) => s.id === deletedThreadSibling!.shortcode),
    ).toBe(false);

    const malformedCtx = await readMailClaimContext(ctx.db, {
      emailId: malformedSenderTarget!.id,
      mailboxId: "syn-mailbox@example.test",
      ledgerPartyId: party.id,
      threadId: null,
      sender: "Malformed Display Only",
      receivedAt: targetReceivedAt,
      orderKeys: [],
      trackingNumbers: [],
    });
    expect(malformedCtx.siblings.map((s) => s.id)).toEqual([
      malformedSenderSibling!.shortcode,
    ]);

    // 3. Result equivalence: discovery.ts thread subquery finds deferred thread sibling.
    const scheduled = [targetMail!.messageId];
    const threadsSubquery = db
      .select({ thread: emailTable.threadId })
      .from(emailTable)
      .where(
        and(
          eq(emailTable.ledgerPartyId, party.id),
          eq(emailTable.mailboxId, "syn-mailbox@example.test"),
          inArray(emailTable.messageId, [targetMail!.messageId]),
          isNotNull(emailTable.threadId),
          notDeleted(emailTable),
        ),
      );
    const linkedDeferred = await db
      .select({ id: emailTable.messageId })
      .from(emailTable)
      .where(
        and(
          eq(emailTable.ledgerPartyId, party.id),
          eq(emailTable.mailboxId, "syn-mailbox@example.test"),
          eq(emailTable.provider, "gmail"),
          historyDeferredEmailSql(),
          inArray(emailTable.threadId, threadsSubquery),
          sql`NOT (${emailTable.messageId} = ANY(${textArrayParam(scheduled)}))`,
        ),
      )
      .orderBy(emailTable.messageId)
      .limit(100);
    expect(linkedDeferred).toEqual([{ id: deferredThreadSibling!.messageId }]);

    // 4. EXPLAIN checks on seeded Email table (no Seq Scan on Email).
    // 4a. order-purchase-review same-thread sibling lookup (generic plan).
    const reviewPlanNodes = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
      await tx.execute(
        sql.raw(`
          PREPARE order_review_thread_probe (uuid, text, text, text) AS
          SELECT id FROM "Email"
          WHERE "ledgerPartyId" = $1
            AND provider IN ('gmail')
            AND "mailboxId" = $2
            AND "threadId" = $3
            AND "messageId" <> $4
            AND "deletedAt" IS NULL
        `),
      );
      const explained = await tx.execute<{ "QUERY PLAN": unknown }>(
        sql.raw(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE order_review_thread_probe('${party.id}'::uuid, 'syn-mailbox@example.test', 'syn-target-thread', 'syn-target-msg')`,
        ),
      );
      await tx.execute(sql`DEALLOCATE order_review_thread_probe`);
      return collectPlanNodes(explained.rows);
    });
    expect(
      reviewPlanNodes.some(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Email",
      ),
    ).toBe(false);
    expect(
      reviewPlanNodes.some(
        (n) => n["Index Name"] === "Email_party_thread_live_idx",
      ),
    ).toBe(true);

    // 4b. discovery.ts threadId IN (SELECT threadId ...) lookup.
    const discoveryExplained = await db.execute<{ "QUERY PLAN": unknown }>(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT "messageId" FROM "Email"
      WHERE "ledgerPartyId" = ${party.id}::uuid
        AND "mailboxId" = 'syn-mailbox@example.test'
        AND provider = ${"gmail"}
        AND ${historyDeferredEmailSql()}
        AND "threadId" IN (
          SELECT "threadId" FROM "Email"
          WHERE "ledgerPartyId" = ${party.id}::uuid
            AND "mailboxId" = 'syn-mailbox@example.test'
            AND "messageId" IN ('syn-target-msg')
            AND "threadId" IS NOT NULL
            AND "deletedAt" IS NULL
        )
        AND NOT ("messageId" = ANY(${textArrayParam(scheduled)}))
      ORDER BY "messageId"
      LIMIT 100
    `);
    const discoveryPlanNodes = collectPlanNodes(discoveryExplained.rows);
    expect(
      discoveryPlanNodes.some(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Email",
      ),
    ).toBe(false);
    expect(
      discoveryPlanNodes.some(
        (n) => n["Index Name"] === "Email_party_thread_live_idx",
      ),
    ).toBe(true);

    // 4c. mail-claim-context sibling lookup without receivedAt window (worst case for OR scan).
    const claimExplained = await db.execute<{ "QUERY PLAN": unknown }>(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT e.shortcode, e."messageId", e.subject, e."receivedAt", e.status, e."threadId"
      FROM "Email" e
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId" AND om."ledgerPartyId" = e."ledgerPartyId"
      WHERE e."ledgerPartyId" = ${party.id}::uuid
        AND e."mailboxId" = 'syn-mailbox@example.test'
        AND e.id <> ${targetMail!.id}::uuid
        AND (
          e."threadId" = 'syn-target-thread'
          OR (
            e.sender = 'Synthetic Store <receipts@syn-store.example.test>'
            AND ${senderAddressSql(sql`e.sender`)} = 'receipts@syn-store.example.test'
          )
        )
        AND e."deletedAt" IS NULL
      ORDER BY e."receivedAt" DESC, e.id DESC
      LIMIT 8
    `);
    const claimPlanNodes = collectPlanNodes(claimExplained.rows);
    expect(
      claimPlanNodes.some(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Email",
      ),
    ).toBe(false);
    expect(
      claimPlanNodes.some(
        (n) => n["Index Name"] === "Email_party_thread_live_idx",
      ),
    ).toBe(true);
    expect(
      claimPlanNodes.some(
        (n) => n["Index Name"] === "Email_sender_address_idx",
      ),
    ).toBe(true);
  });

  it("checks whether Decision_link_original_value_idx is used for parameterized write-targets hop queries", async () => {
    const db = getDb(ctx.db);
    const targetOriginalId = crypto.randomUUID();
    const targetPurchaseId = crypto.randomUUID();

    // Seed 4,000 Decision rows (~1,000 matching the partial predicate, ~3,000 outside)
    // so Decision heap is much larger than the partial index.
    await db.execute(sql`
      INSERT INTO "Decision" (
        channel, subject, slot, field, kind, value, "actorKind"
      )
      SELECT
        ${decisionChannel.enum.assignment},
        CASE WHEN g % 4 = 0 THEN 'email:' || gen_random_uuid()::text ELSE 'purchase:' || gen_random_uuid()::text END,
        CASE WHEN g % 4 = 0 THEN 'link:' || gen_random_uuid()::text || ':1' ELSE 'field:' || g::text END,
        CASE WHEN g % 4 = 0 THEN 'link:' || gen_random_uuid()::text || ':1' ELSE 'field:' || g::text END,
        ${decisionKind.enum.set},
        jsonb_build_object(
          'originalId', gen_random_uuid()::text,
          'purchaseId', gen_random_uuid()::text,
          'pad', repeat('d', 300)
        ),
        ${decisionActorKind.enum.agent}
      FROM generate_series(1, 4000) AS g
    `);
    await db.insert(decision).values({
      channel: "assignment",
      subject: `email:${crypto.randomUUID()}`,
      slot: `link:${targetPurchaseId}:1`,
      field: `link:${targetPurchaseId}:1`,
      kind: "set",
      value: {
        originalId: targetOriginalId,
        purchaseId: targetPurchaseId,
      },
      actorKind: "member",
    });

    await db.execute(sql`VACUUM ANALYZE "Decision"`);

    // Exact unnamed parameterized query shape emitted by write-targets.ts `hop()`.
    const fromJsonKey = "originalId";
    const toJsonKey = "purchaseId";
    const channel = "assignment";
    const fieldPrefix = "link:%";
    const subjectPrefix = "email:%";
    const explained = await db.execute<{ "QUERY PLAN": unknown }>(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT DISTINCT hop.value ->> ${toJsonKey} AS value
      FROM "Decision" hop
      WHERE hop.value ->> ${fromJsonKey} = ANY(${textArrayParam([targetOriginalId])})
        AND hop.channel = ${channel}
        AND hop.field LIKE ${fieldPrefix}
        AND hop.subject LIKE ${subjectPrefix}
    `);
    const planNodes = collectPlanNodes(explained.rows);
    expect(
      planNodes.some(
        (n) =>
          n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Decision",
      ),
    ).toBe(false);
    expect(
      planNodes.some(
        (n) => n["Index Name"] === "Decision_link_original_value_idx",
      ),
    ).toBe(true);
  });
});
