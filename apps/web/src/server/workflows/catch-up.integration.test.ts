import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Client } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import * as financialBooking from "~/domains/purchase-money/server/repo/financial-booking";
import { dirtyUnsettledEmailsForLinkedShipmentsPage } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { account } from "~/server/db/auth.schema";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import {
  email,
  emailPurchaseLink,
  emailTrackingRef,
  financialTransaction,
  needsYouQuestion,
  orderMailEvent,
  run,
  shipment,
  shipmentObservation,
  shopOrder,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { financialTransactionAllocation } from "~/server/db/tables/finance";
import { createAppError } from "~/server/errors/app-error";
import { canonicalPairKey } from "~/server/generic/duplicates/core";
import { likelyDuplicateDedupeKey } from "~/server/generic/duplicates/storage";
import type { AnalyticsEngineWriter } from "~/server/observability/analytics-engine";
import { withInvocationDbOperationMetric } from "~/server/worker/db-operation-metric";

import { discoverPurchases } from "./catch-up";

const WATERMARK = "purchase-discovery-watermark";
const DAY_MS = 86_400_000;
const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString();

describe("purchase discovery sweep", () => {
  const ctx = withTestDb();

  const legacyWatermark = async () => {
    const [row] = await getDb(ctx.db)
      .select({ payload: observabilitySnapshot.payload })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, WATERMARK));
    return row?.payload;
  };

  const seedLegacyWatermark = async () => {
    const payload = {
      lastSweepAt: daysAgo(1),
      lastFullVerificationAt: daysAgo(2),
    };
    await getDb(ctx.db).insert(observabilitySnapshot).values({
      key: WATERMARK,
      payload,
      computedAt: new Date(),
    });
    return payload;
  };

  /** Nothing carries a recent timestamp, as after a quiet day or raw SQL. */
  const age = () =>
    withTransaction(ctx.db, async (tx) => {
      // The generic Brand's trigger refuses any other update.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const [table, column] of [
        ["Email", "updatedAt"],
        ["Email", "projectionComputedAt"],
        ["Expense", "updatedAt"],
        ["FinancialAccount", "updatedAt"],
        ["FinancialTransaction", "updatedAt"],
        ["FinancialTransactionAllocation", "updatedAt"],
        ["LedgerTransfer", "updatedAt"],
        ["Product", "updatedAt"],
        ["Purchase", "updatedAt"],
        ["Run", "updatedAt"],
        ["Shipment", "updatedAt"],
        ["ShipmentSourceCapture", "createdAt"],
        ["ShopOrder", "updatedAt"],
        ["Vendor", "updatedAt"],
      ] as const)
        await tx.execute(
          sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = now() - interval '30 days'`,
        );
    });

  const claim = (budgetMs = 25_000) => ({
    deadline: new Date(Date.now() + budgetMs),
    signal: new AbortController().signal,
    fence: async () => {},
    renew: async () => true,
    fenced: async <T>(work: (db: typeof ctx.db) => Promise<T>) => work(ctx.db),
  });

  const sweep = async () => {
    let cursor: Parameters<typeof discoverPurchases>[1] = null;
    for (let pages = 0; pages < 50; pages += 1) {
      const page = await discoverPurchases(ctx.db, cursor, claim());
      if (page.done) return;
      cursor = page.cursor;
    }
    throw new Error("The sweep did not end.");
  };

  const measureDiscovery = async (work: () => Promise<unknown>) => {
    const writeDataPoint = vi.fn<AnalyticsEngineWriter["writeDataPoint"]>();
    const env = fromPartial<Env>({ TELEMETRY: { writeDataPoint } });
    await withInvocationDbOperationMetric(
      env,
      { route: "scheduled_job:purchase-discovery", workload: "queue" },
      work,
      "db_job",
    );
    const points = writeDataPoint.mock.calls.map(([point]) => point);
    const job = points.find((point) => point?.indexes?.[0] === "db_job");
    const phases = points.filter((point) => point?.indexes?.[0] === "db_phase");
    expect(new Set(phases.map((phase) => phase?.blobs?.[1])).size).toBe(
      phases.length,
    );
    return {
      job,
      phases,
      phase: (name: string) =>
        phases.find((point) => point?.blobs?.[1] === name),
    };
  };

  it("attributes the stored-mail readiness read separately and records a budget deferral without a page", async () => {
    const env = fromPartial<Env>({
      GOOGLE_CLIENT_ID: "synthetic-google-id",
      GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    });
    const { job, phases, phase } = await withCfEnv(env, () =>
      measureDiscovery(async () => {
        const page = await discoverPurchases(
          ctx.db,
          { phase: "photo_duplicates", mailWanted: true },
          claim(8_000),
        );
        expect(page).toMatchObject({
          done: false,
          cursor: { phase: "finance_duplicates" },
        });
      }),
    );
    const mail = phase("admit_stored_mail");
    expect(mail?.blobs?.[2]).toBe("skipped");
    // One look for pending mail and one for a recently changed sender.
    expect(mail?.doubles?.[1]).toBe(2);
    expect(mail?.doubles?.[13]).toBe(0);
    const finance = phase("finance_duplicates");
    expect(finance?.blobs?.[2]).toBe("deferred");
    expect(finance?.doubles?.[1]).toBe(0);
    expect(finance?.doubles?.[13]).toBe(0);
    expect(job?.doubles?.[1]).toBe(
      phases.reduce((sum, point) => sum + (point?.doubles?.[1] ?? 0), 0),
    );
  });

  it("admits newly stored mail ahead of a checkpointed pending pass and keeps its wait count", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const mailboxId = "synthetic-mailbox";
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    const makeMail = (day: number) =>
      retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: `synthetic-receipt-${day}`,
        checksum: day.toString(16).padStart(64, "0"),
        receivedAt: new Date(Date.UTC(2026, 8, day, 12)),
      });
    await makeMail(1);
    const newer = await makeMail(3);
    const pending = {
      afterId: "11111111-1111-4111-8111-111111111111",
      receivedAt: "2026-09-02T12:00:00.000Z",
      skipped: [],
      done: false,
    };
    const busy: (typeof run.$inferSelect)[] = [];
    for (let index = 0; index < 4; index++)
      busy.push(
        await insert(ctx.db, "run", {
          ledgerPartyId: party.id,
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic actor",
          actorEmail: "synthetic@example.test",
          actorLedgerPartyShortcode: party.shortcode,
          actorLedgerPartyName: party.name,
          actorLedgerPartyKind: party.kind,
          trigger: "discovery",
          purpose: "mail_import",
          coordinatorModel: "synthetic",
          status: "running",
        }),
      );
    const env = fromPartial<Env>({
      GOOGLE_CLIENT_ID: "synthetic-google-id",
      GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    });
    await withCfEnv(env, async () => {
      const blocked = await discoverPurchases(
        ctx.db,
        {
          phase: "pending_emails",
          phaseFirst: true,
          pending,
          capacityWaits: 2,
          mailWanted: true,
        },
        claim(),
      );
      expect(blocked).toMatchObject({
        cursor: { pending, capacityWaits: 3, mailWanted: true },
        availableAt: expect.any(Date),
      });
      await getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, busy[0]!.id));
      const next = blocked.cursor;
      if (!next || typeof next !== "object" || Array.isArray(next))
        throw new Error("Expected a pending mail checkpoint");
      const resumed = await discoverPurchases(
        ctx.db,
        { ...next, phaseFirst: true },
        claim(),
      );
      expect(resumed).toMatchObject({
        cursor: { pending, capacityWaits: 4 },
        availableAt: expect.any(Date),
      });
      const [admitted] = await getDb(ctx.db)
        .select({ status: email.status })
        .from(email)
        .where(eq(email.id, newer.emailId));
      expect(admitted?.status).toBe("researching");
    });
  });

  const parcel = async (tracking: string, purchaseId: string | null) => {
    const { shipmentIds } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: `https://carrier.example/track/${tracking}`,
          externalKey: tracking,
          capturedAt: "2026-07-01T12:00:00Z",
          content: `Tracking ${tracking} in transit`,
        },
        purchaseId: purchaseId
          ? parseShortcodeFor("purchase", purchaseId)
          : null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: tracking,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: tracking,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: `${tracking}:transit`,
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-01" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: tracking,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, shipmentIds[0]!));
    return row!;
  };

  const unsettledMail = async (
    ledgerPartyId: LedgerPartyId,
    messageId: string,
    number: string,
    ref: string | null = number,
  ) => {
    const mail = await insert(ctx.db, "email", {
      mailboxId: "synthetic",
      messageId,
      sender: "ship@carrier.example",
      subject: "Parcel notice",
      receivedAt: new Date("2026-07-02T12:00:00Z"),
      classification: "related",
      status: "unsettled",
      checksum: messageId,
      ledgerPartyId,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Email" SET status = ${emailStatus.enum.unsettled}, "trackingKeys" = ${JSON.stringify([{ number, carrier: null }])}::jsonb WHERE id = ${mail.id}::uuid`,
    );
    if (ref)
      await getDb(ctx.db)
        .insert(emailTrackingRef)
        .values({ emailId: mail.id, normalizedNumber: ref });
    return mail;
  };

  it("links late evidence whose rows carry no recent updatedAt", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);
    const own = { vendorId: vendor.id, purchaserOverrideId: party.id };

    // A parcel its Email already names gains its Purchase through raw SQL.
    const box = await parcel("SYNTHETIC-PARCEL-1", null);
    const notice = await unsettledMail(
      party.id,
      "notice",
      "SYNTHETIC-PARCEL-1",
      null,
    );
    const bought = await insert(ctx.db, "purchase", {
      ...own,
      date: "2026-07-01",
    });
    await db.execute(
      sql`UPDATE "Shipment" SET "purchaseId" = ${bought.id}::uuid WHERE id = ${box.id}::uuid`,
    );

    // An unlinked Shop order meets a late Purchase.
    const lead = await insert(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      shopOrderId: "synthetic-lead",
      source: "email",
      displayName: "Synthetic order lead",
      placedAt: new Date("2026-08-10T19:00:00Z"),
      total: 7_300n,
      currency: "USD",
      rawPayload: {},
    });
    const late = await insert(ctx.db, "purchase", {
      ...own,
      date: "2026-08-10",
      statedTotal: 7_300n,
    });

    // A `delivered` Email arrives after its order's parcel.
    const orderId = "SYN-DELIVERED-1";
    const order = await insert(ctx.db, "purchase", {
      ...own,
      orderId,
      date: "2026-07-01",
    });
    const open = await parcel("SYNTHETIC-PARCEL-2", order.shortcode);
    const delivered = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      messageId: "delivered",
      checksum: "d".repeat(64),
      subject: `Your order ${orderId} was delivered`,
      receivedAt: new Date("2026-07-03T12:00:00Z"),
      bodyText: `Order ${orderId} has been delivered. Tracking number: SYNTHETIC-PARCEL-2`,
    });
    const [event] = await db
      .insert(orderMailEvent)
      .values({
        orderMailId: delivered.id,
        event: "delivered",
        orderId,
        sourceKey: "synthetic:delivered",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: delivered.emailId,
      eventId: event!.id,
      purchaseId: order.id,
      decision: "linked",
      evidenceChecksum: delivered.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    const state = async () => ({
      noticeLinks: (
        await db
          .select({ id: emailPurchaseLink.purchaseId })
          .from(emailPurchaseLink)
          .where(eq(emailPurchaseLink.emailId, notice.id))
      ).map((row) => row.id),
      lead: (
        await db
          .select({ id: shopOrder.linkedPurchaseId })
          .from(shopOrder)
          .where(eq(shopOrder.id, lead.id))
      )[0]?.id,
      delivered: (
        await db
          .select({ event: shipmentObservation.event })
          .from(shipmentObservation)
          .where(eq(shipmentObservation.shipmentId, open.id))
      ).some((row) => row.event.kind === "delivered"),
    });
    await age();
    expect(await state()).toEqual({
      noticeLinks: [],
      lead: null,
      delivered: false,
    });
    await seedLegacyWatermark();
    await sweep();
    expect(await state()).toEqual({
      noticeLinks: [bought.id],
      lead: late.id,
      delivered: true,
    });
  });

  it("asks about a new charge that repeats a long-unchanged one", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const account = await insert(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const charge = {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: 9_100n,
      postedDate: "2026-07-01",
      transactionDate: "2026-07-01",
      merchant: "Synthetic bookshop",
      proofTier: "proven",
    } as const;
    const old = await insert(ctx.db, "financialTransaction", charge);
    await age();
    const copy = await insert(ctx.db, "financialTransaction", charge);
    await sweep();
    expect(
      await getDb(ctx.db)
        .select({ dedupeKey: needsYouQuestion.dedupeKey })
        .from(needsYouQuestion),
    ).toEqual([
      {
        dedupeKey: likelyDuplicateDedupeKey(
          canonicalPairKey("financialTransaction", old.id, copy.id),
        ),
      },
    ]);
  });

  it("asks about a pair whose release touched no transaction", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const account = await insert(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const charge = {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: 9_100n,
      postedDate: "2026-07-01",
      merchant: "Synthetic bookshop",
      proofTier: "proven",
    } as const;
    const first = await insert(ctx.db, "financialTransaction", charge);
    const second = await insert(ctx.db, "financialTransaction", charge);
    const answer = (kind: "distinct" | "release", at: Date) =>
      getDb(ctx.db)
        .insert(decision)
        .values({
          channel: "identity",
          subject: `financialTransaction:${first.id}`,
          slot: `financialTransaction:${second.id}`,
          kind,
          actorKind: "member",
          actorId: ctx.actor.userId,
          at,
        });
    const asked = () =>
      getDb(ctx.db)
        .select({ dedupeKey: needsYouQuestion.dedupeKey })
        .from(needsYouQuestion);
    await answer("distinct", new Date(Date.now() - 2 * DAY_MS));
    await age();
    await sweep();
    expect(await asked()).toEqual([]);
    await answer("release", new Date());
    await sweep();
    expect(await asked()).toHaveLength(1);
  });

  /** One paid order, and refunds of it no Purchase holds yet. */
  const refundWorld = async (refunds = 1) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
      { vendor: { name: "Synthetic Lodge" } },
    );
    const account = await insert(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const order = await insert(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-01",
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: 10_000n,
      postedDate: "2026-07-01",
      merchant: "Synthetic Lodge",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 10_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-07-01",
      name: "Synthetic stay",
      cost: 10_000n,
      costType: "services",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "allocation",
      trade: "other",
      bookingTransactionCode: charge.shortcode,
    });
    // Newest first, as the phase reads them.
    const credits: Awaited<
      ReturnType<typeof insert<"financialTransaction">>
    >[] = [];
    for (let n = 0; n < refunds; n += 1)
      credits.push(
        await insert(ctx.db, "financialTransaction", {
          accountId: account.id,
          kind: "refund",
          status: "posted",
          amount: -(500n + BigInt(n)),
          postedDate: `2026-07-${28 - n}`,
          merchant: "Synthetic Lodge",
        }),
      );
    const booked = async () =>
      (
        await getDb(ctx.db)
          .select({ id: financialTransactionAllocation.id })
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(financialTransactionAllocation.purchaseId, order.id),
              inArray(
                financialTransactionAllocation.transactionId,
                credits.map((credit) => credit.id),
              ),
            ),
          )
      ).length;
    return { order, charge, credits, booked };
  };

  it("books a refund after an old-stamped charge commits after the prior sweep", async () => {
    const { charge, booked } = await refundWorld();
    await getDb(ctx.db)
      .update(financialTransaction)
      .set({ status: "observed" })
      .where(eq(financialTransaction.id, charge.id));
    await age();
    const historical = await seedLegacyWatermark();

    const writer = new Client({ connectionString: ctx.databaseUrl });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("SET LOCAL session_replication_role = replica");
      await writer.query(
        `UPDATE "FinancialTransaction" SET status = 'posted', "updatedAt" = $1 WHERE id = $2`,
        [daysAgo(30), charge.id],
      );
      await sweep();
      expect(await booked()).toBe(0);
      await writer.query("COMMIT");
    } finally {
      await writer.end();
    }

    const measured = await measureDiscovery(sweep);
    expect(await booked()).toBe(1);
    expect(measured.phase("p2p_reimbursements")?.doubles?.[13]).toBe(1);
    expect(measured.phase("refunds")?.doubles?.[10]).toBe(1);
    expect(await legacyWatermark()).toEqual(historical);
  });

  it("continues through refund pages and reconsiders refusals on the next sweep", async () => {
    const { credits, booked } = await refundWorld(10);
    const book = financialBooking.bookFinancialTransaction;
    const refused = new Set(credits.slice(0, 8).map((row) => row.shortcode));
    const booking = vi
      .spyOn(financialBooking, "bookFinancialTransaction")
      .mockImplementation(async (db, input, actor) => {
        if (refused.has(input.transactionId))
          throw createAppError("CONSTRAINT_VIOLATION", "Synthetic refusal");
        return book(db, input, actor);
      });
    try {
      const first = await measureDiscovery(sweep);
      const refunds = first.phase("refunds");
      expect(refunds?.blobs?.[2]).toBe("deferred");
      expect(refunds?.doubles?.slice(9)).toEqual([0, 2, 0, 8, 2, 0]);
      expect(refunds?.doubles?.[1]).toBeGreaterThan(0);
      expect(first.job?.doubles?.[1]).toBe(
        first.phases.reduce(
          (sum, phase) => sum + (phase?.doubles?.[1] ?? 0),
          0,
        ),
      );
      expect(await booked()).toBe(2);

      refused.clear();
      const second = await measureDiscovery(sweep);
      expect(second.phase("p2p_reimbursements")?.doubles?.[13]).toBe(1);
      expect(second.phase("refunds")?.doubles?.[10]).toBe(8);
      expect(await booked()).toBe(10);
    } finally {
      booking.mockRestore();
    }
  });

  it("resumes an older refund cursor that carries a watermark and retry list", async () => {
    const { credits, order } = await refundWorld(2);
    const [first, next] = credits;
    await age();
    let page = await discoverPurchases(
      ctx.db,
      {
        phase: "refunds",
        financeAfter: `${first!.postedDate}:${first!.id}`,
        sweepStartedAt: new Date().toISOString(),
        watermarkAt: daysAgo(1),
        fullVerification: false,
        incomplete: false,
        retry: [],
      },
      claim(),
    );
    while (!page.done) {
      page = await discoverPurchases(ctx.db, page.cursor, claim());
    }
    expect(page).toEqual({ cursor: null, done: true });
    expect(
      await getDb(ctx.db)
        .select({ id: financialTransactionAllocation.transactionId })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.purchaseId, order.id),
            inArray(
              financialTransactionAllocation.transactionId,
              credits.map(({ id }) => id),
            ),
          ),
        ),
    ).toEqual([{ id: next!.id }]);
  });

  it("finds an Email by number however either side prints it", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const link = async (trackingNumber: string) => {
      const bought = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-07-01",
      });
      const box = await parcel(trackingNumber, null);
      await getDb(ctx.db).execute(
        sql`UPDATE "Shipment" SET "purchaseId" = ${bought.id}::uuid, "trackingNumber" = ${trackingNumber} WHERE id = ${box.id}::uuid`,
      );
    };
    const usps = "9400111899223100001234";
    await link(usps);
    await link("SHORT7");
    await link("SYNTHETIC-9");
    await link("SYNTHETIC-10");
    const found = [
      // Stored before USPS routing prefixes were dropped.
      await unsettledMail(party.id, "routed", `42094110${usps}`),
      // Too short to be stored as a ref.
      await unsettledMail(party.id, "short", "short7", null),
    ];
    // Equal without punctuation, but not the same printed number.
    await unsettledMail(party.id, "punctuated", "SYNTHETIC9", "SYNTHETIC9");
    // Older keys may have been written without an indexed ref.
    const unindexed = await unsettledMail(
      party.id,
      "unindexed",
      "SYNTHETIC-10",
      null,
    );
    const ids = async (trackingRefsOnly: boolean) =>
      (
        await dirtyUnsettledEmailsForLinkedShipmentsPage(ctx.db, null, {
          trackingRefsOnly,
        })
      ).emailIds;
    const sorted = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
    expect(await ids(true)).toEqual(sorted(found));
    expect(await ids(false)).toEqual(sorted([...found, unindexed]));
  });

  const runSplitPackageSweep = async (scenario: {
    prefixCount: number;
    prefixKind: "reviewed_or_linked" | "unlinked";
    orderId: string;
    trackingPrefix: string;
    checksumChar: string;
    /** The Purchase has no order number: pkgA links by its checkout, pkgB only through pkgA. */
    chained?: boolean;
  }) => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);
    const fillerOrder =
      scenario.prefixKind === "reviewed_or_linked"
        ? await insert(ctx.db, "purchase", {
            vendorId: vendor.id,
            purchaserOverrideId: party.id,
            orderId: `${scenario.orderId}-FILLER`,
            date: "2026-07-01",
          })
        : null;

    const total = scenario.prefixCount + (scenario.chained ? 0 : 2);
    const pool: Array<{ id: typeof shipment.$inferSelect.id }> = [];
    for (let i = 0; i < total; i += 1) {
      const row = await insert(ctx.db, "shipment", {
        name: `Synthetic split pool ${i + 1}`,
        purpose: "incoming",
      });
      pool.push({ id: row.id });
    }
    pool.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const prefixRows = pool.slice(0, scenario.prefixCount);
    if (scenario.prefixKind === "reviewed_or_linked") {
      for (const [idx, row] of prefixRows.entries()) {
        await db
          .update(shipment)
          .set(
            idx % 2 === 0
              ? { purchaseAssociationReviewed: true }
              : { purchaseId: fillerOrder!.id },
          )
          .where(eq(shipment.id, row.id));
      }
    }

    let [pkgA, pkgB] = pool.slice(scenario.prefixCount);
    if (scenario.chained) {
      const { shipmentIds } = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://carrier.example/track/synthetic",
            externalKey: "synthetic-chained",
            capturedAt: "2026-07-01T12:00:00Z",
            content: "Two synthetic parcels in transit",
          },
          purchaseId: null,
          shipments: ["A", "B"].map((label) => {
            const tracking = `${scenario.trackingPrefix}-${label}`;
            return {
              shipmentId: null,
              sourceShipmentKey: tracking,
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: "Synthetic Parcel Carrier",
              trackingNumber: tracking,
              extraTrackingNumbers: [],
              purpose: "incoming" as const,
              observations: [
                {
                  sourceEventKey: `${tracking}:transit`,
                  kind: "in_transit" as const,
                  time: { kind: "date" as const, value: "2026-07-01" },
                  timeBasis: "stated_event" as const,
                  rawStatus: "In transit",
                  location: null,
                  carrierId: null,
                  carrierName: "Synthetic Parcel Carrier",
                  trackingNumber: tracking,
                },
              ],
            };
          }),
        },
        ctx.actor,
      );
      [pkgA, pkgB] = await db
        .select({ id: shipment.id })
        .from(shipment)
        .where(inArray(shipment.shortcode, shipmentIds))
        .orderBy(shipment.trackingNumber);
    }
    if (!pkgA || !pkgB) throw new Error("Expected two packages");
    await db
      .update(shipment)
      .set({ orderId: scenario.orderId })
      .where(inArray(shipment.id, [pkgA.id, pkgB.id]));

    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: party.id,
      orderId: scenario.chained ? null : scenario.orderId,
      date: "2026-07-01",
    });
    if (scenario.chained) {
      const checkout = await insert(ctx.db, "shopOrder", {
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        shopOrderId: `${scenario.orderId.toLowerCase()}-checkout`,
        source: "email",
        displayName: "Synthetic checkout",
        placedAt: new Date("2026-07-01T12:00:00Z"),
        total: 1_000n,
        currency: "USD",
        rawPayload: {},
        linkedPurchaseId: order.id,
      });
      // Only pkgA's own capture names the checkout.
      await db.execute(sql`
        WITH copied AS (
          INSERT INTO "ShipmentSourceCapture"
            (id, "sourceKey", checksum, source, "shopOrderId", "actorUserId")
          SELECT gen_random_uuid(), 'synthetic-checkout', checksum, source,
            ${checkout.id}::uuid, "actorUserId"
          FROM "ShipmentSourceCapture"
          RETURNING id
        )
        INSERT INTO "ShipmentObservationCapture"
          (id, "observationId", "captureId", "firstSeenAt", "lastSeenAt")
        SELECT gen_random_uuid(), seen.id, copied.id, now(), now() FROM "ShipmentObservation" seen, copied
        WHERE seen."shipmentId" = ${pkgA.id}::uuid`);
    }
    const delivered = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      messageId: `msg-${scenario.orderId.toLowerCase()}`,
      checksum: scenario.checksumChar.repeat(64),
      subject: `Your order ${scenario.orderId} was delivered`,
      receivedAt: new Date("2026-07-03T12:00:00Z"),
      bodyText: `Order ${scenario.orderId} has been delivered.`,
    });
    const [event] = await db
      .insert(orderMailEvent)
      .values({
        orderMailId: delivered.id,
        event: "delivered",
        orderId: scenario.orderId,
        sourceKey: `${scenario.orderId.toLowerCase()}:delivered`,
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: delivered.emailId,
      eventId: event!.id,
      purchaseId: order.id,
      decision: "linked",
      evidenceChecksum: delivered.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    await sweep();

    const linkedRows = await db
      .select({ id: shipment.id, purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(inArray(shipment.id, [pkgA.id, pkgB.id]));
    const byId = new Map(linkedRows.map((row) => [row.id, row.purchaseId]));
    const deliveredObs = (
      await db
        .select({
          shipmentId: shipmentObservation.shipmentId,
          event: shipmentObservation.event,
        })
        .from(shipmentObservation)
        .where(inArray(shipmentObservation.shipmentId, [pkgA.id, pkgB.id]))
    ).filter((row) => row.event.kind === "delivered");

    return {
      orderId: order.id,
      pkgAPurchaseId: byId.get(pkgA.id),
      pkgBPurchaseId: byId.get(pkgB.id),
      deliveredObs,
    };
  };

  it("links both unlinked packages before evaluating delivered mail after 50+ reviewed or linked Shipments", async () => {
    const res = await runSplitPackageSweep({
      // 99 unrelated reviewed/linked rows place pkgA at index 99 (end of page 2)
      // and pkgB at index 100 (start of page 3) under a combined 50-row Shipment scan.
      prefixCount: 99,
      prefixKind: "reviewed_or_linked",
      orderId: "SYN-SPLIT-REVIEWED-1",
      trackingPrefix: "SYN-SPLIT-REV",
      checksumChar: "e",
    });
    expect(res.pkgAPurchaseId).toBe(res.orderId);
    expect(res.pkgBPurchaseId).toBe(res.orderId);
    expect(res.deliveredObs).toEqual([]);
  });

  it("links both unlinked packages across an unlinked page boundary before evaluating delivered mail", async () => {
    const res = await runSplitPackageSweep({
      // 49 unrelated unlinked rows place pkgA at index 49 (end of unlinked page 1)
      // and pkgB at index 50 (start of unlinked page 2).
      prefixCount: 49,
      prefixKind: "unlinked",
      orderId: "SYN-SPLIT-UNLINKED-1",
      trackingPrefix: "SYN-SPLIT-UNL",
      checksumChar: "f",
    });
    expect(res.pkgAPurchaseId).toBe(res.orderId);
    expect(res.pkgBPurchaseId).toBe(res.orderId);
    expect(res.deliveredObs).toEqual([]);
  });

  it("links a package that resolves only through its sibling before evaluating delivered mail", async () => {
    const res = await runSplitPackageSweep({
      prefixCount: 0,
      prefixKind: "unlinked",
      orderId: "SYN-SPLIT-CHAINED-1",
      trackingPrefix: "SYN-SPLIT-CHN",
      checksumChar: "a",
      chained: true,
    });
    expect(res.pkgAPurchaseId).toBe(res.orderId);
    expect(res.pkgBPurchaseId).toBe(res.orderId);
    expect(res.deliveredObs).toEqual([]);
  });
});
