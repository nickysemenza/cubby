import { entitySchema } from "@cubby/schemas/entity";
import { eq, sql, type SQL } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { currentMailSourceSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  acceptedSenderEvidence,
  readSenderAttributions,
  SENDER_EVIDENCE_PREVIEW_LIMIT,
  senderEvidenceSummaryQuerySql,
} from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import {
  decision,
  email,
  orderMailAttachment,
  sourceOrderObservation,
} from "~/server/db/schema";

const REIMPORT_FILTER_SQL = sql`reimport.channel = ${sql.raw("'assignment'")}
  AND reimport.field = ${sql.raw("'reimport-purchase'")}
  AND reimport.kind = ${sql.raw("'set'")}
  AND reimport.value->>'observationId' IS NOT NULL`;

/** The scope that made Postgres expect about two Emails and probe per receipt. */
const OBSERVED_EMAILS_ONLY_SQL = sql`AND e.id = ANY(ARRAY(
  SELECT DISTINCT "emailId" FROM "SourceOrderObservation"
  WHERE "emailId" IS NOT NULL
))`;

/**
 * Email-first SQL kept as a reference oracle for row-for-row equality and
 * buffer regression tests.
 */
function legacyScopedSenderEvidenceSummaryQuerySql(
  requested: readonly string[],
  mailScope: SQL = sql``,
): SQL {
  return sql`
    WITH scoped_emails AS MATERIALIZED (
      SELECT e.id, e."ledgerPartyId", e.shortcode, e.checksum, e."orderMailId",
        ${senderAddressSql(sql`e.sender`)} AS sender
      FROM "Email" e
      WHERE ${notDeleted("e")}
        ${mailScope}
        AND ${senderAddressSql(sql`e.sender`)} = ANY(${textArrayParam(requested)})
    ),
    distinct_evidence AS (
      SELECT DISTINCT se.sender,
        se.shortcode AS "emailId",
        p.shortcode AS "purchaseId",
        v.shortcode AS "vendorId",
        v.name AS "vendorName"
      FROM (
        SELECT observation."emailId", observation."ledgerPartyId", observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", observation."purchaseId") AS "boundPurchaseId"
        FROM "SourceOrderObservation" observation
        LEFT JOIN "Entity" owner ON owner.id = observation."purchaseId"
        WHERE observation."emailId" = ANY(ARRAY(SELECT id FROM scoped_emails))
        UNION ALL
        SELECT observation."emailId", observation."ledgerPartyId", observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS "boundPurchaseId"
        FROM "Decision" reimport
        JOIN "SourceOrderObservation" observation
          ON observation.id = (reimport.value->>'observationId')::uuid
        JOIN scoped_emails se_r ON se_r.id = observation."emailId"
        LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
        WHERE ${REIMPORT_FILTER_SQL}
      ) accepted
      INNER JOIN scoped_emails se
        ON se.id = accepted."emailId"
        AND se."ledgerPartyId" = accepted."ledgerPartyId"
        AND ${currentMailSourceSql(sql`accepted`, sql`se`)}
      INNER JOIN "Purchase" p
        ON p.id = accepted."boundPurchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" va
        ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      INNER JOIN "Vendor" v
        ON v.id = p."vendorId" AND ${notDeleted("v")}
      WHERE (va."ledgerPartyId" IS NULL OR va."ledgerPartyId" = se."ledgerPartyId")
    ),
    numbered_evidence AS (
      SELECT sender, "emailId", "purchaseId", "vendorId", "vendorName",
        row_number() OVER (
          PARTITION BY sender
          ORDER BY "emailId", "purchaseId", "vendorId", "vendorName"
        ) AS rn
      FROM distinct_evidence
    )
    SELECT sender,
      count(*)::int AS "evidenceCount",
      array_agg(DISTINCT "vendorId") AS "vendorIds",
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'emailId', "emailId",
            'purchaseId', "purchaseId",
            'vendorId', "vendorId",
            'vendorName', "vendorName"
          )
          ORDER BY rn
        ) FILTER (WHERE rn <= ${sql.raw(String(SENDER_EVIDENCE_PREVIEW_LIMIT))}),
        '[]'::jsonb
      ) AS preview
    FROM numbered_evidence
    GROUP BY sender
    ORDER BY sender
  `;
}

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "CTE Name"?: string;
  "Actual Loops": number;
  Plans?: PlanNode[];
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Temp Read Blocks"?: number;
  "Temp Written Blocks"?: number;
};

const flattenPlan = (node: PlanNode): PlanNode[] => [
  node,
  ...(node.Plans ?? []).flatMap(flattenPlan),
];

describe("sender-attribution-read observed-email scoping", () => {
  const ctx = withTestDb();

  const explainPlan = async (query: SQL) => {
    const { rows } = await getDb(ctx.db).execute<{
      "QUERY PLAN": [{ Plan: PlanNode }];
    }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
    const plan = rows[0]!["QUERY PLAN"][0].Plan;
    const nodes = flattenPlan(plan);
    return {
      nodes,
      buffers:
        (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0),
      tempBlocks:
        (plan["Temp Read Blocks"] ?? 0) + (plan["Temp Written Blocks"] ?? 0),
      /** Most times any one scan of the table was restarted. */
      probes: (table: string) =>
        Math.max(
          0,
          ...nodes
            .filter((node) => node["Relation Name"] === table)
            .map((node) => node["Actual Loops"]),
        ),
    };
  };

  it("loads an exclusion-only vendor for a normalized scoped sender", async () => {
    await insert(ctx.db, "vendor", {
      name: "Synthetic Legacy Sender Exclusion",
      orderEmailSenderPolicies: { "ORDERS@LEGACY.EXAMPLE": "excluded" },
    });
    expect(
      await readSenderAttributions(ctx.db, ["orders@legacy.example"]),
    ).toMatchObject([{ sender: "orders@legacy.example", state: "excluded" }]);
  });

  it("matches the legacy SQL row-for-row across NULLs, soft deletes, merges, reimports, attachments, and shared senders", async () => {
    const q = getDb(ctx.db);
    const memberA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Sender Member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Sender Member B",
      kind: "member",
    });

    const vendorA = await insert(ctx.db, "vendor", {
      name: "Synthetic Vendor Alpha",
      orderEmailSenders: ["orders@alpha.example"],
    });
    const vendorB = await insert(ctx.db, "vendor", {
      name: "Synthetic Vendor Beta",
    });
    const vendorDeleted = await insert(ctx.db, "vendor", {
      name: "Synthetic Deleted Vendor",
      deletedAt: new Date("2026-05-01T00:00:00Z"),
    });

    const acctA = await insert(ctx.db, "vendorAccount", {
      vendorId: vendorA.id,
      ledgerPartyId: memberA.id,
    });
    const acctB = await insert(ctx.db, "vendorAccount", {
      vendorId: vendorA.id,
      ledgerPartyId: memberB.id,
    });
    const acctDeleted = await insert(ctx.db, "vendorAccount", {
      vendorId: vendorB.id,
      ledgerPartyId: memberB.id,
      deletedAt: new Date("2026-05-02T00:00:00Z"),
    });

    const pLiveA = await insert(ctx.db, "purchase", {
      vendorId: vendorA.id,
      vendorAccountId: acctA.id,
      orderId: "SYN-SA-1",
    });
    const pWrongAccount = await insert(ctx.db, "purchase", {
      vendorId: vendorA.id,
      vendorAccountId: acctB.id,
      orderId: "SYN-SA-WRONG-ACCT",
    });
    const pDeletedAccount = await insert(ctx.db, "purchase", {
      vendorId: vendorB.id,
      vendorAccountId: acctDeleted.id,
      orderId: "SYN-SA-DEL-ACCT",
    });
    const pDeletedVendor = await insert(ctx.db, "purchase", {
      vendorId: vendorDeleted.id,
      orderId: "SYN-SA-DEL-VEN",
    });
    // Merged purchase: absorbed points to survivor (vendorB).
    const pAbsorbed = await insert(ctx.db, "purchase", {
      vendorId: vendorA.id,
      orderId: "SYN-SA-ABSORBED",
      deletedAt: new Date("2026-05-03T00:00:00Z"),
    });
    const pSurvivor = await insert(ctx.db, "purchase", {
      vendorId: vendorB.id,
      orderId: "SYN-SA-SURVIVOR",
    });
    await q
      .update(entityIdentity)
      .set({ mergedIntoId: pSurvivor.id })
      .where(eq(entityIdentity.id, pAbsorbed.id));

    // Deleted purchase reimported via Decision into pReimported.
    const pDeletedOrig = await insert(ctx.db, "purchase", {
      vendorId: vendorA.id,
      orderId: "SYN-SA-REIMP-ORIG",
      deletedAt: new Date("2026-05-04T00:00:00Z"),
    });
    const pReimported = await insert(ctx.db, "purchase", {
      vendorId: vendorB.id,
      orderId: "SYN-SA-REIMP-NEW",
    });

    const makeMail = async (opts: {
      partyId: typeof memberA.id;
      mailboxId: string;
      messageId: string;
      sender: string | null;
      checksum: string;
      deletedAt?: Date | null;
    }) => {
      if (opts.sender === null) {
        const mailRow = await insert(ctx.db, "email", {
          ledgerPartyId: opts.partyId,
          provider: "gmail",
          mailboxId: opts.mailboxId,
          messageId: opts.messageId,
          sender: null,
          subject: `Subject ${opts.messageId}`,
          checksum: opts.checksum,
          status: "completed",
          deletedAt: opts.deletedAt ?? null,
        });
        return { id: mailRow.id, emailId: mailRow.id };
      }
      const retained = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: opts.partyId,
        mailboxId: opts.mailboxId,
        messageId: opts.messageId,
        sender: opts.sender,
        subject: `Subject ${opts.messageId}`,
        rawChecksum: opts.checksum,
      });
      if (opts.deletedAt) {
        await q
          .update(email)
          .set({ deletedAt: opts.deletedAt })
          .where(eq(email.id, retained.emailId));
      }
      return retained;
    };

    const mSharedA = await makeMail({
      partyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "sa-shared-a",
      sender: "Shared Orders <SHARED@SHOP.EXAMPLE>",
      checksum: "1".repeat(64),
    });
    const mSharedB = await makeMail({
      partyId: memberB.id,
      mailboxId: "mbox-b",
      messageId: "sa-shared-b",
      sender: "shared@shop.example",
      checksum: "2".repeat(64),
    });
    const mMerged = await makeMail({
      partyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "sa-merged",
      sender: "orders@alpha.example",
      checksum: "3".repeat(64),
    });
    const mReimport = await makeMail({
      partyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "sa-reimport",
      sender: "orders@reimport.example",
      checksum: "4".repeat(64),
    });
    const mAttach = await makeMail({
      partyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "sa-attach",
      sender: "receipts@attach.example",
      checksum: "5".repeat(64),
    });
    await q.insert(orderMailAttachment).values({
      orderMailId: mAttach.id,
      providerAttachmentId: "att-1",
      filename: "receipt.pdf",
      mimeType: "application/pdf",
      checksum: "a".repeat(64),
    });
    const mStale = await makeMail({
      partyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "sa-stale",
      sender: "orders@stale.example",
      checksum: "6".repeat(64),
    });
    const mDeleted = await makeMail({
      partyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "sa-deleted",
      sender: "orders@alpha.example",
      checksum: "7".repeat(64),
      deletedAt: new Date("2026-05-05T00:00:00Z"),
    });
    const mNullSender = await makeMail({
      partyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "sa-null",
      sender: null,
      checksum: "8".repeat(64),
    });

    const addObs = async (vals: {
      ledgerPartyId: typeof memberA.id;
      purchaseId: typeof pLiveA.id;
      vendorId: typeof vendorA.id;
      emailId: typeof mSharedA.emailId | null;
      sourceKind?: "email" | "mail_attachment" | "vendor_export";
      checksum: string;
      key: string;
    }) => {
      const [row] = await q
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: vals.ledgerPartyId,
          purchaseId: vals.purchaseId,
          vendorId: vals.vendorId,
          emailId: vals.emailId,
          orderKey: vals.key,
          sourceKind: vals.sourceKind ?? "email",
          sourceExternalKey: vals.key,
          checksum: vals.checksum,
          contentFingerprint: vals.checksum,
          productBindings: [],
          extraction: {
            status: "ready",
            candidate: {
              orderId: vals.key,
              orderedAt: "2026-10-01",
              merchant: "Synthetic Store",
              currency: "USD",
              printedGrandTotal: 10,
              lines: [
                {
                  title: "Synthetic item",
                  amount: 10,
                  lineKind: "principal",
                },
              ],
              payments: [],
            },
          },
        })
        .returning();
      return row!;
    };

    // Shared sender across 2 members/mailboxes -> vendorA + vendorB.
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pLiveA.id,
      vendorId: vendorA.id,
      emailId: mSharedA.emailId,
      checksum: "1".repeat(64),
      key: "obs-shared-a",
    });
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pWrongAccount.id,
      vendorId: vendorA.id,
      emailId: mSharedA.emailId,
      checksum: "1".repeat(64),
      key: "obs-wrong-acct",
    });
    await addObs({
      ledgerPartyId: memberB.id,
      purchaseId: pDeletedAccount.id,
      vendorId: vendorB.id,
      emailId: mSharedB.emailId,
      checksum: "2".repeat(64),
      key: "obs-shared-b",
    });
    // Merged purchase on mMerged -> resolves to vendorB (survivor).
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pAbsorbed.id,
      vendorId: vendorA.id,
      emailId: mMerged.emailId,
      checksum: "3".repeat(64),
      key: "obs-merged",
    });
    // Deleted vendor observation -> excluded.
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pDeletedVendor.id,
      vendorId: vendorDeleted.id,
      emailId: mMerged.emailId,
      checksum: "3".repeat(64),
      key: "obs-del-ven",
    });
    // Deleted original purchase reimported via Decision -> resolves to vendorB.
    const reimpObs = await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pDeletedOrig.id,
      vendorId: vendorA.id,
      emailId: mReimport.emailId,
      checksum: "4".repeat(64),
      key: "obs-reimport",
    });
    await q.insert(decision).values({
      channel: "assignment",
      subject: `purchase:${pReimported.id}`,
      slot: `reimport-purchase:${reimpObs.id}`,
      field: "reimport-purchase",
      kind: "set",
      actorKind: "member",
      value: {
        observationId: reimpObs.id,
        purchaseId: pReimported.id,
      },
    });
    // Mail attachment checksum match.
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pLiveA.id,
      vendorId: vendorA.id,
      emailId: mAttach.emailId,
      sourceKind: "mail_attachment",
      checksum: "a".repeat(64),
      key: "obs-attach",
    });
    // Stale checksum -> excluded.
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pLiveA.id,
      vendorId: vendorA.id,
      emailId: mStale.emailId,
      checksum: "f".repeat(64),
      key: "obs-stale",
    });
    // Deleted email + NULL sender + NULL emailId -> all excluded.
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pLiveA.id,
      vendorId: vendorA.id,
      emailId: mDeleted.emailId,
      checksum: "7".repeat(64),
      key: "obs-del-mail",
    });
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pLiveA.id,
      vendorId: vendorA.id,
      emailId: mNullSender.emailId,
      checksum: "8".repeat(64),
      key: "obs-null-sender",
    });
    await addObs({
      ledgerPartyId: memberA.id,
      purchaseId: pLiveA.id,
      vendorId: vendorA.id,
      emailId: null,
      sourceKind: "vendor_export",
      checksum: "9".repeat(64),
      key: "obs-no-email",
    });

    const requested = [
      "shared@shop.example",
      "orders@alpha.example",
      "orders@reimport.example",
      "receipts@attach.example",
      "orders@stale.example",
      "nobody@missing.example",
    ];
    const [legacy, current] = await Promise.all([
      q.execute<Record<string, unknown>>(
        legacyScopedSenderEvidenceSummaryQuerySql(requested),
      ),
      q.execute<Record<string, unknown>>(
        sql`SELECT * FROM (${senderEvidenceSummaryQuerySql(requested)}) s ORDER BY sender`,
      ),
    ]);

    expect(current.rows).toEqual(legacy.rows);

    // Also verify large batch (>50 senders) and unscoped match the same results.
    const largeRequested = [
      ...requested,
      ...Array.from({ length: 55 }, (_, i) => `extra${i}@synthetic.example`),
    ];
    const [legacyLarge, currentLarge] = await Promise.all([
      q.execute<Record<string, unknown>>(
        legacyScopedSenderEvidenceSummaryQuerySql(largeRequested),
      ),
      q.execute<Record<string, unknown>>(
        sql`SELECT * FROM (${senderEvidenceSummaryQuerySql(largeRequested)}) s ORDER BY sender`,
      ),
    ]);
    expect(currentLarge.rows).toEqual(legacyLarge.rows);

    // Verify high-level readers stay consistent between scoped and unscoped.
    const scopedAttrs = await readSenderAttributions(ctx.db, requested);
    const unscopedAttrs = await readSenderAttributions(ctx.db);
    for (const addr of [
      "shared@shop.example",
      "orders@alpha.example",
      "orders@reimport.example",
      "receipts@attach.example",
    ]) {
      expect(scopedAttrs.find((a) => a.sender === addr)).toEqual(
        unscopedAttrs.find((a) => a.sender === addr),
      );
    }
    expect(
      scopedAttrs.find((a) => a.sender === "shared@shop.example")?.state,
    ).toBe("shared");
    expect(
      scopedAttrs.find((a) => a.sender === "orders@alpha.example")?.state,
    ).toBe("disputed");

    const rawScoped = await acceptedSenderEvidence(q, requested);
    const rawUnscoped = await acceptedSenderEvidence(q);
    expect(
      rawScoped.sort((a, b) => a.emailId.localeCompare(b.emailId)),
    ).toEqual(rawUnscoped.sort((a, b) => a.emailId.localeCompare(b.emailId)));
  });

  it("reads far fewer buffers with zero temp spill for a large batch holding a busy sender", async () => {
    const q = getDb(ctx.db);
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Busy Sender Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const shop = await insert(ctx.db, "vendor", {
      name: "Synthetic Busy Shop",
    });
    const pur = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      orderId: "SYN-BUSY-1",
    });

    // Seed 15,000 Emails: 3,000 from busy@shop.example scattered across the
    // heap (g % 5 = 0), only 3 of which have accepted observations, plus 400
    // observations on unrelated senders.
    await q.execute(sql`
      WITH series AS (
        SELECT g, gen_random_uuid() AS em_id,
          'EML-BSY' || lpad(g::text, 6, '0') AS em_code,
          CASE WHEN g % 5 = 0 THEN 'Busy Shop <busy@shop.example>'
               ELSE 'Noise Shop <noise' || (g % 400) || '@other.example>' END AS sender
        FROM generate_series(1, 15000) g
      ),
      ins_e AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT em_id, ${entitySchema.enum.email}, em_code FROM series
      ),
      ins_em AS (
        INSERT INTO "Email" (
          id, shortcode, "ledgerPartyId", provider, "mailboxId", "messageId",
          sender, subject, checksum, status
        )
        SELECT em_id, em_code, ${member.id}::uuid, ${"gmail"}, 'mbox-busy', 'msg-busy-' || g,
          sender, 'Synthetic notification ' || repeat('x', 80) || g, lpad(g::text, 64, 'b'), ${"completed"}
        FROM series
        RETURNING id, "ledgerPartyId", checksum, sender
      )
      INSERT INTO "SourceOrderObservation" (
        "ledgerPartyId", "purchaseId", "vendorId", "emailId",
        "orderKey", "sourceKind", "sourceExternalKey", checksum,
        "contentFingerprint", "productBindings", extraction
      )
      SELECT
        em."ledgerPartyId", ${pur.id}::uuid, ${shop.id}::uuid, em.id,
        'ok-busy-' || row_number() OVER (), ${"email"}, 'ext-busy-' || row_number() OVER (),
        em.checksum, em.checksum, '[]'::jsonb, '{"status":"ready"}'::jsonb
      FROM (
        (SELECT * FROM ins_em WHERE sender LIKE '%busy@shop.example%' LIMIT 3)
        UNION ALL
        (SELECT * FROM ins_em WHERE sender NOT LIKE '%busy@shop.example%' LIMIT 400)
      ) em
    `);

    await q.execute(
      sql`ANALYZE "Email", "SourceOrderObservation", "Decision", "Entity", "Purchase", "Vendor", "VendorAccount"`,
    );

    const requested = [
      "busy@shop.example",
      ...Array.from({ length: 25 }, (_, i) => `absent${i}@other.example`),
    ];
    const legacyQuery = legacyScopedSenderEvidenceSummaryQuerySql(requested);
    const currentQuery = senderEvidenceSummaryQuerySql(requested);

    const [legacyRes, currentRes] = await Promise.all([
      q.execute<Record<string, unknown>>(legacyQuery),
      q.execute<Record<string, unknown>>(currentQuery),
    ]);
    expect(currentRes.rows).toEqual(legacyRes.rows);
    expect(currentRes.rows).toHaveLength(1);

    const legacy = await explainPlan(legacyQuery);
    const current = await explainPlan(currentQuery);

    expect(current.tempBlocks).toBe(0);
    expect(current.buffers).toBeGreaterThan(0);
    expect(legacy.buffers / current.buffers).toBeGreaterThanOrEqual(3);
  });

  it("hash-joins a large batch of senders that each have many receipts", async () => {
    const q = getDb(ctx.db);
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Bulk Receipt Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherMember = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Bulk Other Member",
      kind: "member",
    });
    // Shop 0 has no account, 1 the reader's, 2 a deleted one, 3 another member's.
    const shops = await Promise.all(
      Array.from({ length: 4 }, async (_, i) => {
        const shop = await insert(ctx.db, "vendor", {
          name: `Synthetic Bulk Shop ${i}`,
        });
        const account =
          i === 0
            ? null
            : await insert(ctx.db, "vendorAccount", {
                vendorId: shop.id,
                ledgerPartyId: i === 1 ? member.id : otherMember.id,
                deletedAt: i === 2 ? new Date("2026-05-02T00:00:00Z") : null,
              });
        return { i, vendorId: shop.id, accountId: account?.id ?? null };
      }),
    );

    // 3,000 receipts over 50 senders (60 each), one Purchase per receipt.
    // Every 10th Purchase is merged into its neighbour; every 25th receipt is
    // reimported, some onto a merged Purchase.
    const receipts = 3_000;
    const purchaseId = (g: SQL) => sql`md5('bulk-purchase-' || ${g})::uuid`;
    const emailId = (g: SQL) => sql`md5('bulk-email-' || ${g})::uuid`;
    const observationId = (g: SQL) =>
      sql`md5('bulk-observation-' || ${g})::uuid`;
    const series = sql`generate_series(1, ${sql.raw(String(receipts))}) g`;
    await q.execute(sql`
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT ${purchaseId(sql`g`)}, ${entitySchema.enum.purchase}, 'PUR-BLK' || lpad(g::text, 6, '0')
      FROM ${series}
      UNION ALL
      SELECT ${emailId(sql`g`)}, ${entitySchema.enum.email}, 'EML-BLK' || lpad(g::text, 6, '0')
      FROM generate_series(1, 9000) g
    `);
    await q.execute(sql`
      INSERT INTO "Purchase" (id, shortcode, "vendorId", "vendorAccountId", "orderId", "deletedAt")
      SELECT ${purchaseId(sql`g`)}, 'PUR-BLK' || lpad(g::text, 6, '0'),
        shop."vendorId", shop."accountId", 'SYN-BULK-' || g,
        CASE WHEN g % 10 = 0 THEN '2026-05-03'::timestamp END
      FROM ${series}
      JOIN jsonb_to_recordset(${JSON.stringify(shops)}::jsonb)
        AS shop(i int, "vendorId" uuid, "accountId" uuid) ON shop.i = g % 4
    `);
    await q.execute(sql`
      UPDATE "Entity" absorbed SET "mergedIntoId" = ${purchaseId(sql`(g + 1)`)},
        "deletedAt" = '2026-05-03'::timestamp
      FROM ${series}
      WHERE g % 10 = 0 AND g < ${sql.raw(String(receipts))}
        AND absorbed.id = ${purchaseId(sql`g`)}
    `);
    // The remaining 6,000 Emails carry no receipt.
    await q.execute(sql`
      INSERT INTO "Email" (
        id, shortcode, "ledgerPartyId", provider, "mailboxId", "messageId",
        sender, subject, checksum, status
      )
      SELECT ${emailId(sql`g`)}, 'EML-BLK' || lpad(g::text, 6, '0'), ${member.id}::uuid,
        ${"gmail"}, 'mbox-bulk', 'msg-bulk-' || g,
        'Bulk Shop <shop' || (g % 50) || '@bulk.example>',
        'Synthetic receipt ' || g, lpad(g::text, 64, 'c'), ${"completed"}
      FROM generate_series(1, 9000) g
    `);
    await q.execute(sql`
      INSERT INTO "SourceOrderObservation" (
        id, "ledgerPartyId", "purchaseId", "vendorId", "emailId",
        "orderKey", "sourceKind", "sourceExternalKey", checksum,
        "contentFingerprint", "productBindings", extraction
      )
      SELECT ${observationId(sql`g`)}, ${member.id}::uuid, p.id, p."vendorId", ${emailId(sql`g`)},
        'ok-bulk-' || g, ${"email"}, 'ext-bulk-' || g,
        lpad(g::text, 64, 'c'), lpad(g::text, 64, 'c'), '[]'::jsonb, '{"status":"ready"}'::jsonb
      FROM ${series}
      JOIN "Purchase" p ON p.id = ${purchaseId(sql`g`)}
    `);
    await q.execute(sql`
      INSERT INTO "Decision" (subject, channel, slot, field, kind, "actorKind", value)
      SELECT 'purchase:' || ${purchaseId(sql`(g + 15)`)}, ${"assignment"},
        'reimport-purchase:' || ${observationId(sql`g`)}, ${"reimport-purchase"},
        ${"set"}, ${"member"},
        jsonb_build_object(
          'observationId', ${observationId(sql`g`)},
          'purchaseId', ${purchaseId(sql`(g + 15)`)}
        )
      FROM ${series}
      WHERE g % 25 = 0 AND g + 15 <= ${sql.raw(String(receipts))}
    `);
    await q.execute(
      sql`ANALYZE "Email", "SourceOrderObservation", "Decision", "Entity", "Purchase", "Vendor", "VendorAccount"`,
    );

    const requested = Array.from(
      { length: 40 },
      (_, i) => `shop${i}@bulk.example`,
    );
    const summaries = async (query: SQL) =>
      (
        await q.execute<{ sender: string; evidenceCount: number }>(
          sql`SELECT * FROM (${query}) s ORDER BY sender`,
        )
      ).rows;

    const large = await summaries(senderEvidenceSummaryQuerySql(requested));
    expect(large).toHaveLength(requested.length);
    expect(large).toEqual(
      await summaries(legacyScopedSenderEvidenceSummaryQuerySql(requested)),
    );
    const small = (
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          summaries(
            senderEvidenceSummaryQuerySql(requested.slice(i * 5, i * 5 + 5)),
          ),
        ),
      )
    ).flat();
    const bySender = (rows: typeof large) =>
      new Map(rows.map((row) => [row.sender, row]));
    expect(bySender(small)).toEqual(bySender(large));
    const unscoped = await summaries(senderEvidenceSummaryQuerySql());
    expect(unscoped).toHaveLength(50);
    expect(
      bySender(unscoped.filter((row) => requested.includes(row.sender))),
    ).toEqual(bySender(large));

    const probing = await explainPlan(
      legacyScopedSenderEvidenceSummaryQuerySql(
        requested,
        OBSERVED_EMAILS_ONLY_SQL,
      ),
    );
    const current = await explainPlan(senderEvidenceSummaryQuerySql(requested));

    expect(probing.probes("Entity")).toBeGreaterThan(1_000);
    expect(probing.probes("Purchase")).toBeGreaterThan(1_000);
    expect(current.probes("Entity")).toBe(1);
    expect(current.probes("Purchase")).toBe(1);
    expect(
      current.nodes.some((node) => node["Node Type"] === "Hash Join"),
    ).toBe(true);
    expect(
      current.nodes.some((node) => node["CTE Name"] === "merged_entities"),
    ).toBe(true);
    expect(current.tempBlocks).toBe(0);
    expect(probing.buffers / current.buffers).toBeGreaterThanOrEqual(10);
  });
});
