import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { account, user } from "~/server/db/auth.schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { email as emailTable, mailboxCursor } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  setHistoricalMailImport,
  setMailImport,
} from "../mail-import-settings";
import { readMailCoverage } from "./mail-coverage";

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

  it("reports coverage without automatic queue positions while either source switch is off", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic coverage member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: "synthetic-coverage-account",
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic coverage vendor",
      orderEmailSenders: ["orders@coverage.example.test"],
    });
    const coverage = async () =>
      (
        await readMailCoverage(ctx.db, ctx.actor.userId, resolveVendorNames, {
          vendorId: vendor.shortcode,
        })
      ).rows[0];

    await setMailImport(ctx.db, { mailboxId, enabled: true });
    expect(await coverage()).toMatchObject({
      state: "not_started",
      queue: {
        state: "idle",
        position: null,
        reason: "Automatic mail history is off.",
      },
    });
    await setHistoricalMailImport(ctx.db, true);
    expect(await coverage()).toMatchObject({
      state: "not_started",
      queue: { state: "queued", position: 1 },
    });
    await setMailImport(ctx.db, { mailboxId, enabled: false });
    expect(await coverage()).toMatchObject({
      state: "not_started",
      queue: {
        state: "idle",
        position: null,
        reason: "Automatic discovery is off for this mailbox.",
      },
    });
  });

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
    expect(seenVendorIds.size).toBe(page1.rows.length);
    let cursor = page1.nextCursor;
    let pages = 1;
    while (cursor) {
      const nextRaw = await callMcpCoverage({ cursor, pageSize: 25 });
      expect(nextRaw.isError).not.toBe(true);
      const next = mcpCoverageOut.parse(nextRaw.structuredContent);
      for (const row of next.rows) {
        expect(seenVendorIds.has(row.vendorId)).toBe(false);
        seenVendorIds.add(row.vendorId);
      }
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

  it("computes weeklyMail inside the Email scan, omits it when zero, populates discovery.searchDays, and sets isSelf/canControl", async () => {
    const db = getDb(ctx.db);
    const partySelf = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Self Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUserId = testUserId("coverage-other-member");
    await db.insert(user).values({
      id: otherUserId,
      name: "Synthetic Other Member",
      email: "coverage-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const partyOther = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Other Member",
      kind: "member",
      userId: otherUserId,
    });
    await db.insert(account).values([
      {
        id: "syn-self-google",
        accountId: mailboxId,
        providerId: "google",
        userId: ctx.actor.userId,
        accessToken: "syn-a",
        refreshToken: "syn-r",
      },
      {
        id: "syn-other-google",
        accountId: "synthetic-other-mailbox",
        providerId: "google",
        userId: otherUserId,
        accessToken: "syn-a2",
        refreshToken: "syn-r2",
      },
    ]);

    const activeVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Weekly Vendor",
      website: "https://weekly-vendor.example",
    });
    const quietVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Quiet Vendor",
      website: "https://quiet-vendor.example",
    });

    const now = new Date("2026-06-15T18:00:00Z"); // 2026-06-15 11:00 PDT
    // Active vendor emails: 2 in most recent week (idx 11), 1 two weeks ago (idx 9),
    // 1 twelve weeks ago (idx 0, 80 days ago), plus 1 outside 12 weeks (100 days ago) and 1 future.
    const timestamps = [
      new Date("2026-06-15T12:00:00Z"), // idx 11
      new Date("2026-06-10T12:00:00Z"), // idx 11
      new Date("2026-06-01T12:00:00Z"), // idx 9
      new Date("2026-03-27T12:00:00Z"), // idx 0 (80 days before 2026-06-15)
      new Date("2026-03-01T12:00:00Z"), // too old (> 84 days)
      new Date("2026-06-17T12:00:00Z"), // future
    ];
    for (const [index, receivedAt] of timestamps.entries()) {
      await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: partySelf.id,
        provider: "gmail",
        mailboxId,
        messageId: `weekly-msg-${index}`,
        sender: "orders@weekly-vendor.example",
        subject: `Order ${index}`,
        checksum: String(index + 1).repeat(64),
        classification: "related",
        status: "pending",
        receivedAt,
      });
    }
    // Quiet vendor has only an email older than 12 weeks -> weeklyMail MUST be omitted.
    await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: partySelf.id,
      provider: "gmail",
      mailboxId,
      messageId: "quiet-old-msg",
      sender: "orders@quiet-vendor.example",
      subject: "Old order",
      checksum: "9".repeat(64),
      classification: "related",
      status: "pending",
      receivedAt: new Date("2026-01-05T12:00:00Z"),
    });

    // Cursor with completed scoped search timestamps for discovery.searchDays.
    await db.insert(mailboxCursor).values({
      ledgerPartyId: partySelf.id,
      provider: "gmail",
      mailboxId,
      coverage: {
        version: 1,
        baselineHistoryId: "1",
        history: { historyId: "1", pageToken: null, targetHistoryId: null },
        broad: { completed: false, pageToken: null },
        scoped: [
          {
            key: `vendor:${activeVendor.id}`,
            query: "from:weekly-vendor.example",
            pageToken: null,
            completed: true,
            completedAt: "2026-06-14T20:00:00Z", // 2026-06-14 PDT
            messageCount: 4,
          },
          {
            key: `vendor:${quietVendor.id}`,
            query: "from:quiet-vendor.example",
            pageToken: null,
            completed: true,
            completedAt: "2026-06-15T15:00:00Z", // 2026-06-15 PDT
            messageCount: 1,
          },
        ],
      },
    });

    const directCoverage = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
      undefined,
      { canControlOtherMembers: true, now },
    );
    const activeRow = directCoverage.rows.find(
      (row) =>
        row.vendorId === activeVendor.shortcode && row.mailboxId === mailboxId,
    )!;
    expect(activeRow.weeklyMail).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 2]);
    const quietRow = directCoverage.rows.find(
      (row) =>
        row.vendorId === quietVendor.shortcode && row.mailboxId === mailboxId,
    )!;
    expect(quietRow.weeklyMail).toBeUndefined();
    expect("weeklyMail" in quietRow).toBe(false);

    const selfDiscovery = directCoverage.discovery.find(
      (d) => d.mailboxId === mailboxId,
    )!;
    expect(selfDiscovery.searchDays).toEqual([
      { day: "2026-06-14", count: 1 },
      { day: "2026-06-15", count: 1 },
    ]);

    // Direct member session can control both mailboxes while isSelf distinguishes them.
    expect(
      directCoverage.mailboxes.find((m) => m.mailboxId === mailboxId),
    ).toMatchObject({
      memberId: partySelf.shortcode,
      isSelf: true,
      canControl: true,
    });
    expect(
      directCoverage.mailboxes.find(
        (m) => m.mailboxId === "synthetic-other-mailbox",
      ),
    ).toMatchObject({
      memberId: partyOther.shortcode,
      isSelf: false,
      canControl: true,
    });

    // A Run, a Cubby agent and the system stay own-only for canControl.
    const nonDirectCoverage = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
      undefined,
      { canControlOtherMembers: false, now },
    );
    expect(
      nonDirectCoverage.mailboxes.find(
        (m) => m.mailboxId === "synthetic-other-mailbox",
      ),
    ).toMatchObject({
      isSelf: false,
      canControl: false,
    });
  });
});
