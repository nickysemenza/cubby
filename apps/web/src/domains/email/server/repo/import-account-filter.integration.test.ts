import { BACKGROUND_ACCOUNT_LIMIT_MAX } from "@cubby/schemas/background-overview";
import { emailFiltersSchema } from "@cubby/schemas/email";
import { emailLinkState } from "@cubby/schemas/email-fields";
import {
  buildFiltersFromManifest,
  compileFilterCodec,
  filterGetterFromColumnFilters,
} from "@cubby/schemas/entity-definitions/list-filters";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { buildUnlinkedMailAccountsSql } from "~/domains/observability/server/repo/background-overview-inputs";
import { loadMailImportBucketContext } from "~/domains/purchase-import/server/repo/mail-import-run";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  emailPurchaseLink,
  orderMail,
  vendor,
} from "~/server/db/schema";

import { emailScaffold } from "./email";
import { UNLINKED_EMAIL_STATES } from "./import-order-email-sql";

const emailFilterSpecs = generatedEntityFilterCodecs.email;
const emailFilterCodec = compileFilterCodec(emailFilterSpecs);

/** Decode URL search params through the real list codec into server filters. */
function filtersFromUrlSearch(search: Record<string, string>) {
  const columnFilters = emailFilterCodec.decode(search);
  const raw = buildFiltersFromManifest(
    emailFilterSpecs,
    filterGetterFromColumnFilters(columnFilters),
  );
  return emailFiltersSchema.parse(raw);
}

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
};

function collectPlanNodes(root: PlanNode): PlanNode[] {
  const out: PlanNode[] = [root];
  for (const child of root.Plans ?? []) {
    out.push(...collectPlanNodes(child));
  }
  return out;
}

describe("importAccountId email list filter", () => {
  const ctx = withTestDb();

  it("matches the overview row's exact open email set across sender-only, stored-vendor, and mixed attribution", async () => {
    const q = getDb(ctx.db);

    const alex = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Alex Example",
      kind: "member",
    });
    const sam = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Sam Example",
      kind: "member",
    });

    const vendorAlpha = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Alpha Supply",
    });
    const vendorBeta = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Beta Outfitters",
    });
    await q
      .update(vendor)
      .set({
        orderEmailSenders: [
          "  Orders@Alpha-Supply.Example  ",
          "shipping@shared-sender.example",
          "",
        ],
      })
      .where(eq(vendor.id, vendorAlpha.id));
    await q
      .update(vendor)
      .set({
        orderEmailSenders: ["shipping@shared-sender.example"],
      })
      .where(eq(vendor.id, vendorBeta.id));

    const alexAlpha = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorAlpha.id,
      ledgerPartyId: alex.id,
    });
    const alexBeta = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorBeta.id,
      ledgerPartyId: alex.id,
    });
    const samAlpha = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorAlpha.id,
      ledgerPartyId: sam.id,
    });

    let msgSeq = 0;
    const insertMail = async (params: {
      ledgerPartyId: typeof alex.id;
      sender: string;
      subject: string;
      classification: "related" | "unrelated" | "uncertain" | null;
      linkState: "linked" | "none" | "suggested" | "dismissed" | "distinct";
      status?: "pending" | "unsettled" | "completed" | "excluded";
      attributedVendorId?: typeof vendorAlpha.id | null;
      projectionComputedAt?: Date | null;
      withOriginalVendorId?: typeof vendorAlpha.id | null;
      receivedAt?: Date;
    }) => {
      msgSeq += 1;
      const checksum = `${msgSeq}`.padStart(64, "0");
      let orderMailId: string | null = null;
      if (params.withOriginalVendorId !== undefined) {
        const [om] = await q
          .insert(orderMail)
          .values({
            ledgerPartyId: params.ledgerPartyId,
            vendorId: params.withOriginalVendorId,
            rawChecksum: checksum,
            hasRetainedText: true,
          })
          .returning({ id: orderMail.id });
        orderMailId = om!.id;
      }

      const row = await insertFieldsFixture(ctx.db, "email", {
        provider: "gmail",
        mailboxId: "synthetic-mailbox",
        messageId: `msg-import-acct-${msgSeq}`,
        checksum,
        ledgerPartyId: params.ledgerPartyId,
        sender: params.sender,
        subject: params.subject,
        receivedAt:
          params.receivedAt ?? new Date(Date.UTC(2026, 4, 1, 12, msgSeq, 0)),
        classification: params.classification,
        status: params.status ?? "pending",
        orderMailId,
      });
      await q
        .update(emailTable)
        .set({
          linkState: params.linkState,
          attributedVendorId: params.attributedVendorId ?? null,
          projectionComputedAt:
            params.projectionComputedAt === undefined
              ? new Date("2026-05-01T13:00:00Z")
              : params.projectionComputedAt,
        })
        .where(eq(emailTable.id, row.id));
      return row;
    };

    // 1. Sender-only related unlinked email for Alex -> Alpha (formatted From header,
    //    null attributedVendorId, null projectionComputedAt — omitted by vendorAccountId + linked=false).
    const alexSenderOnly = await insertMail({
      ledgerPartyId: alex.id,
      sender: '"Alpha Orders" <orders@alpha-supply.example>',
      subject: "Sender-only Alpha receipt",
      classification: "related",
      linkState: "none",
      status: "pending",
      attributedVendorId: null,
      projectionComputedAt: null,
    });

    // 2. Stored-vendor attributed related unlinked email (non-matching sender, suggested state).
    const alexStoredVendor = await insertMail({
      ledgerPartyId: alex.id,
      sender: "receipts@thirdparty-billing.example",
      subject: "Stored-vendor Alpha receipt",
      classification: "related",
      linkState: "suggested",
      status: "unsettled",
      attributedVendorId: vendorAlpha.id,
      withOriginalVendorId: vendorAlpha.id,
    });

    // 3. Shared-sender unattributed related email (dismissed linkState, excluded status -> still in openCount).
    const alexSharedSender = await insertMail({
      ledgerPartyId: alex.id,
      sender: "shipping@shared-sender.example",
      subject: "Shared sender notice",
      classification: "related",
      linkState: "dismissed",
      status: "excluded",
      attributedVendorId: null,
    });

    // 4. Stored vendor overrides sender fallback: sender matches Alpha, but attributedVendorId = Beta.
    //    Must appear ONLY in Beta, NEVER in Alpha.
    const alexAttributedBetaWithAlphaSender = await insertMail({
      ledgerPartyId: alex.id,
      sender: "orders@alpha-supply.example",
      subject: "Attributed to Beta despite Alpha sender",
      classification: "related",
      linkState: "distinct",
      status: "completed",
      attributedVendorId: vendorBeta.id,
      withOriginalVendorId: vendorBeta.id,
    });

    // Exclusions that must appear in NEITHER Alpha's overview count NOR its list:
    // 5. Another member's sender-only & stored-vendor emails (Sam).
    const samSenderOnly = await insertMail({
      ledgerPartyId: sam.id,
      sender: "orders@alpha-supply.example",
      subject: "Sam Alpha receipt",
      classification: "related",
      linkState: "none",
      attributedVendorId: null,
    });
    // 6. Linked email for Alex -> Alpha (backed by a real Purchase + EmailPurchaseLink).
    const linkedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorAlpha.id,
      vendorAccountId: alexAlpha.id,
      date: "2026-05-01",
      orderId: "SYN-LINKED-ALPHA-1",
    });
    const alexLinked = await insertMail({
      ledgerPartyId: alex.id,
      sender: "orders@alpha-supply.example",
      subject: "Linked Alpha receipt",
      classification: "related",
      linkState: "linked",
      status: "completed",
      attributedVendorId: vendorAlpha.id,
      withOriginalVendorId: vendorAlpha.id,
    });
    await q.insert(emailPurchaseLink).values({
      emailId: alexLinked.id,
      purchaseId: linkedPurchase.id,
      kind: "linked",
      source: "import",
      changed: false,
      ownerEligible: true,
    });
    // 7. Unrelated email for Alex -> Alpha.
    await insertMail({
      ledgerPartyId: alex.id,
      sender: "orders@alpha-supply.example",
      subject: "Unrelated Alpha newsletter",
      classification: "unrelated",
      linkState: "none",
      status: "completed",
      attributedVendorId: null,
    });
    // 8. Uncertain email for Alex -> Alpha.
    await insertMail({
      ledgerPartyId: alex.id,
      sender: "orders@alpha-supply.example",
      subject: "Uncertain Alpha message",
      classification: "uncertain",
      linkState: "none",
      status: "pending",
      attributedVendorId: null,
    });

    const bucketCtx = await loadMailImportBucketContext(
      ctx.db,
      UNLINKED_EMAIL_STATES,
    );
    const overviewRows = (
      await q.execute<{
        rowKind: "account" | "member";
        vendorAccountShortcode: string | null;
        waiting: number;
        triedNoOrder: number;
        failed: number;
        notImportable: number;
        openCount: number;
      }>(buildUnlinkedMailAccountsSql(BACKGROUND_ACCOUNT_LIMIT_MAX, bucketCtx))
    ).rows.filter((row) => row.rowKind === "account");

    const byAccount = new Map(
      overviewRows.map((row) => [row.vendorAccountShortcode, row]),
    );

    const expectedByAccount = [
      {
        account: alexAlpha,
        expectedIds: [
          alexSenderOnly.shortcode,
          alexStoredVendor.shortcode,
          alexSharedSender.shortcode,
        ],
      },
      {
        account: alexBeta,
        expectedIds: [
          alexSharedSender.shortcode,
          alexAttributedBetaWithAlphaSender.shortcode,
        ],
      },
      {
        account: samAlpha,
        expectedIds: [samSenderOnly.shortcode],
      },
    ];

    for (const { account, expectedIds } of expectedByAccount) {
      const overviewRow = byAccount.get(account.shortcode);
      expect(overviewRow).toBeDefined();
      const bucketSum =
        overviewRow!.waiting +
        overviewRow!.triedNoOrder +
        overviewRow!.failed +
        overviewRow!.notImportable;
      expect(overviewRow!.openCount).toBe(bucketSum);
      expect(overviewRow!.openCount).toBe(expectedIds.length);

      const filters = filtersFromUrlSearch({
        importAccountId: account.shortcode,
      });
      const listed = await emailScaffold.read(ctx.db, {
        filters,
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 50 },
      });
      expect(listed.count).toBe(overviewRow!.openCount);
      expect(listed.data.map((row) => row.id).sort()).toEqual(
        [...expectedIds].sort(),
      );
    }

    // Verify pagination and total count respect importAccountId.
    const alexAlphaFilters = filtersFromUrlSearch({
      importAccountId: alexAlpha.shortcode,
    });
    const page1 = await emailScaffold.read(ctx.db, {
      filters: alexAlphaFilters,
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 2 },
    });
    const page2 = await emailScaffold.read(ctx.db, {
      filters: alexAlphaFilters,
      sorts: [],
      pagination: { pageIndex: 1, pageSize: 2 },
    });
    expect(page1.count).toBe(3);
    expect(page2.count).toBe(3);
    expect(page1.data).toHaveLength(2);
    expect(page2.data).toHaveLength(1);
    expect([...page1.data, ...page2.data].map((row) => row.id).sort()).toEqual(
      [
        alexSenderOnly.shortcode,
        alexStoredVendor.shortcode,
        alexSharedSender.shortcode,
      ].sort(),
    );

    // Existing vendorAccountId scope stays unchanged: it omits sender-only mail
    // and keeps only stored-original / purchase-link mail.
    const legacyScoped = await emailScaffold.read(ctx.db, {
      filters: filtersFromUrlSearch({
        vendorAccountId: alexAlpha.shortcode,
        classification: "related",
        linked: "false",
      }),
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(legacyScoped.data.map((row) => row.id)).toEqual([
      alexStoredVendor.shortcode,
    ]);
  });

  it("drives selectively from the account into Email without scanning Email", async () => {
    const q = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Plan Member",
      kind: "member",
    });
    const targetVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Plan Store",
    });
    await q
      .update(vendor)
      .set({ orderEmailSenders: ["orders@plan-store.example"] })
      .where(eq(vendor.id, targetVendor.id));
    const targetAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: targetVendor.id,
      ledgerPartyId: member.id,
    });

    // Seed 2,000 unrelated noise emails + 2 matching emails so Postgres prefers
    // selective index probes over a sequential scan of Email.
    const baseTs = new Date("2026-01-01T00:00:00Z").toISOString();
    await q.execute(sql`
      WITH seeded AS (
        SELECT g, gen_random_uuid() AS id, 'EML-P' || lpad(g::text, 5, '0') AS shortcode
        FROM generate_series(1, 2000) g
      ),
      ent AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${"email"}, shortcode FROM seeded
        RETURNING id
      )
      INSERT INTO "Email" (
        id, shortcode, provider, "mailboxId", "messageId", checksum, "ledgerPartyId",
        sender, subject, "receivedAt", classification, status, "linkState", "attributedVendorId"
      )
      SELECT
        s.id,
        s.shortcode,
        ${"gmail"},
        ${"synthetic-plan-mailbox"},
        'msg-plan-' || s.g::text,
        lpad(s.g::text, 64, '0'),
        ${member.id}::uuid,
        CASE WHEN s.g = 1 THEN 'orders@plan-store.example' ELSE 'noise-' || s.g::text || '@other.example' END,
        'Synthetic Plan Mail ' || s.g::text,
        ${baseTs}::timestamp + (s.g * interval '1 minute'),
        CASE WHEN s.g <= 2 THEN ${mailboxClassification.enum.related} ELSE ${mailboxClassification.enum.unrelated} END,
        ${"pending"},
        ${emailLinkState.enum.none},
        CASE WHEN s.g = 2 THEN ${targetVendor.id}::uuid ELSE NULL END
      FROM seeded s
      JOIN ent e ON e.id = s.id
    `);
    await q.execute(sql`ANALYZE "Email"`);
    await q.execute(sql`ANALYZE "Vendor"`);
    await q.execute(sql`ANALYZE "VendorAccount"`);
    await q.execute(sql`ANALYZE "LedgerParty"`);

    const filters = filtersFromUrlSearch({
      importAccountId: targetAccount.shortcode,
    });
    const listContext = await emailScaffold.context(ctx.db, { filters });
    const whereClause = emailScaffold.where(filters, { context: listContext });
    const planResult = await q.execute<{
      "QUERY PLAN": { "Execution Time": number; Plan: PlanNode }[];
    }>(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT ${emailTable.id}
      FROM ${emailTable}
      WHERE ${whereClause}
      ORDER BY ${emailTable.receivedAt} DESC, ${emailTable.id} DESC
      LIMIT 50
    `);

    const plan = planResult.rows[0]!["QUERY PLAN"][0]!;
    const nodes = collectPlanNodes(plan.Plan);
    const emailSeqScans = nodes.filter(
      (node) =>
        node["Node Type"] === "Seq Scan" && node["Relation Name"] === "Email",
    );
    expect(emailSeqScans).toEqual([]);
  });
});
