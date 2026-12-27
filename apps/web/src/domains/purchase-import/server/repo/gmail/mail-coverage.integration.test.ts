import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql, type SQL } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { currentMailSourceSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { SENDER_EVIDENCE_PREVIEW_LIMIT } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { account } from "~/server/db/auth.schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import {
  decision,
  email as emailTable,
  orderMailEvent,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  coverageEvidenceAndCountsQuerySql,
  readMailCoverage,
  type CoverageEvidenceOptions,
} from "./mail-coverage";

const mcpCoverageOut = z.looseObject({
  mailboxes: z.array(z.looseObject({ mailboxId: z.string() })),
  rows: z.array(
    z.looseObject({
      key: z.string(),
      vendorId: z.string(),
      vendorName: z.string(),
      state: z.string(),
      unallocatedCharges: z.looseObject({ count: z.number() }),
    }),
  ),
  senderAttributions: z.array(z.unknown()),
  senderCoverage: z.array(z.unknown()),
  unmatchedMerchants: z.array(z.unknown()),
  orderCoverageLeads: z.array(z.unknown()),
  unresolvedEmails: z.array(z.unknown()),
  summary: z.looseObject({
    totalRows: z.number(),
    unmatchedMerchantCount: z.number(),
    orderCoverageLeadCount: z.number(),
    unresolvedEmailCount: z.number(),
    truncatedSections: z.array(z.string()),
  }),
  pageSize: z.number(),
  nextCursor: z.string().nullable(),
  totalCount: z.number(),
});

describe("mail coverage bounding, pagination and filtering", () => {
  const ctx = withTestDb("mcp");
  const mailboxId = "synthetic-coverage-mailbox";

  beforeEach(() => {
    setCfEnv(fromPartial<Env>({}));
  });
  afterEach(() => setCfEnv(undefined));

  const callMcpCoverage = async (input: Record<string, unknown> = {}) => {
    const request = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    return callMcpTool(
      createMcpServer(),
      "purchase_import_read",
      { action: "mail_coverage", input },
      request,
      { entityKernel: entityKernelContextSchema.parse(request) },
    );
  };

  it("bounds MCP mail_coverage under 100 KB with cursor pagination, filters, and full web parity", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic coverage member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: "synthetic-google-account",
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      accessToken: "synthetic-access",
      refreshToken: "synthetic-refresh",
    });
    const bankAccount = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: {
        kind: "credit_card",
        network: "visa",
      },
      ledgerPartyId: party.id,
    });

    // Seed 60 Vendors: first 2 have matching unallocated charges, some have
    // website domains, rest have no search identity.
    const vendors = [];
    for (let i = 0; i < 60; i++) {
      const padded = String(i).padStart(2, "0");
      const v = await insertWithShortcode(ctx.db, "vendor", {
        name: `Synthetic Vendor ${padded}`,
        website: i % 3 === 0 ? `https://vendor${padded}.example` : null,
      });
      vendors.push(v);
    }

    // Two unallocated charges matching Synthetic Vendor 05 and Synthetic Vendor 12,
    // plus 4 unmatched merchant charges.
    await seedBankTransaction(ctx.db, {
      accountId: bankAccount.id,
      amount: 12_500n,
      merchant: "Synthetic Vendor 05",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-09-02",
    });
    await seedBankTransaction(ctx.db, {
      accountId: bankAccount.id,
      amount: 4_500n,
      merchant: "Synthetic Vendor 12",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-09-03",
    });
    for (let i = 0; i < 4; i++) {
      await seedBankTransaction(ctx.db, {
        accountId: bankAccount.id,
        amount: BigInt(1_000 * (i + 1)),
        merchant: `Synthetic Unmatched Merchant ${i}`,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-09-04",
      });
    }

    // Four unlinked shop order email leads.
    for (let i = 0; i < 4; i++) {
      await insertWithShortcode(ctx.db, "shopOrder", {
        ledgerPartyId: party.id,
        vendorId: vendors[i]!.id,
        source: "email",
        shopOrderId: `SYN-LEAD-${i}`,
        displayName: vendors[i]!.name,
        sellerName: vendors[i]!.name,
        sellerDomain: `vendor0${i}.example`,
        placedAt: new Date(`2026-09-0${i + 1}T12:00:00Z`),
        rawPayload: {},
      });
    }

    // Three retained related Emails with no resolved Vendor (sellerUnresolved).
    for (let i = 0; i < 3; i++) {
      const retained = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: `synthetic-unresolved-${i}`,
        checksum: String(i + 1).repeat(64),
        sender: `orders@unknown-shop-${i}.example`,
        subject: `Synthetic order #${i}`,
        receivedAt: new Date(`2026-09-0${i + 1}T10:00:00Z`),
      });
      await getDb(ctx.db)
        .update(emailTable)
        .set({ classification: "related" })
        .where(eq(emailTable.id, retained.emailId));
    }

    // 1. Default MCP call: bounded to 25 urgency-sorted rows, compact envelope, <100 KB,
    // and bounded SQL query count (no duplicate scans or omitted-section queries).
    // Local Postgres has originStatementTimeoutMs=0 so interactive read budgeting wraps each
    // logical statement in BEGIN / set_config / query / COMMIT (3 statements per query).
    const { result: page1Raw, queryCount: mcpWireQueryCount } =
      await withDatabaseOperationMetrics(async (metrics) => ({
        result: await callMcpCoverage(),
        queryCount: metrics.queryCount,
      }));
    expect(mcpWireQueryCount).toBeLessThanOrEqual(39);
    expect(page1Raw.isError).not.toBe(true);
    const page1Bytes = Buffer.byteLength(
      JSON.stringify(page1Raw.structuredContent),
      "utf8",
    );
    expect(page1Bytes).toBeLessThan(50_000);
    const page1 = mcpCoverageOut.parse(page1Raw.structuredContent);
    expect(page1.pageSize).toBe(25);
    expect(page1.rows).toHaveLength(25);
    expect(page1.totalCount).toBe(60);
    expect(page1.nextCursor).toEqual(expect.any(String));
    // Urgency sorting places unallocated-charge vendors at the very top of page 1.
    expect(page1.rows[0]?.vendorId).toBe(vendors[5]!.shortcode);
    expect(page1.rows[1]?.vendorId).toBe(vendors[12]!.shortcode);
    // Bulky secondary arrays are omitted by default, while summary reports exact counts.
    expect(page1.senderAttributions).toEqual([]);
    expect(page1.senderCoverage).toEqual([]);
    expect(page1.unmatchedMerchants).toEqual([]);
    expect(page1.orderCoverageLeads).toEqual([]);
    expect(page1.unresolvedEmails).toEqual([]);
    expect(page1.summary).toMatchObject({
      totalRows: 60,
      unmatchedMerchantCount: 4,
      orderCoverageLeadCount: 4,
      unresolvedEmailCount: 3,
    });
    expect(page1.summary.truncatedSections).toEqual(
      expect.arrayContaining([
        "senderAttributions",
        "unmatchedMerchants",
        "orderCoverageLeads",
        "unresolvedEmails",
      ]),
    );

    // 2. Walk cursor pages until exhausted: every Vendor appears exactly once.
    const seenVendorIds = new Set(page1.rows.map((row) => row.vendorId));
    let cursor = page1.nextCursor;
    let pages = 1;
    while (cursor) {
      const nextRaw = await callMcpCoverage({ cursor, pageSize: 25 });
      expect(nextRaw.isError).not.toBe(true);
      const next = mcpCoverageOut.parse(nextRaw.structuredContent);
      for (const row of next.rows) seenVendorIds.add(row.vendorId);
      cursor = next.nextCursor;
      pages += 1;
    }
    expect(pages).toBe(3);
    expect(seenVendorIds.size).toBe(60);

    // 3. Targeted filters: vendorId, view="charges", include + detailLimit.
    const singleVendorRaw = await callMcpCoverage({
      vendorId: vendors[5]!.shortcode,
      include: ["orderCoverageLeads", "unmatchedMerchants", "unresolvedEmails"],
      detailLimit: 2,
    });
    expect(singleVendorRaw.isError).not.toBe(true);
    const singleVendor = mcpCoverageOut.parse(
      singleVendorRaw.structuredContent,
    );
    expect(singleVendor.rows).toHaveLength(1);
    expect(singleVendor.rows[0]?.vendorId).toBe(vendors[5]!.shortcode);
    expect(singleVendor.totalCount).toBe(1);
    expect(singleVendor.nextCursor).toBeNull();
    expect(singleVendor.unmatchedMerchants).toHaveLength(2);
    expect(singleVendor.unresolvedEmails).toHaveLength(2);
    expect(singleVendor.summary.unmatchedMerchantCount).toBe(4);
    expect(singleVendor.summary.unresolvedEmailCount).toBe(3);

    const chargesViewRaw = await callMcpCoverage({ view: "charges" });
    const chargesView = mcpCoverageOut.parse(chargesViewRaw.structuredContent);
    expect(chargesView.totalCount).toBe(2);
    expect(chargesView.rows.map((row) => row.vendorId)).toEqual([
      vendors[5]!.shortcode,
      vendors[12]!.shortcode,
    ]);

    // 4. Direct MCP-shaped and Web UI calls (`readMailCoverage`) stay within the
    // consolidated logical SQL statement budget (<= 13 queries) and have exact
    // summary parity.
    const mcpDirect = await withDatabaseOperationMetrics(async (metrics) => ({
      coverage: await readMailCoverage(
        ctx.db,
        ctx.actor.userId,
        resolveVendorNames,
        {
          include: [],
          offset: 0,
          limit: 25,
          detailLimit: 20,
        },
      ),
      queryCount: metrics.queryCount,
    }));
    expect(mcpDirect.queryCount).toBeLessThanOrEqual(13);

    const full = await withDatabaseOperationMetrics(async (metrics) => ({
      coverage: await readMailCoverage(
        ctx.db,
        ctx.actor.userId,
        resolveVendorNames,
      ),
      queryCount: metrics.queryCount,
    }));
    expect(full.coverage.rows).toHaveLength(60);
    expect(full.coverage.unmatchedMerchants).toHaveLength(4);
    expect(full.coverage.orderCoverageLeads).toHaveLength(4);
    expect(full.coverage.unresolvedEmails).toHaveLength(3);
    expect(full.coverage.summary?.totalRows).toBe(60);
    expect(full.queryCount).toBeLessThanOrEqual(13);
    // Exact discovery & summary parity between MCP default and Web full.
    expect(page1.summary.totalRows).toBe(full.coverage.summary?.totalRows);
    expect(page1.summary.unmatchedMerchantCount).toBe(
      full.coverage.summary?.unmatchedMerchantCount,
    );
    expect(page1.summary.orderCoverageLeadCount).toBe(
      full.coverage.summary?.orderCoverageLeadCount,
    );
    expect(page1.summary.unresolvedEmailCount).toBe(
      full.coverage.summary?.unresolvedEmailCount,
    );
    expect(mcpDirect.coverage.summary).toEqual(
      full.coverage.summary && {
        ...full.coverage.summary,
        senderAttributionCount: null,
        truncatedSections: [
          "senderAttributions",
          "unmatchedMerchants",
          "orderCoverageLeads",
          "unresolvedEmails",
        ],
      },
    );
  });
});

/**
 * Exact pre-change `loadCoverageEvidenceAndCounts` SQL (materializing all
 * mailboxes' `accepted_raw` and `link_decisions` before filtering inside
 * `evidence`) kept as a reference oracle for row-for-row parity and buffer
 * budget checks.
 */
function legacyCoverageEvidenceAndCountsQuerySql(
  options: CoverageEvidenceOptions,
): SQL {
  const mailboxFilter = options.mailboxId
    ? sql`AND e."mailboxId" = ${options.mailboxId}`
    : sql``;
  const acceptedMailboxFilter = options.mailboxId
    ? sql`WHERE a."mailboxId" = ${options.mailboxId}`
    : sql``;
  const linkMailboxFilter = options.mailboxId
    ? sql`AND coalesce(alt_e."mailboxId", ld."mailboxId") = ${options.mailboxId}`
    : sql``;
  const assignmentChannelSql = sqlEnumConstant(
    decisionChannel,
    decisionChannel.enum.assignment,
  );
  const setKindSql = sqlEnumConstant(decisionKind, decisionKind.enum.set);
  const memberActorSql = sqlEnumConstant(
    decisionActorKind,
    decisionActorKind.enum.member,
  );
  const senderEvidenceCte = options.needFullSenderAttributions
    ? sql`,
    distinct_sender_evidence AS (
      SELECT DISTINCT
        a."senderAddress" AS sender,
        a."emailShortcode" AS "emailId",
        a."purchaseShortcode" AS "purchaseId",
        a."purchaseVendorShortcode" AS "vendorId",
        a."purchaseVendorName" AS "vendorName"
      FROM accepted_raw a
      WHERE a."vendorLive"
        AND a."checksumMatch"
        AND a."senderAddress" IS NOT NULL
    ),
    numbered_sender_evidence AS (
      SELECT
        sender,
        "emailId",
        "purchaseId",
        "vendorId",
        "vendorName",
        row_number() OVER (
          PARTITION BY sender
          ORDER BY "emailId", "purchaseId", "vendorId", "vendorName"
        ) AS rn
      FROM distinct_sender_evidence
    ),
    sender_evidence_rows AS (
      SELECT
        sender,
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
      FROM numbered_sender_evidence
      GROUP BY sender
    )`
    : options.vendorSenders.length > 0
      ? sql`,
    distinct_sender_evidence AS (
      SELECT DISTINCT
        a."senderAddress" AS sender,
        a."emailShortcode" AS "emailId",
        a."purchaseShortcode" AS "purchaseId",
        a."purchaseVendorShortcode" AS "vendorId",
        a."purchaseVendorName" AS "vendorName"
      FROM accepted_raw a
      WHERE a."vendorLive"
        AND a."checksumMatch"
        AND a."senderAddress" = ANY(${textArrayParam(options.vendorSenders)})
    ),
    sender_evidence_rows AS (
      SELECT
        sender,
        count(*)::int AS "evidenceCount",
        array_agg(DISTINCT "vendorId") AS "vendorIds"
      FROM distinct_sender_evidence
      GROUP BY sender
    )`
      : sql``;
  const senderEvidenceSelect =
    options.needFullSenderAttributions || options.vendorSenders.length > 0
      ? sql`COALESCE((SELECT jsonb_agg(row_to_json(se)::jsonb) FROM sender_evidence_rows se), '[]'::jsonb)`
      : sql`'[]'::jsonb`;

  return sql`
    WITH accepted_raw AS MATERIALIZED (
      SELECT
        e.id AS "emailId",
        e.shortcode AS "emailShortcode",
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId" AS "memberId",
        e.sender AS sender,
        ${senderAddressSql(sql`e.sender`)} AS "senderAddress",
        e.classification AS classification,
        e."contentClearedAt" AS "contentClearedAt",
        e."orderMailId" AS "orderMailId",
        om."vendorId" AS "omVendorId",
        p.id AS "purchaseId",
        p.shortcode AS "purchaseShortcode",
        p."vendorId" AS "purchaseVendorId",
        v.shortcode AS "purchaseVendorShortcode",
        v.name AS "purchaseVendorName",
        (v.id IS NOT NULL) AS "vendorLive",
        ${currentMailSourceSql(sql`accepted`, sql`e`)} AS "checksumMatch"
      FROM (
        SELECT
          observation."emailId",
          observation."ledgerPartyId",
          observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", observation."purchaseId") AS "boundPurchaseId"
        FROM "SourceOrderObservation" observation
        LEFT JOIN "Entity" owner
          ON owner.id = observation."purchaseId"
          AND owner."mergedIntoId" IS NOT NULL
        WHERE observation."emailId" IS NOT NULL
        UNION ALL
        SELECT
          observation."emailId",
          observation."ledgerPartyId",
          observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS "boundPurchaseId"
        FROM "Decision" reimport
        JOIN "SourceOrderObservation" observation
          ON observation.id = (reimport.value->>'observationId')::uuid
        LEFT JOIN "Entity" owner
          ON owner.id = (reimport.value->>'purchaseId')::uuid
          AND owner."mergedIntoId" IS NOT NULL
        WHERE reimport.channel = ${assignmentChannelSql}
          AND reimport.field = 'reimport-purchase'
          AND reimport.kind = ${setKindSql}
          AND reimport.value->>'observationId' IS NOT NULL
          AND observation."emailId" IS NOT NULL
      ) accepted
      JOIN "Email" e
        ON e.id = accepted."emailId"
        AND e."ledgerPartyId" = accepted."ledgerPartyId"
        AND ${notDeleted("e")}
      JOIN "Purchase" p
        ON p.id = accepted."boundPurchaseId"
        AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId"
        AND ${notDeleted("account")}
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId"
        AND om."ledgerPartyId" = e."ledgerPartyId"
      LEFT JOIN "Vendor" v
        ON v.id = p."vendorId"
        AND ${notDeleted("v")}
      WHERE account."ledgerPartyId" IS NULL
        OR account."ledgerPartyId" = e."ledgerPartyId"
    ),
    link_decisions AS (
      SELECT DISTINCT ON (holder.id, coalesce(target."mergedIntoId", split_part(d.field, ':', 2)::uuid), (d.value->>'eventId')::uuid)
        holder.id AS "emailId",
        holder."mailboxId" AS "mailboxId",
        holder."ledgerPartyId" AS "memberId",
        holder.sender AS sender,
        holder.classification AS classification,
        holder."contentClearedAt" AS "contentClearedAt",
        holder."orderMailId" AS "orderMailId",
        original."vendorId" AS "omVendorId",
        live_purchase.id AS "purchaseId",
        live_purchase.shortcode AS "purchaseShortcode",
        live_purchase."vendorId" AS "purchaseVendorId",
        live_purchase."vendorAccountId" AS "vendorAccountId",
        ev.id AS "evId",
        ev."orderMailId" AS "evOrderMailId",
        ev."supersededAt" AS "evSupersededAt",
        d.value->>'decision' AS decision,
        coalesce(
          d.value->>'authority',
          CASE WHEN d."actorKind" = ${memberActorSql}
            THEN ${feedbackAuthority.enum.member}
            ELSE ${feedbackAuthority.enum.automatic}
          END
        ) AS authority,
        (
          (d.value->>'active')::boolean IS DISTINCT FROM false
          AND live_purchase.id IS NOT NULL
          AND holder.id IS NOT NULL
          AND (
            d."actorKind" = ${memberActorSql}
            OR (
              ev.id IS NOT NULL
              AND ev."orderMailId" = (d.value->>'originalId')::uuid
              AND ev."supersededAt" IS NULL
            )
          )
        ) AS active
      FROM "DecisionCurrentState" d
      LEFT JOIN "Entity" target
        ON target.id = split_part(d.field, ':', 2)::uuid
        AND target."mergedIntoId" IS NOT NULL
      LEFT JOIN "OrderMailEvent" ev
        ON ev.id = (d.value->>'eventId')::uuid
      LEFT JOIN "OrderMail" original
        ON original.id = (d.value->>'originalId')::uuid
      LEFT JOIN "Email" holder
        ON holder."orderMailId" = original.id
        AND holder."ledgerPartyId" = original."ledgerPartyId"
        AND ${notDeleted("holder")}
      LEFT JOIN "Purchase" live_purchase
        ON live_purchase.id = coalesce(target."mergedIntoId", split_part(d.field, ':', 2)::uuid)
        AND ${notDeleted("live_purchase")}
      WHERE d.channel = ${assignmentChannelSql}
        AND d.field LIKE 'link:%'
        AND d."subjectType" = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)}
        AND d.kind = ${setKindSql}
      ORDER BY
        holder.id,
        coalesce(target."mergedIntoId", split_part(d.field, ':', 2)::uuid),
        (d.value->>'eventId')::uuid,
        (
          (d.value->>'active')::boolean IS DISTINCT FROM false
          AND live_purchase.id IS NOT NULL
          AND holder.id IS NOT NULL
          AND (
            d."actorKind" = ${memberActorSql}
            OR (
              ev.id IS NOT NULL
              AND ev."orderMailId" = (d.value->>'originalId')::uuid
              AND ev."supersededAt" IS NULL
            )
          )
        ) DESC,
        (
          coalesce(
            d.value->>'authority',
            CASE WHEN d."actorKind" = ${memberActorSql}
              THEN ${feedbackAuthority.enum.member}
              ELSE ${feedbackAuthority.enum.automatic}
            END
          ) = ${feedbackAuthority.enum.member}
        ) DESC,
        d.at DESC,
        d."decisionId" DESC
    ),
    evidence AS MATERIALIZED (
      SELECT
        "emailId",
        "mailboxId",
        "memberId",
        sender,
        classification,
        "contentClearedAt",
        "orderMailId",
        "omVendorId",
        "purchaseId",
        "purchaseShortcode",
        "purchaseVendorId",
        bool_or("isAccepted") AS "isAccepted"
      FROM (
        SELECT
          a."emailId",
          a."mailboxId",
          a."memberId",
          a.sender,
          a.classification,
          a."contentClearedAt",
          a."orderMailId",
          a."omVendorId",
          a."purchaseId",
          a."purchaseShortcode",
          a."purchaseVendorId",
          true AS "isAccepted"
        FROM accepted_raw a
        ${acceptedMailboxFilter}
        UNION ALL
        SELECT
          coalesce(alt_e.id, ld."emailId") AS "emailId",
          coalesce(alt_e."mailboxId", ld."mailboxId") AS "mailboxId",
          coalesce(alt_e."ledgerPartyId", ld."memberId") AS "memberId",
          coalesce(alt_e.sender, ld.sender) AS sender,
          coalesce(alt_e.classification, ld.classification) AS classification,
          coalesce(alt_e."contentClearedAt", ld."contentClearedAt") AS "contentClearedAt",
          coalesce(alt_e."orderMailId", ld."orderMailId") AS "orderMailId",
          coalesce(alt_om."vendorId", ld."omVendorId") AS "omVendorId",
          ld."purchaseId",
          ld."purchaseShortcode",
          ld."purchaseVendorId",
          (ld.decision = ${emailLinkEvidenceKind.enum.accepted}) AS "isAccepted"
        FROM link_decisions ld
        LEFT JOIN "OrderMail" alt_om
          ON alt_om.id = CASE WHEN ld."evOrderMailId" IS DISTINCT FROM ld."orderMailId" THEN ld."evOrderMailId" END
        LEFT JOIN "Email" alt_e
          ON alt_e."orderMailId" = alt_om.id
          AND alt_e."ledgerPartyId" = alt_om."ledgerPartyId"
          AND ${notDeleted("alt_e")}
        LEFT JOIN "VendorAccount" account
          ON account.id = ld."vendorAccountId"
          AND ${notDeleted("account")}
        WHERE ld.active
          AND ld."evId" IS NOT NULL
          AND (ld."evOrderMailId" = ld."orderMailId" OR alt_e.id IS NOT NULL)
          AND ld.decision IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
          AND (ld."evSupersededAt" IS NULL OR ld.authority = ${feedbackAuthority.enum.member})
          AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = coalesce(alt_e."ledgerPartyId", ld."memberId"))
          ${linkMailboxFilter}
      ) raw_evidence
      GROUP BY
        "emailId",
        "mailboxId",
        "memberId",
        sender,
        classification,
        "contentClearedAt",
        "orderMailId",
        "omVendorId",
        "purchaseId",
        "purchaseShortcode",
        "purchaseVendorId"
    ),
    evidence_by_email AS MATERIALIZED (
      SELECT "emailId", bool_or("isAccepted") AS "isAccepted"
      FROM evidence
      GROUP BY "emailId"
    )
    ${senderEvidenceCte},
    mailbox_totals AS (
      SELECT
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId"::text AS "memberId",
        count(*) FILTER (WHERE e.status = ${emailStatus.enum.pending})::int AS pending,
        count(*) FILTER (WHERE e.status = ${emailStatus.enum.unsettled})::int AS unsettled,
        count(*) FILTER (WHERE coalesce(ev."isAccepted", false))::int AS imported,
        count(*) FILTER (
          WHERE e.classification = ${mailboxClassification.enum.related}
            AND om.id IS NOT NULL
            AND e."contentClearedAt" IS NULL
            AND om."vendorId" IS NULL
            AND ev."emailId" IS NULL
        )::int AS "sellerUnresolved",
        count(*)::int AS scanned,
        count(*) FILTER (WHERE e.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE om.id IS NOT NULL AND e."contentClearedAt" IS NULL)::int AS retained
      FROM "Email" e
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId"
        AND om."ledgerPartyId" = e."ledgerPartyId"
      LEFT JOIN evidence_by_email ev ON ev."emailId" = e.id
      WHERE ${notDeleted("e")}
        ${mailboxFilter}
      GROUP BY e."mailboxId", e."ledgerPartyId"
    ),
    observed_rows AS (
      SELECT
        em."mailboxId" AS "mailboxId",
        em."ledgerPartyId"::text AS "memberId",
        ${senderAddressSql(sql`em.sender`)} AS sender,
        em."omVendorId"::text AS "vendorId",
        count(*) FILTER (WHERE em.classification = ${mailboxClassification.enum.related})::int AS related,
        0::int AS "linkedEmails",
        0::int AS imported,
        0::int AS "sellerUnresolved",
        count(*)::int AS scanned,
        count(*) FILTER (WHERE em.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE em."omId" IS NOT NULL AND em."contentClearedAt" IS NULL)::int AS retained
      FROM (
        SELECT
          e.id,
          e."mailboxId",
          e."ledgerPartyId",
          e.sender,
          e.classification,
          e."contentClearedAt",
          om.id AS "omId",
          om."vendorId" AS "omVendorId"
        FROM "Email" e
        LEFT JOIN "OrderMail" om
          ON om.id = e."orderMailId"
          AND om."ledgerPartyId" = e."ledgerPartyId"
        WHERE ${notDeleted("e")}
          ${mailboxFilter}
        OFFSET 0
      ) em
      WHERE (em."omVendorId" IS NOT NULL OR em.classification = ${mailboxClassification.enum.related})
      GROUP BY 1, 2, 3, 4
    ),
    linked_rows AS (
      SELECT
        ev."mailboxId" AS "mailboxId",
        ev."memberId"::text AS "memberId",
        ev."purchaseVendorId"::text AS "vendorId",
        ev.sender AS sender,
        ev."omVendorId"::text AS "attributedVendorId",
        count(DISTINCT ev."emailId") FILTER (WHERE ev.classification IS NOT NULL)::int AS classified,
        count(DISTINCT ev."emailId") FILTER (WHERE ev."orderMailId" IS NOT NULL AND ev."contentClearedAt" IS NULL)::int AS retained,
        count(DISTINCT ev."emailId")::int AS emails,
        array_agg(DISTINCT ev."purchaseShortcode") AS "purchaseIds"
      FROM evidence ev
      GROUP BY ev."mailboxId", ev."memberId", ev."purchaseVendorId", ev.sender, ev."omVendorId"
    )
    SELECT
      COALESCE((SELECT jsonb_agg(row_to_json(m)::jsonb) FROM mailbox_totals m), '[]'::jsonb) AS "mailboxTotals",
      COALESCE((SELECT jsonb_agg(row_to_json(o)::jsonb) FROM observed_rows o), '[]'::jsonb) AS observed,
      COALESCE((SELECT jsonb_agg(row_to_json(l)::jsonb) FROM linked_rows l), '[]'::jsonb) AS linked,
      '[]'::jsonb AS "unresolvedEmails",
      ${senderEvidenceSelect} AS "senderEvidence"
  `;
}

type PlanNode = {
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
};

describe("mail-coverage early mailbox scoping", () => {
  const ctx = withTestDb();

  function sortCoverageRow(raw: Record<string, unknown>) {
    const sortByKey = (arr: unknown) =>
      Array.isArray(arr)
        ? [...arr].sort((a, b) =>
            JSON.stringify(a).localeCompare(JSON.stringify(b)),
          )
        : arr;
    return {
      mailboxTotals: sortByKey(raw.mailboxTotals),
      observed: sortByKey(raw.observed),
      linked: sortByKey(raw.linked),
      unresolvedEmails: sortByKey(raw.unresolvedEmails),
      senderEvidence: sortByKey(raw.senderEvidence),
    };
  }

  it("matches the legacy SQL row-for-row across mailboxes, shared cross-mailbox senders, merged purchases, soft deletes, NULLs, and cross-holder link decisions", async () => {
    const q = getDb(ctx.db);
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Coverage A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Coverage B",
      kind: "member",
    });

    const vendorA = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Cov Vendor A",
      orderEmailSenders: ["shared@cross.example"],
    });
    const vendorB = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Cov Vendor B",
    });
    const vendorDeleted = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Cov Deleted Vendor",
      deletedAt: new Date("2026-05-01T00:00:00Z"),
    });

    const pA = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorA.id,
      orderId: "SYN-COV-A",
    });
    const pB = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorB.id,
      orderId: "SYN-COV-B",
    });
    const pDelVendor = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorDeleted.id,
      orderId: "SYN-COV-DEL-V",
    });

    // Merged purchase pair for both accepted_raw and competing link_decisions.
    const pAbsorbed = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorA.id,
      orderId: "SYN-COV-ABS",
      deletedAt: new Date("2026-05-02T00:00:00Z"),
    });
    const pSurvivor = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorB.id,
      orderId: "SYN-COV-SURV",
    });
    await q
      .update(entityIdentity)
      .set({ mergedIntoId: pSurvivor.id })
      .where(eq(entityIdentity.id, pAbsorbed.id));

    const mailSharedA = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: memberA.id,
      vendorId: vendorA.id,
      mailboxId: "mbox-a",
      messageId: "cov-shared-a",
      sender: "Shared <shared@cross.example>",
      subject: "Order A",
      rawChecksum: "1".repeat(64),
    });
    const mailSharedB = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: memberB.id,
      vendorId: vendorB.id,
      mailboxId: "mbox-b",
      messageId: "cov-shared-b",
      sender: "shared@cross.example",
      subject: "Order B",
      rawChecksum: "2".repeat(64),
    });
    const mailOtherB = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: memberB.id,
      vendorId: vendorB.id,
      mailboxId: "mbox-b",
      messageId: "cov-other-b",
      sender: "orders@only-b.example",
      subject: "Only B",
      rawChecksum: "3".repeat(64),
    });
    const mailLinkA = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: memberA.id,
      vendorId: vendorA.id,
      mailboxId: "mbox-a",
      messageId: "cov-link-a",
      sender: "links@shop-a.example",
      subject: "Link A",
      rawChecksum: "4".repeat(64),
    });
    // Cross-holder link: original OrderMail is in mbox-b, but event's OrderMail is in mbox-a!
    const mailAltOrigB = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: memberA.id,
      vendorId: vendorA.id,
      mailboxId: "mbox-b",
      messageId: "cov-alt-orig-b",
      sender: "alt@shop-a.example",
      subject: "Alt Orig B",
      rawChecksum: "5".repeat(64),
    });
    const mailAltTargetA = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: memberA.id,
      vendorId: vendorA.id,
      mailboxId: "mbox-a",
      messageId: "cov-alt-target-a",
      sender: "alt@shop-a.example",
      subject: "Alt Target A",
      rawChecksum: "6".repeat(64),
    });
    const mailNullSenderA = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: memberA.id,
      provider: "gmail",
      mailboxId: "mbox-a",
      messageId: "cov-null-a",
      sender: null,
      subject: "Null Sender",
      checksum: "7".repeat(64),
      status: "completed",
    });
    const mailDeletedA = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: memberA.id,
      mailboxId: "mbox-a",
      messageId: "cov-del-a",
      sender: "deleted@shop-a.example",
      subject: "Deleted",
      rawChecksum: "8".repeat(64),
    });
    await q
      .update(emailTable)
      .set({ deletedAt: new Date("2026-05-03T00:00:00Z") })
      .where(eq(emailTable.id, mailDeletedA.emailId));

    const readyExtraction = {
      status: "ready" as const,
      candidate: {
        orderId: "SYN-COV",
        orderedAt: "2026-10-01",
        merchant: "Synthetic Store",
        currency: "USD",
        printedGrandTotal: 10,
        lines: [
          {
            title: "Synthetic item",
            amount: 10,
            lineKind: "principal" as const,
          },
        ],
        payments: [],
      },
    };
    // Accepted observations across both mailboxes (including shared sender in both!).
    await q.insert(sourceOrderObservation).values([
      {
        ledgerPartyId: memberA.id,
        purchaseId: pA.id,
        vendorId: vendorA.id,
        emailId: mailSharedA.emailId,
        orderKey: "cov-ok-1",
        sourceKind: "email",
        sourceExternalKey: "cov-ext-1",
        checksum: "1".repeat(64),
        contentFingerprint: "1".repeat(64),
        productBindings: [],
        extraction: readyExtraction,
      },
      {
        ledgerPartyId: memberB.id,
        purchaseId: pB.id,
        vendorId: vendorB.id,
        emailId: mailSharedB.emailId,
        orderKey: "cov-ok-2",
        sourceKind: "email",
        sourceExternalKey: "cov-ext-2",
        checksum: "2".repeat(64),
        contentFingerprint: "2".repeat(64),
        productBindings: [],
        extraction: readyExtraction,
      },
      {
        ledgerPartyId: memberB.id,
        purchaseId: pAbsorbed.id,
        vendorId: vendorA.id,
        emailId: mailOtherB.emailId,
        orderKey: "cov-ok-3",
        sourceKind: "email",
        sourceExternalKey: "cov-ext-3",
        checksum: "3".repeat(64),
        contentFingerprint: "3".repeat(64),
        productBindings: [],
        extraction: readyExtraction,
      },
      {
        ledgerPartyId: memberA.id,
        purchaseId: pDelVendor.id,
        vendorId: vendorDeleted.id,
        emailId: mailNullSenderA.id,
        orderKey: "cov-ok-4",
        sourceKind: "email",
        sourceExternalKey: "cov-ext-4",
        checksum: "7".repeat(64),
        contentFingerprint: "7".repeat(64),
        productBindings: [],
        extraction: readyExtraction,
      },
    ]);

    // Link decisions:
    // 1. Competing decisions on merged purchase for mailLinkA (older 'linked' on absorbed, newer 'dismissed' on survivor -> dismissed wins!).
    const [evLinkA] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: mailLinkA.id,
        event: "placed",
        orderId: "SYN-COV-SURV",
        sourceKey: "cov-ev-link-a",
      })
      .returning();
    await q.insert(decision).values([
      {
        channel: "assignment",
        subject: `email:${mailLinkA.id}`,
        slot: `link:${pAbsorbed.id}:${evLinkA!.id}`,
        field: `link:${pAbsorbed.id}:${evLinkA!.id}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: {
          eventId: evLinkA!.id,
          originalId: mailLinkA.id,
          purchaseId: pAbsorbed.id,
          decision: "linked",
          active: true,
        },
      },
      {
        channel: "assignment",
        subject: `email:${mailLinkA.id}`,
        slot: `link:${pSurvivor.id}:${evLinkA!.id}`,
        field: `link:${pSurvivor.id}:${evLinkA!.id}`,
        kind: "set",
        actorKind: "member",
        at: new Date("2026-06-02T00:00:00Z"),
        value: {
          eventId: evLinkA!.id,
          originalId: mailLinkA.id,
          purchaseId: pSurvivor.id,
          decision: "dismissed",
          active: true,
        },
      },
    ]);

    // 2. Active cross-holder member link: original in mbox-b, event in mbox-a -> must show up in mbox-a!
    const [evAltA] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: mailAltTargetA.id,
        event: "placed",
        orderId: "SYN-COV-A",
        sourceKey: "cov-ev-alt-a",
      })
      .returning();
    await q.insert(decision).values({
      channel: "assignment",
      subject: `email:${mailAltOrigB.id}`,
      slot: `link:${pA.id}:${evAltA!.id}`,
      field: `link:${pA.id}:${evAltA!.id}`,
      kind: "set",
      actorKind: "member",
      at: new Date("2026-06-03T00:00:00Z"),
      value: {
        eventId: evAltA!.id,
        originalId: mailAltOrigB.id,
        purchaseId: pA.id,
        decision: "linked",
        authority: "member",
        active: true,
      },
    });

    const modes: CoverageEvidenceOptions[] = [
      // Mode A: mailbox scoped, no sender evidence needed
      {
        mailboxId: "mbox-a",
        scopedVendorDomains: [],
        scopedVendorAddresses: [],
        needFullSenderAttributions: false,
        vendorSenders: [],
        includeSenderCoverage: false,
        includeUnresolvedEmails: false,
      },
      // Mode B: mailbox scoped, cross-mailbox vendorSenders attribution preserved
      {
        mailboxId: "mbox-a",
        scopedVendorDomains: [],
        scopedVendorAddresses: [],
        needFullSenderAttributions: false,
        vendorSenders: ["shared@cross.example"],
        includeSenderCoverage: false,
        includeUnresolvedEmails: false,
      },
      // Mode C: mailbox scoped, full cross-mailbox sender attributions preserved
      {
        mailboxId: "mbox-a",
        scopedVendorDomains: [],
        scopedVendorAddresses: [],
        needFullSenderAttributions: true,
        vendorSenders: ["shared@cross.example"],
        includeSenderCoverage: false,
        includeUnresolvedEmails: false,
      },
      // Mode D: unscoped
      {
        scopedVendorDomains: [],
        scopedVendorAddresses: [],
        needFullSenderAttributions: true,
        vendorSenders: ["shared@cross.example"],
        includeSenderCoverage: false,
        includeUnresolvedEmails: false,
      },
    ];

    for (const opts of modes) {
      const [legacyRes, currentRes] = await Promise.all([
        q.execute<Record<string, unknown>>(
          legacyCoverageEvidenceAndCountsQuerySql(opts),
        ),
        q.execute<Record<string, unknown>>(
          coverageEvidenceAndCountsQuerySql(opts),
        ),
      ]);
      expect(sortCoverageRow(currentRes.rows[0]!)).toEqual(
        sortCoverageRow(legacyRes.rows[0]!),
      );
    }

    // Verify cross-mailbox attribution in Mode B still sees BOTH Vendor A (mbox-a)
    // and Vendor B (mbox-b) for `shared@cross.example`.
    const modeBRes = await q.execute<{
      senderEvidence: Array<{ sender: string; vendorIds: string[] }>;
      linked: Array<{ mailboxId: string; purchaseIds: string[] }>;
    }>(coverageEvidenceAndCountsQuerySql(modes[1]!));
    const sharedEvidence = modeBRes.rows[0]?.senderEvidence.find(
      (row) => row.sender === "shared@cross.example",
    );
    expect(sharedEvidence?.vendorIds.sort()).toEqual(
      [vendorA.shortcode, vendorB.shortcode].sort(),
    );
    // Cross-holder alt_e link in mbox-a was preserved even with mailbox scoping!
    expect(
      modeBRes.rows[0]?.linked.some(
        (row) =>
          row.mailboxId === "mbox-a" && row.purchaseIds.includes(pA.shortcode),
      ),
    ).toBe(true);
  });

  it("stays within buffer budget when scoping to a small mailbox alongside a large second mailbox", async () => {
    const q = getDb(ctx.db);
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Perf Mail A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Perf Mail B",
      kind: "member",
    });
    const vendorA = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Perf Vendor A",
    });
    const vendorB = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Perf Vendor B",
    });
    const pA = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorA.id,
      orderId: "SYN-MP-A",
    });
    const pB = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorB.id,
      orderId: "SYN-MP-B",
    });

    // Seed 3 emails with accepted observations + link decisions in mbox-a,
    // and 1,200 emails with accepted observations + link decisions in mbox-b.
    await q.execute(sql`
      WITH series AS (
        SELECT g, gen_random_uuid() AS em_id, gen_random_uuid() AS om_id,
          gen_random_uuid() AS ev_id,
          'EML-MCP' || lpad(g::text, 5, '0') AS em_code,
          CASE WHEN g <= 3 THEN 'mbox-a' ELSE 'mbox-b' END AS mailbox_id,
          CASE WHEN g <= 3 THEN ${memberA.id}::uuid ELSE ${memberB.id}::uuid END AS party_id,
          CASE WHEN g <= 3 THEN ${vendorA.id}::uuid ELSE ${vendorB.id}::uuid END AS vendor_id,
          CASE WHEN g <= 3 THEN ${pA.id}::uuid ELSE ${pB.id}::uuid END AS purchase_id,
          lpad(g::text, 64, 'c') AS csum
        FROM generate_series(1, 1203) g
      ),
      ins_e AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT em_id, ${entitySchema.enum.email}, em_code FROM series
      ),
      ins_om AS (
        INSERT INTO "OrderMail" (id, "ledgerPartyId", "vendorId", "rawChecksum")
        SELECT om_id, party_id, vendor_id, csum FROM series
      ),
      ins_em AS (
        INSERT INTO "Email" (
          id, shortcode, "ledgerPartyId", provider, "mailboxId", "messageId",
          sender, subject, checksum, status, "orderMailId", classification
        )
        SELECT em_id, em_code, party_id, ${"gmail"}, mailbox_id, 'mp-msg-' || g,
          'orders' || (g % 200) || '@noise.example', 'Order ' || g, csum, ${emailStatus.enum.completed}, om_id, ${mailboxClassification.enum.related}
        FROM series
      ),
      ins_obs AS (
        INSERT INTO "SourceOrderObservation" (
          "ledgerPartyId", "purchaseId", "vendorId", "emailId",
          "orderKey", "sourceKind", "sourceExternalKey", checksum,
          "contentFingerprint", "productBindings", extraction
        )
        SELECT party_id, purchase_id, vendor_id, em_id,
          'mp-ok-' || g, ${"email"}, 'mp-ext-' || g, csum, csum, '[]'::jsonb, '{"status":"ready"}'::jsonb
        FROM series
      ),
      ins_ev AS (
        INSERT INTO "OrderMailEvent" (id, "orderMailId", event, "orderId", "sourceKey")
        SELECT ev_id, om_id, ${"placed"}, 'ORD-MP-' || g, 'mp-ev-' || g FROM series
      )
      INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, "actorKind", at)
      SELECT
        gen_random_uuid(),
        ${decisionChannel.enum.assignment},
        'email:' || om_id::text,
        'link:' || purchase_id::text || ':' || ev_id::text,
        'link:' || purchase_id::text || ':' || ev_id::text,
        ${decisionKind.enum.set},
        jsonb_build_object(
          'eventId', ev_id::text,
          'originalId', om_id::text,
          'purchaseId', purchase_id::text,
          'decision', ${emailLinkEvidenceKind.enum.linked}::text,
          'active', true
        ),
        ${decisionActorKind.enum.system},
        now()
      FROM series
    `);

    await q.execute(
      sql`ANALYZE "Email", "OrderMail", "OrderMailEvent", "SourceOrderObservation", "Decision", "DecisionCurrentState", "Purchase", "Vendor", "Entity"`,
    );

    const opts: CoverageEvidenceOptions = {
      mailboxId: "mbox-a",
      scopedVendorDomains: [],
      scopedVendorAddresses: [],
      needFullSenderAttributions: false,
      vendorSenders: [],
      includeSenderCoverage: false,
      includeUnresolvedEmails: false,
    };

    const explainBuffers = async (query: SQL) => {
      const { rows } = await q.execute<{
        "QUERY PLAN": [{ Plan: PlanNode }];
      }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
      const plan = rows[0]!["QUERY PLAN"][0].Plan;
      return (
        (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0)
      );
    };

    const legacyQuery = legacyCoverageEvidenceAndCountsQuerySql(opts);
    const currentQuery = coverageEvidenceAndCountsQuerySql(opts);

    const [legacyRes, currentRes] = await Promise.all([
      q.execute<Record<string, unknown>>(legacyQuery),
      q.execute<Record<string, unknown>>(currentQuery),
    ]);
    expect(sortCoverageRow(currentRes.rows[0]!)).toEqual(
      sortCoverageRow(legacyRes.rows[0]!),
    );

    const legacyBuffers = await explainBuffers(legacyQuery);
    const currentBuffers = await explainBuffers(currentQuery);
    expect(currentBuffers).toBeLessThan(legacyBuffers);
    expect(legacyBuffers / currentBuffers).toBeGreaterThanOrEqual(3);
  });
});
